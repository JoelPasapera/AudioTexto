// @ts-check
import { parseAudioSpecificConfig } from '../codecs/aac-config.js';
import { opusHeadPreSkip } from '../codecs/opus-head.js';
import { opusPacketSamples } from '../codecs/opus-packet.js';
import { describePcm, isSupportedPcm } from '../pcm/pcm-format.js';
import { parseWaveFormat } from '../pcm/wave-format.js';
import { SequentialReader } from '../sequential-reader.js';
import {
  EBML_ID,
  SEGMENT_CHILDREN,
  UNKNOWN_SIZE,
  forEachChild,
  readElementHeader,
  readFloat,
  readInt,
  readString,
  readUint,
  vintLength,
} from './ebml.js';
/** @import { AudioDemuxer, AudioTrackInfo, SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */
/** @import { PcmFormat } from '../pcm/pcm-format.js' */

/**
 * Tamaño objetivo de cada lote entregado al decodificador: el primero pequeño (con Opus,
 * 1 s de audio), para que la decodificación empiece en cuanto se leen los primeros
 * clusters; cada lote dobla al anterior hasta el máximo.
 */
const FIRST_BATCH_BYTES = 16 * 1024;
const BATCH_BYTES = 256 * 1024;

/**
 * @typedef {object} WebmTrack
 * @property {number} number
 * @property {AudioTrackInfo} info
 */

/**
 * Demultiplexor WebM/Matroska para la primera pista de audio.
 *
 * Recorre el archivo de forma secuencial con una ventana deslizante. De cada bloque lee
 * solo la cabecera; si pertenece a otra pista (video, subtítulos) lo salta sin traer su
 * contenido. Admite Segment y Cluster de tamaño desconocido, como los que produce
 * MediaRecorder, y los tres tipos de empaquetado (lacing) de Matroska.
 *
 * En Opus, el último bloque puede decir cuánto de su audio es relleno (DiscardPadding): el
 * total de muestras válidas viaja entonces en el último lote, para recortarlo. En AAC-LC, el
 * CodecDelay de la pista dice cuánto retardo puso el codificador delante, para descartarlo.
 * @implements {AudioDemuxer}
 */
export class WebmDemuxer {
  /**
   * @param {SequentialReader} reader
   * @param {WebmTrack | null} track
   * @param {number} firstCluster
   * @param {number} segmentEnd
   * @param {number} timestampScale  Nanosegundos por tick.
   */
  constructor(reader, track, firstCluster, segmentEnd, timestampScale) {
    /** @private */
    this.reader = reader;
    /** @private */
    this.track = track;
    /** @private */
    this.firstCluster = firstCluster;
    /** @private */
    this.segmentEnd = segmentEnd;
    /** @private */
    this.timestampScale = timestampScale;
    /** @type {AudioTrackInfo | null} */
    this.audioTrack = track?.info ?? null;
  }

  /**
   * @param {ByteSource} source
   * @returns {Promise<WebmDemuxer>}
   */
  static async open(source) {
    const reader = new SequentialReader(source);
    const ebml = await readElementHeader(reader);
    if (ebml === null || ebml.id !== EBML_ID.EBML || ebml.size === UNKNOWN_SIZE) throw new Error('Cabecera EBML no válida.');
    reader.skip(ebml.size);
    const segment = await readElementHeader(reader);
    if (segment === null || segment.id !== EBML_ID.SEGMENT) throw new Error('El archivo no contiene un Segment de Matroska.');
    const segmentEnd = segment.size === UNKNOWN_SIZE ? source.size : Math.min(source.size, reader.position + segment.size);

    let timestampScale = 1_000_000;
    let durationTicks = 0;
    /** @type {WebmTrack | null} */
    let track = null;
    let firstCluster = -1;
    while (reader.position < segmentEnd) {
      const start = reader.position;
      const header = await readElementHeader(reader);
      if (header === null) break;
      if (header.id === EBML_ID.CLUSTER) {
        firstCluster = start;
        break;
      }
      if (header.size === UNKNOWN_SIZE) break;
      if (header.id === EBML_ID.INFO) {
        const body = await reader.take(header.size);
        forEachChild(body, (id, p, size) => {
          if (id === EBML_ID.TIMESTAMP_SCALE) timestampScale = readUint(body, p, size) || timestampScale;
          else if (id === EBML_ID.DURATION) durationTicks = readFloat(body, p, size);
        });
      } else if (header.id === EBML_ID.TRACKS) {
        track = parseTracks(await reader.take(header.size));
      } else {
        reader.skip(header.size);
      }
    }
    if (track !== null && durationTicks > 0) {
      track.info.durationSeconds = (durationTicks * timestampScale) / 1e9;
    }
    return new WebmDemuxer(reader, track, firstCluster, segmentEnd, timestampScale);
  }

  /** @returns {AsyncGenerator<SampleBatch, void, void>} */
  async *samples() {
    const track = this.track;
    if (track === null || this.firstCluster < 0) return;
    const reader = this.reader;
    reader.position = this.firstCluster;
    const toMicros = this.timestampScale / 1000;
    let batch = newBatch();
    /** @type {Uint8Array[]} */
    let pieces = [];
    let batchBytes = 0;
    let batchTarget = FIRST_BATCH_BYTES;
    // Opus: muestras de todos los paquetes y relleno declarado por el último bloque leído.
    const opus = track.info.codec === 'opus';
    let opusSamples = 0;
    let discardSamples = 0;

    /**
     * @param {Uint8Array} frame
     * @param {number} timestampUs
     */
    const add = (frame, timestampUs) => {
      batch.offsets.push(batchBytes);
      batch.sizes.push(frame.length);
      batch.timestamps.push(timestampUs);
      pieces.push(frame);
      batchBytes += frame.length;
      if (opus) opusSamples += opusPacketSamples(frame);
    };
    const seal = () => {
      const data = new Uint8Array(batchBytes);
      let p = 0;
      for (const piece of pieces) {
        data.set(piece, p);
        p += piece.length;
      }
      const sealed = { ...batch, data, bytePosition: reader.position };
      batch = newBatch();
      pieces = [];
      batchBytes = 0;
      batchTarget = Math.min(batchTarget * 2, BATCH_BYTES);
      return sealed;
    };

    while (reader.position < this.segmentEnd) {
      const header = await readElementHeader(reader);
      if (header === null) break;
      if (header.id !== EBML_ID.CLUSTER) {
        if (header.size === UNKNOWN_SIZE) break;
        reader.skip(header.size);
        continue;
      }
      const clusterEnd = header.size === UNKNOWN_SIZE ? this.segmentEnd : reader.position + header.size;
      let clusterTime = 0;
      while (reader.position < clusterEnd) {
        const childStart = reader.position;
        const child = await readElementHeader(reader);
        if (child === null) break;
        if (SEGMENT_CHILDREN.has(child.id)) {
          // Fin de un Cluster de tamaño desconocido: se retrocede para tratarlo arriba.
          reader.position = childStart;
          break;
        }
        if (child.size === UNKNOWN_SIZE) break;
        if (child.id === EBML_ID.CLUSTER_TIMESTAMP) {
          clusterTime = readUint(await reader.take(child.size), 0, child.size);
        } else if (child.id === EBML_ID.SIMPLE_BLOCK) {
          if (await this.readBlock(child.size, track.number, clusterTime, toMicros, add)) discardSamples = 0;
        } else if (child.id === EBML_ID.BLOCK_GROUP) {
          const group = await reader.take(child.size);
          let ours = false;
          let discardNs = 0;
          forEachChild(group, (id, p, size) => {
            if (id === EBML_ID.BLOCK) ours = extractFrames(group.subarray(p, p + size), track.number, clusterTime, toMicros, add) || ours;
            else if (id === EBML_ID.DISCARD_PADDING) discardNs = readInt(group, p, size);
          });
          // Solo cuenta el relleno del último bloque de la pista.
          if (ours) discardSamples = discardNs > 0 ? Math.round((discardNs * track.info.sampleRate) / 1e9) : 0;
        } else {
          reader.skip(child.size);
        }
        if (batchBytes >= batchTarget) yield seal();
      }
    }
    if (opus && discardSamples > 0) {
      const preSkip = opusHeadPreSkip(track.info.description);
      const sealed = seal();
      sealed.streamFrames = Math.max(0, opusSamples - preSkip - discardSamples);
      yield sealed;
      return;
    }
    if (batchBytes > 0) yield seal();
  }

  /**
   * Lee un SimpleBlock solo si es de la pista buscada; si no, lo salta sin cargarlo.
   * @private
   * @param {number} size
   * @param {number} trackNumber
   * @param {number} clusterTime
   * @param {number} toMicros
   * @param {(frame: Uint8Array, timestampUs: number) => void} add
   * @returns {Promise<boolean>}  Si el bloque era de la pista.
   */
  async readBlock(size, trackNumber, clusterTime, toMicros, add) {
    const reader = this.reader;
    await reader.ensure(Math.min(size, 8));
    const length = vintLength(reader.peek(0));
    let number = reader.peek(0) & (0xff >> length);
    for (let i = 1; i < length; i++) number = number * 256 + reader.peek(i);
    if (number !== trackNumber) {
      reader.skip(size);
      return false;
    }
    return extractFrames(await reader.take(size), trackNumber, clusterTime, toMicros, add);
  }
}

/** @returns {Omit<SampleBatch, 'data' | 'bytePosition'>} */
function newBatch() {
  return { offsets: [], sizes: [], timestamps: [] };
}

/**
 * Separa los frames de un Block/SimpleBlock (sin lacing, Xiph, EBML o tamaño fijo).
 * @param {Uint8Array} block
 * @param {number} trackNumber
 * @param {number} clusterTime
 * @param {number} toMicros
 * @param {(frame: Uint8Array, timestampUs: number) => void} add
 * @returns {boolean}  Si el bloque era de la pista.
 */
function extractFrames(block, trackNumber, clusterTime, toMicros, add) {
  const length = vintLength(block[0]);
  let number = block[0] & (0xff >> length);
  for (let i = 1; i < length; i++) number = number * 256 + block[i];
  if (number !== trackNumber) return false;
  let p = length;
  const relative = (block[p] << 24 >> 16) | block[p + 1]; // int16 con signo
  const flags = block[p + 2];
  p += 3;
  const timestamp = Math.round((clusterTime + relative) * toMicros);
  const lacing = (flags >> 1) & 3;
  if (lacing === 0) {
    add(block.subarray(p), timestamp);
    return true;
  }
  const count = block[p++] + 1;
  /** @type {number[]} */
  const sizes = [];
  if (lacing === 1) {
    for (let i = 0; i < count - 1; i++) {
      let size = 0;
      let b;
      do {
        b = block[p++];
        size += b;
      } while (b === 255);
      sizes.push(size);
    }
  } else if (lacing === 3) {
    const first = readVint(block, p);
    p += first.length;
    sizes.push(first.value);
    for (let i = 1; i < count - 1; i++) {
      const delta = readVint(block, p);
      p += delta.length;
      const bias = 2 ** (7 * delta.length - 1) - 1;
      sizes.push(sizes[i - 1] + delta.value - bias);
    }
  } else {
    const each = Math.floor((block.length - p) / count);
    for (let i = 0; i < count - 1; i++) sizes.push(each);
  }
  const consumed = sizes.reduce((a, b) => a + b, 0);
  sizes.push(block.length - p - consumed);
  for (let i = 0; i < count; i++) {
    // Sin duración por frame en el bloque: microsegundos crecientes para mantener el orden.
    add(block.subarray(p, p + sizes[i]), timestamp + i);
    p += sizes[i];
  }
  return true;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} p
 * @returns {{ value: number, length: number }}
 */
function readVint(bytes, p) {
  const length = vintLength(bytes[p]);
  let value = bytes[p] & (0xff >> length);
  for (let i = 1; i < length; i++) value = value * 256 + bytes[p + i];
  return { value, length };
}

/**
 * @param {Uint8Array} tracks
 * @returns {WebmTrack | null}
 */
function parseTracks(tracks) {
  /** @type {WebmTrack | null} */
  let found = null;
  forEachChild(tracks, (id, p, size) => {
    if (found !== null || id !== EBML_ID.TRACK_ENTRY) return;
    const entry = tracks.subarray(p, p + size);
    let number = 0;
    let type = 0;
    let codecId = '';
    /** @type {Uint8Array | undefined} */
    let codecPrivate;
    let sampleRate = 0;
    let outputRate = 0;
    let channels = 1;
    let bitDepth = 0;
    let codecDelayNs = 0;
    forEachChild(entry, (cid, cp, csize) => {
      if (cid === EBML_ID.TRACK_NUMBER) number = readUint(entry, cp, csize);
      else if (cid === EBML_ID.TRACK_TYPE) type = readUint(entry, cp, csize);
      else if (cid === EBML_ID.CODEC_ID) codecId = readString(entry, cp, csize);
      else if (cid === EBML_ID.CODEC_PRIVATE) codecPrivate = entry.slice(cp, cp + csize);
      else if (cid === EBML_ID.CODEC_DELAY) codecDelayNs = readUint(entry, cp, csize);
      else if (cid === EBML_ID.AUDIO) {
        const audio = entry.subarray(cp, cp + csize);
        forEachChild(audio, (aid, ap, asize) => {
          if (aid === EBML_ID.SAMPLING_FREQUENCY) sampleRate = readFloat(audio, ap, asize);
          else if (aid === EBML_ID.OUTPUT_SAMPLING_FREQUENCY) outputRate = readFloat(audio, ap, asize);
          else if (aid === EBML_ID.CHANNELS) channels = readUint(audio, ap, asize);
          else if (aid === EBML_ID.BIT_DEPTH) bitDepth = readUint(audio, ap, asize);
        });
      }
    });
    if (type !== 2) return;
    const info = describeCodec(codecId, codecPrivate, Math.round(outputRate || sampleRate), channels, bitDepth);
    // AAC-LC: el decodificador entrega como audio el retardo que puso el codificador, y
    // CodecDelay dice cuánto es (FFmpeg lo escribe). En Opus no: ya descarta él su pre-skip.
    if (info.codec === 'mp4a.40.2' && codecDelayNs > 0) {
      info.trim = { skipFrames: Math.round((codecDelayNs * info.sampleRate) / 1e9), totalFrames: null };
    }
    found = { number, info };
  });
  return found;
}

/**
 * @param {string} codecId
 * @param {Uint8Array | undefined} codecPrivate
 * @param {number} sampleRate
 * @param {number} channels
 * @param {number} bitDepth  BitDepth de la pista (solo lo usa PCM).
 * @returns {AudioTrackInfo}
 */
function describeCodec(codecId, codecPrivate, sampleRate, channels, bitDepth) {
  /** @type {AudioTrackInfo} */
  const info = { container: 'webm', codecName: codecId, codec: null, description: undefined, sampleRate, channels, durationSeconds: null };
  if (codecId.startsWith('A_PCM/')) {
    const pcm = matroskaPcm(codecId, sampleRate, channels, bitDepth);
    if (pcm === null) return { ...info, codecName: `PCM (${codecId}) con un formato que no se admite` };
    return { ...info, codecName: describePcm(pcm), pcm };
  }
  if (codecId === 'A_MS/ACM') return describeAcm(info, codecPrivate);
  if (codecId === 'A_OPUS') return { ...info, codecName: 'Opus', codec: 'opus', description: codecPrivate, sampleRate: 48000 };
  if (codecId === 'A_VORBIS') return { ...info, codecName: 'Vorbis', codec: 'vorbis', description: codecPrivate };
  if (codecId === 'A_FLAC') return { ...info, codecName: 'FLAC', codec: 'flac', description: codecPrivate };
  if (codecId === 'A_MPEG/L3') return { ...info, codecName: 'MP3', codec: 'mp3' };
  if (codecId.startsWith('A_AAC')) {
    const aac = codecPrivate === undefined ? null : parseAudioSpecificConfig(codecPrivate);
    if (aac === null) return { ...info, codecName: 'AAC' };
    return { ...info, codecName: aac.name, codec: aac.codec, description: codecPrivate, sampleRate: aac.sampleRate, channels: aac.channels || channels };
  }
  if (codecId.startsWith('A_AC3') || codecId === 'A_EAC3') return { ...info, codecName: 'AC-3 (Dolby Digital)' };
  return info;
}

/**
 * `A_MS/ACM`: el CodecPrivate es la WAVEFORMATEX de un códec de Windows. Se leen los que se
 * leen en un WAV: PCM, ADPCM y MP3.
 * @param {AudioTrackInfo} info
 * @param {Uint8Array | undefined} codecPrivate
 * @returns {AudioTrackInfo}
 */
function describeAcm(info, codecPrivate) {
  if (codecPrivate === undefined) return { ...info, codecName: 'códec de Windows (A_MS/ACM) sin descripción' };
  const format = parseWaveFormat(codecPrivate, true);
  if (format.pcm !== null) return { ...info, codecName: format.codecName, pcm: format.pcm, sampleRate: format.pcm.sampleRate, channels: format.pcm.channels };
  if (format.adpcm !== null) return { ...info, codecName: format.codecName, adpcm: format.adpcm, sampleRate: format.adpcm.sampleRate, channels: format.adpcm.channels };
  if (format.mp3) return { ...info, codecName: 'MP3', codec: 'mp3' };
  return { ...info, codecName: format.codecName };
}

/**
 * PCM de Matroska: `A_PCM/INT/LIT`, `A_PCM/INT/BIG` y `A_PCM/FLOAT/IEEE`, con BitDepth.
 * Como en FFmpeg, el de 8 bits es sin signo.
 * @param {string} codecId
 * @param {number} sampleRate
 * @param {number} channels
 * @param {number} bitDepth
 * @returns {PcmFormat | null}
 */
function matroskaPcm(codecId, sampleRate, channels, bitDepth) {
  const bytesPerSample = bitDepth / 8;
  /** @type {PcmFormat['encoding'] | null} */
  let encoding = null;
  let littleEndian = true;
  if (codecId === 'A_PCM/INT/LIT' || codecId === 'A_PCM/INT/BIG') {
    encoding = bitDepth === 8 ? 'uint' : 'int';
    littleEndian = codecId === 'A_PCM/INT/LIT';
  } else if (codecId === 'A_PCM/FLOAT/IEEE') {
    encoding = 'float';
  }
  if (encoding === null || !Number.isInteger(bytesPerSample)) return null;
  /** @type {PcmFormat} */
  const pcm = { encoding, bytesPerSample, littleEndian, channels, sampleRate, blockAlign: channels * bytesPerSample };
  return isSupportedPcm(pcm) ? pcm : null;
}
