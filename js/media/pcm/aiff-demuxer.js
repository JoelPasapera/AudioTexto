// @ts-check
import { describeAdpcm, imaQtFormat, isSupportedAdpcm } from '../adpcm/adpcm-format.js';
import { positionsFromCoreAudioLayout } from '../channel-layout.js';
import { dataViewOf, fourccAt, readExtended80 } from './chunk-reading.js';
import { describePcm, isSupportedPcm } from './pcm-format.js';
import { readPcmRegion } from './pcm-region.js';
/** @import { AudioDemuxer, AudioTrackInfo, SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */
/** @import { AdpcmFormat } from '../adpcm/adpcm-format.js' */
/** @import { PcmEncoding, PcmFormat } from './pcm-format.js' */

/** Fragmentos que se recorren como mucho buscando `COMM` y `SSND`. */
const MAX_CHUNKS = 4096;

/**
 * Tipos de compresión de AIFF-C que son PCM: codificación y orden de bytes. El tamaño de
 * muestra sale de `COMM`, salvo en los que lo fija el propio tipo.
 * @type {ReadonlyMap<string, { encoding: PcmEncoding, littleEndian: boolean, bytes?: number }>}
 */
const AIFC_PCM = new Map([
  ['NONE', { encoding: 'int', littleEndian: false }],
  ['twos', { encoding: 'int', littleEndian: false }],
  ['sowt', { encoding: 'int', littleEndian: true }],
  ['in24', { encoding: 'int', littleEndian: false, bytes: 3 }],
  ['in32', { encoding: 'int', littleEndian: false, bytes: 4 }],
  ['raw ', { encoding: 'uint', littleEndian: false, bytes: 1 }],
  ['fl32', { encoding: 'float', littleEndian: false, bytes: 4 }],
  ['FL32', { encoding: 'float', littleEndian: false, bytes: 4 }],
  ['fl64', { encoding: 'float', littleEndian: false, bytes: 8 }],
  ['FL64', { encoding: 'float', littleEndian: false, bytes: 8 }],
  ['ulaw', { encoding: 'ulaw', littleEndian: false, bytes: 1 }],
  ['ULAW', { encoding: 'ulaw', littleEndian: false, bytes: 1 }],
  ['alaw', { encoding: 'alaw', littleEndian: false, bytes: 1 }],
  ['ALAW', { encoding: 'alaw', littleEndian: false, bytes: 1 }],
]);

/**
 * @typedef {object} CommonChunk
 * @property {PcmFormat | null} pcm
 * @property {AdpcmFormat | null} adpcm
 * @property {string} codecName
 * @property {number} frames  Frames declarados (0 si el archivo no lo sabe); en «ima4», bloques.
 *
 * @typedef {object} SoundData
 * @property {number} start
 * @property {number} declaredBytes
 */

/**
 * Demultiplexor de AIFF y AIFF-C (big-endian): PCM entero de 8 a 32 bits, `sowt`
 * (little-endian), flotante de 32 y 64, A-law, μ-law y el ADPCM IMA de Apple («ima4»).
 *
 * Igual que con WAV, solo lee las cabeceras de los fragmentos y después los datos por
 * bloques. `SSND` suele ir al final, pero el formato permite cualquier orden, así que se
 * busca `COMM` también detrás.
 * @implements {AudioDemuxer}
 */
export class AiffDemuxer {
  /**
   * @param {ByteSource} reader
   * @param {AudioTrackInfo} track
   * @param {number} dataStart
   * @param {number} dataBytes
   * @param {number} blockAlign
   */
  constructor(reader, track, dataStart, dataBytes, blockAlign) {
    /** @private */
    this.reader = reader;
    /** @private */
    this.dataStart = dataStart;
    /** @private */
    this.dataBytes = dataBytes;
    /** @private */
    this.blockAlign = blockAlign;
    /** @type {AudioTrackInfo | null} */
    this.audioTrack = track;
  }

  /**
   * @param {ByteSource} reader
   * @returns {Promise<AiffDemuxer>}
   */
  static async open(reader) {
    const head = await reader.read(0, 12);
    if (head.length < 12 || fourccAt(head, 0) !== 'FORM') throw new Error('No es un archivo AIFF.');
    const kind = fourccAt(head, 8);
    if (kind !== 'AIFF' && kind !== 'AIFC') throw new Error('No es un archivo AIFF.');

    /** @type {CommonChunk | null} */
    let common = null;
    /** @type {SoundData | null} */
    let sound = null;
    /** @type {Uint8Array | null} Disposición de canales de Core Audio (`CHAN`), si la hay. */
    let layout = null;
    let position = 12;
    for (let n = 0; n < MAX_CHUNKS && position + 8 <= reader.size; n++) {
      const header = await reader.read(position, 8);
      if (header.length < 8) break;
      const id = fourccAt(header, 0);
      const size = dataViewOf(header).getUint32(4, false);
      const contentStart = position + 8;
      if (id === 'COMM') {
        common = parseCommon(await reader.read(contentStart, Math.min(size, 256)), kind === 'AIFC');
      } else if (id === 'CHAN') {
        layout = await reader.read(contentStart, Math.min(size, 4096));
      } else if (id === 'SSND') {
        const fields = await reader.read(contentStart, 8);
        if (fields.length === 8) {
          const offset = dataViewOf(fields).getUint32(0, false);
          sound = { start: contentStart + 8 + offset, declaredBytes: size - 8 - offset };
        }
      }
      // `CHAN` suele ir antes de `SSND`; si va detrás, no se busca (sería leer todo el audio).
      if (common !== null && sound !== null) break;
      position = contentStart + size + (size & 1);
    }
    if (common === null) throw new Error('El AIFF no describe el formato de su audio.');
    if (sound === null) throw new Error('El AIFF no tiene datos de audio.');

    const { pcm, adpcm } = common;
    const format = pcm ?? adpcm;
    const blockAlign = format?.blockAlign ?? 1;
    const available = Math.max(0, Math.min(reader.size - sound.start, sound.declaredBytes > 0 ? sound.declaredBytes : Infinity));
    // `COMM` cuenta frames en PCM y bloques en «ima4»: en los dos casos, unidades de `blockAlign`
    // (si un archivo contara frames en «ima4», el mínimo con lo disponible lo corrige).
    let blocks = Math.floor(available / blockAlign);
    if (common.frames > 0) blocks = Math.min(blocks, common.frames);
    const bytes = format === null ? 0 : blocks * blockAlign;

    /** @type {AudioTrackInfo} */
    const track = {
      container: 'aiff',
      codecName: common.codecName,
      codec: null,
      description: undefined,
      sampleRate: format?.sampleRate ?? 0,
      channels: format?.channels ?? 0,
      durationSeconds: format === null ? null : (blocks * (adpcm?.framesPerBlock ?? 1)) / format.sampleRate,
    };
    if (pcm !== null) track.pcm = pcm;
    if (adpcm !== null) track.adpcm = adpcm;
    const positions = layout === null ? undefined : positionsFromCoreAudioLayout(layout, track.channels);
    if (positions !== undefined) track.channelPositions = positions;
    return new AiffDemuxer(reader, track, sound.start, bytes, blockAlign);
  }

  /**
   * Los datos de audio en bloques completos (frames de PCM o bloques de «ima4»).
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  samples() {
    return readPcmRegion(this.reader, this.dataStart, this.dataBytes, this.blockAlign);
  }
}

/**
 * Lee el fragmento `COMM`: canales, frames, bits por muestra, frecuencia (flotante de 80
 * bits) y, en AIFF-C, el tipo de compresión.
 * @param {Uint8Array} body
 * @param {boolean} compressed  Si es AIFF-C.
 * @returns {CommonChunk}
 */
function parseCommon(body, compressed) {
  if (body.length < 18 || (compressed && body.length < 22)) {
    return { pcm: null, adpcm: null, codecName: 'AIFF con la cabecera de formato dañada', frames: 0 };
  }
  const view = dataViewOf(body);
  const channels = view.getInt16(0, false);
  const frames = view.getUint32(2, false);
  const sampleBits = view.getInt16(6, false);
  const sampleRate = Math.round(readExtended80(view, 8));
  const compression = compressed ? fourccAt(body, 18) : 'NONE';
  if (compression === 'ima4') {
    const adpcm = imaQtFormat(channels, sampleRate);
    if (!isSupportedAdpcm(adpcm)) return { pcm: null, adpcm: null, codecName: `AIFF ${describeAdpcm(adpcm)} con un formato que no se admite`, frames };
    return { pcm: null, adpcm, codecName: describeAdpcm(adpcm), frames };
  }
  const kind = AIFC_PCM.get(compression);
  if (kind === undefined) return { pcm: null, adpcm: null, codecName: `AIFF-C ${compression.trim()}`, frames };

  const bytesPerSample = kind.bytes ?? Math.ceil(sampleBits / 8);
  /** @type {PcmFormat} */
  const pcm = {
    encoding: kind.encoding,
    bytesPerSample,
    littleEndian: kind.littleEndian,
    channels,
    sampleRate,
    blockAlign: channels * bytesPerSample,
  };
  if (!isSupportedPcm(pcm)) return { pcm: null, adpcm: null, codecName: `AIFF ${describePcm(pcm)} con un formato que no se admite`, frames };
  return { pcm, adpcm: null, codecName: describePcm(pcm), frames };
}
