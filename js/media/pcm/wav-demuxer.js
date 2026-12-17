// @ts-check
import { adpcmFramesIn, msAdpcmFormat } from '../adpcm/adpcm-format.js';
import { limitSource } from '../byte-range.js';
import { positionsFromMask } from '../channel-layout.js';
import { Mp3Demuxer } from '../elementary/mp3-demuxer.js';
import { dataViewOf, fourccAt, readU64 } from './chunk-reading.js';
import { readPcmRegion } from './pcm-region.js';
import { WAVE_FORMAT_MAX_BYTES, parseWaveFormat } from './wave-format.js';
/** @import { AudioDemuxer, AudioTrackInfo, FrameTrim, SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */
/** @import { AdpcmFormat } from '../adpcm/adpcm-format.js' */
/** @import { WaveFormat } from './wave-format.js' */

/** Tamaño de 32 bits que en RF64/BW64 significa «el tamaño real está en ds64». */
const SIZE_IN_DS64 = 0xffffffff;

/** Fragmentos que se recorren como mucho buscando `fmt ` y `data` (un archivo sano tiene pocos). */
const MAX_CHUNKS = 4096;

/**
 * @typedef {object} DataChunk
 * @property {number} start
 * @property {number} declaredBytes  Tamaño declarado (puede faltar o exceder el archivo).
 *
 * @typedef {object} RiffChunks  Lo que interesa de la lista de fragmentos.
 * @property {WaveFormat | null} format
 * @property {DataChunk | null} data
 * @property {number} declaredFrames  Muestras por canal del fragmento `fact` (o de ds64), o -1.
 */

/**
 * Demultiplexor de WAV: RIFF, RIFX (big-endian), RF64 y BW64 (más de 4 GiB).
 *
 * - PCM entero de 8 a 32 bits, flotante de 32 o 64, A-law y μ-law, también en
 *   WAVE_FORMAT_EXTENSIBLE: se convierte por bloques, sin decodificador.
 * - ADPCM de Microsoft e IMA: se decodifica aquí mismo, bloque a bloque; el fragmento `fact`
 *   dice cuántas muestras son de verdad, y el relleno del último bloque se recorta.
 * - MP3 (WAVE_FORMAT_MPEGLAYER3): los datos son frames MP3 y se leen como un .mp3 que
 *   terminara donde termina el fragmento `data`.
 *
 * Solo lee las cabeceras de los fragmentos hasta encontrar `fmt ` y `data`; los demás
 * (`LIST`, `bext`, `JUNK`…) se saltan sin traerlos. Los datos se leen después por bloques
 * (pcm-region.js), así que un WAV de varios GiB ocupa unos pocos MiB de memoria.
 *
 * Tolera las grabaciones que no llegaron a cerrar el archivo (tamaño 0 o mayor que el
 * archivo): se toman los datos hasta el final.
 * @implements {AudioDemuxer}
 */
export class WavDemuxer {
  /**
   * @param {ByteSource} reader
   * @param {AudioTrackInfo} track
   * @param {number} dataStart
   * @param {number} dataBytes  Bytes de audio que se entregan (0 si no se sabe decodificar).
   * @param {number} blockAlign
   * @param {boolean} keepTail  Si se entrega también un bloque final incompleto (ADPCM).
   */
  constructor(reader, track, dataStart, dataBytes, blockAlign, keepTail) {
    /** @private */
    this.reader = reader;
    /** @private */
    this.dataStart = dataStart;
    /** @private */
    this.dataBytes = dataBytes;
    /** @private */
    this.blockAlign = blockAlign;
    /** @private */
    this.keepTail = keepTail;
    /** @type {AudioTrackInfo | null} */
    this.audioTrack = track;
  }

  /**
   * @param {ByteSource} reader
   * @returns {Promise<AudioDemuxer>}  Un Mp3Demuxer si el WAV lleva MP3.
   */
  static async open(reader) {
    const head = await reader.read(0, 12);
    if (head.length < 12 || fourccAt(head, 8) !== 'WAVE') throw new Error('No es un archivo WAV.');
    const riff = fourccAt(head, 0);
    if (riff !== 'RIFF' && riff !== 'RIFX' && riff !== 'RF64' && riff !== 'BW64') throw new Error('No es un archivo WAV.');
    const { format, data, declaredFrames } = await readChunks(reader, riff !== 'RIFX');
    if (format === null) throw new Error('El WAV no describe el formato de su audio.');
    if (data === null) throw new Error('El WAV no tiene datos de audio.');

    const available = Math.max(0, reader.size - data.start);
    let bytes = data.declaredBytes;
    if (bytes === 0 || bytes === SIZE_IN_DS64 || bytes > available) bytes = available;

    if (format.mp3) return Mp3Demuxer.open(limitSource(reader, data.start + bytes), data.start, 'wav');

    /** @type {AudioTrackInfo} */
    const track = {
      container: 'wav',
      codecName: format.codecName,
      codec: null,
      description: undefined,
      sampleRate: 0,
      channels: 0,
      durationSeconds: null,
    };
    if (format.pcm !== null) {
      const pcm = format.pcm;
      bytes -= bytes % pcm.blockAlign;
      Object.assign(track, { pcm, sampleRate: pcm.sampleRate, channels: pcm.channels, durationSeconds: bytes / pcm.blockAlign / pcm.sampleRate });
      setPositions(track, format.channelMask);
      return new WavDemuxer(reader, track, data.start, bytes, pcm.blockAlign, false);
    }
    if (format.adpcm !== null) {
      const adpcm = wavAdpcmLayout(format.adpcm);
      const frames = framesInRegion(adpcm, bytes);
      const trim = trimByFact(adpcm, frames, declaredFrames);
      const total = trim?.totalFrames ?? frames;
      Object.assign(track, { adpcm, sampleRate: adpcm.sampleRate, channels: adpcm.channels, durationSeconds: total / adpcm.sampleRate });
      if (trim !== null) track.trim = trim;
      setPositions(track, format.channelMask);
      return new WavDemuxer(reader, track, data.start, bytes, adpcm.blockAlign, true);
    }
    track.codecName = `WAV ${format.codecName}`;
    return new WavDemuxer(reader, track, data.start, 0, 1, false);
  }

  /**
   * Los datos de audio en bloques completos (y, en ADPCM, el último aunque esté incompleto).
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  samples() {
    return readPcmRegion(this.reader, this.dataStart, this.dataBytes, this.blockAlign, this.keepTail);
  }
}

/**
 * Recorre la lista de fragmentos hasta tener `fmt ` y `data` (y `fact`, si va antes).
 * @param {ByteSource} reader
 * @param {boolean} littleEndian
 * @returns {Promise<RiffChunks>}
 */
async function readChunks(reader, littleEndian) {
  /** @type {RiffChunks} */
  const found = { format: null, data: null, declaredFrames: -1 };
  let ds64DataBytes = -1;
  let ds64Frames = -1;
  let position = 12;
  for (let n = 0; n < MAX_CHUNKS && position + 8 <= reader.size; n++) {
    const header = await reader.read(position, 8);
    if (header.length < 8) break;
    const id = fourccAt(header, 0);
    const size = dataViewOf(header).getUint32(4, littleEndian);
    const contentStart = position + 8;
    if (id === 'ds64') {
      const body = await reader.read(contentStart, 24);
      if (body.length >= 16) ds64DataBytes = readU64(dataViewOf(body), 8, littleEndian);
      if (body.length >= 24) ds64Frames = readU64(dataViewOf(body), 16, littleEndian);
    } else if (id === 'fmt ') {
      found.format = parseWaveFormat(await reader.read(contentStart, Math.min(size, WAVE_FORMAT_MAX_BYTES)), littleEndian);
    } else if (id === 'fact') {
      const body = await reader.read(contentStart, 4);
      if (body.length === 4) {
        const frames = dataViewOf(body).getUint32(0, littleEndian);
        found.declaredFrames = frames === SIZE_IN_DS64 ? ds64Frames : frames;
      }
    } else if (id === 'data') {
      found.data = { start: contentStart, declaredBytes: size === SIZE_IN_DS64 && ds64DataBytes >= 0 ? ds64DataBytes : size };
      // Lo normal es que `fmt ` vaya antes; si no, se sigue buscando detrás de los datos.
      if (found.format !== null || size === SIZE_IN_DS64) break;
    }
    position = contentStart + size + (size & 1);
  }
  return found;
}

/**
 * Altavoces de los canales según la máscara de WAVE_FORMAT_EXTENSIBLE (si la hay).
 * @param {AudioTrackInfo} track
 * @param {number} mask
 */
function setPositions(track, mask) {
  const positions = positionsFromMask(mask, track.channels);
  if (positions !== undefined) track.channelPositions = positions;
}

/**
 * En un WAV con ADPCM de Microsoft de más de dos canales, `nBlockAlign` es el bloque de un
 * canal y el bloque entero lleva uno de cada canal seguidos (así los lee FFmpeg).
 * @param {AdpcmFormat} format
 * @returns {AdpcmFormat}
 */
function wavAdpcmLayout(format) {
  if (format.variant !== 'ms' || format.channels <= 2) return format;
  return msAdpcmFormat(format.channels, format.sampleRate, format.blockAlign * format.channels, format.coefficients);
}

/**
 * Frames que dan `bytes` bytes de ADPCM: los bloques completos y lo que dé el último, si
 * está incompleto.
 * @param {AdpcmFormat} format
 * @param {number} bytes
 * @returns {number}
 */
function framesInRegion(format, bytes) {
  const blocks = Math.floor(bytes / format.blockAlign);
  return blocks * format.framesPerBlock + adpcmFramesIn(format, bytes - blocks * format.blockAlign);
}

/**
 * El fragmento `fact` dice cuántas muestras tiene el audio: el último bloque se rellena hasta
 * completarlo y ese relleno sobra. Solo se le hace caso si cae dentro del último bloque (un
 * `fact` que no cuadre con los datos se ignora).
 * @param {AdpcmFormat} format
 * @param {number} frames  Frames que dan los datos.
 * @param {number} declared  Los del fragmento `fact`, o -1.
 * @returns {FrameTrim | null}
 */
function trimByFact(format, frames, declared) {
  if (declared <= 0 || declared >= frames || declared <= frames - format.framesPerBlock) return null;
  return { skipFrames: 0, totalFrames: declared };
}
