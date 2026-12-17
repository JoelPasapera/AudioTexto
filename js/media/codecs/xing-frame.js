// @ts-check
import { parseMp3FrameHeader } from './mp3-header.js';
/** @import { Mp3FrameHeader } from './mp3-header.js' */

/**
 * Cabecera Xing de un MP3: un frame sin audio, delante de los demás, que dice cuántos frames y
 * bytes tiene el flujo y dónde cae cada 1 % de su duración (la tabla para saltar, TOC). Sin
 * ella, en un MP3 de bitrate variable los reproductores calculan la duración con el bitrate
 * del primer frame. «Info» es la misma cabecera en un flujo de bitrate constante.
 *
 * Aquí se lee dónde va y se escribe una nueva con el mismo método que LAME y FFmpeg.
 */

/** Banderas de los campos opcionales que siguen al identificador «Xing» o «Info». */
export const XING_FLAG = Object.freeze({ FRAMES: 1, BYTES: 2, TOC: 4, QUALITY: 8 });
/** Entradas de la tabla para saltar: una por cada 1 % de la duración. */
export const XING_TOC_SIZE = 100;

/** Posiciones que guarda la cuenta antes de quedarse con una de cada dos (como LAME y FFmpeg). */
const TALLY_POSITIONS = 400;
/** La etiqueta que se escribe: identificador, banderas, frames, bytes, tabla y calidad. */
const TAG_BYTES = 4 + 4 + 4 + 4 + XING_TOC_SIZE + 4;
/** Índices de bitrate válidos en la cabecera de un frame (0 es formato libre y 15 no vale). */
const FIRST_BITRATE_INDEX = 1;
const LAST_BITRATE_INDEX = 14;

/**
 * Dónde empieza la etiqueta Xing/Info dentro de su frame: tras la cabecera (4 bytes) y la
 * información lateral, que ocupa 17 o 32 bytes en MPEG-1 y 9 o 17 en MPEG-2 y 2.5.
 * @param {Pick<Mp3FrameHeader, 'version' | 'channels'>} header
 * @returns {number}
 */
export function xingTagOffset(header) {
  const mono = header.channels === 1;
  const sideInfo = header.version === 1 ? (mono ? 17 : 32) : mono ? 9 : 17;
  return 4 + sideInfo;
}

/**
 * Cuenta de los frames de un flujo MP3 para su cabecera Xing, en memoria constante: frames,
 * bytes y la posición tras uno de cada `want` frames. Cuando se llenan las 400 posiciones se
 * queda con una de cada dos y dobla `want`; la tabla se calcula al final con lo que quede (el
 * método de LAME, `VbrTag.c`, que FFmpeg también sigue).
 */
export class XingTally {
  constructor() {
    /** Frames de audio contados. */
    this.frames = 0;
    /** Bytes de esos frames. */
    this.bytes = 0;
    /** @private Bytes acumulados tras cada frame guardado. */
    this.positions = new Float64Array(TALLY_POSITIONS);
    /** @private Posiciones ocupadas. */
    this.count = 0;
    /** @private Cada cuántos frames se guarda una posición. */
    this.want = 1;
    /** @private Frames desde la última posición guardada. */
    this.seen = 0;
  }

  /**
   * Cuenta un frame.
   * @param {number} frameBytes
   */
  add(frameBytes) {
    this.frames++;
    this.bytes += frameBytes;
    this.seen++;
    if (this.seen < this.want) return;
    this.seen = 0;
    this.positions[this.count] = this.bytes;
    this.count++;
    if (this.count < TALLY_POSITIONS) return;
    for (let i = 1; i < TALLY_POSITIONS; i += 2) this.positions[i >> 1] = this.positions[i];
    this.want *= 2;
    this.count = TALLY_POSITIONS / 2;
  }

  /**
   * Tabla para saltar: la entrada i es la posición, en 256 avos del archivo, del frame que cae
   * en el i % de la duración. Las posiciones cuentan desde el principio de la cabecera.
   * @param {number} headerBytes  Lo que ocupa el frame de la cabecera.
   * @returns {Uint8Array}
   */
  toc(headerBytes) {
    const table = new Uint8Array(XING_TOC_SIZE);
    const total = headerBytes + this.bytes;
    for (let i = 1; i < XING_TOC_SIZE; i++) {
      const j = Math.floor((i * this.count) / XING_TOC_SIZE);
      table[i] = Math.min(255, Math.floor((256 * (headerBytes + this.positions[j])) / total));
    }
    return table;
  }
}

/**
 * Escribe la cabecera Xing de un flujo ya contado: un frame con la misma versión, frecuencia
 * y modo de canales que el primero de audio, sin CRC, sin audio (información lateral a cero:
 * el que no entienda la cabecera oye un frame de silencio) y con el bitrate más cercano a la
 * media en que quepa la etiqueta. No lleva la extensión de LAME: el retardo y el relleno del
 * codificador de origen no se conocen.
 * @param {Uint8Array} audioHeader  Los 4 bytes de cabecera del primer frame de audio.
 * @param {XingTally} tally  La cuenta de todos los frames de audio.
 * @returns {Uint8Array<ArrayBuffer> | null}  null si la cabecera no es válida o no hay frames.
 */
export function buildXingFrame(audioHeader, tally) {
  const first = parseMp3FrameHeader(audioHeader, 0);
  if (first === null || tally.frames === 0) return null;
  const tagOffset = xingTagOffset(first);
  const seconds = (tally.frames * first.samplesPerFrame) / first.sampleRate;
  const averageKbps = (tally.bytes * 8) / seconds / 1000;
  const header = headerWithRoom(audioHeader, averageKbps, tagOffset + TAG_BYTES);
  if (header === null) return null;

  const frame = new Uint8Array(header.frameBytes);
  frame.set(header.bytes, 0);
  const view = new DataView(frame.buffer);
  let p = tagOffset;
  frame.set([0x58, 0x69, 0x6e, 0x67], p); // «Xing»: bitrate variable
  view.setUint32(p + 4, XING_FLAG.FRAMES | XING_FLAG.BYTES | XING_FLAG.TOC | XING_FLAG.QUALITY);
  view.setUint32(p + 8, tally.frames);
  view.setUint32(p + 12, header.frameBytes + tally.bytes);
  p += 16;
  frame.set(tally.toc(header.frameBytes), p);
  // Calidad: 0 (desconocida); algunas herramientas esperan el campo, como escribe FFmpeg.
  view.setUint32(p + XING_TOC_SIZE, 0);
  return frame;
}

/**
 * Cabecera para el frame Xing: la del primer frame de audio, sin CRC, relleno ni bit privado
 * y sin extensión de modo, con el índice de bitrate más cercano a la media que deje sitio
 * para la etiqueta (subiendo si no cabe).
 * @param {Uint8Array} audioHeader
 * @param {number} averageKbps
 * @param {number} neededBytes
 * @returns {{ bytes: Uint8Array, frameBytes: number } | null}
 */
function headerWithRoom(audioHeader, averageKbps, neededBytes) {
  const bytes = Uint8Array.of(
    0xff,
    audioHeader[1] | 0x01, // sin CRC
    audioHeader[2] & 0x0c, // frecuencia; bitrate, relleno y bit privado a cero
    audioHeader[3] & 0xcf, // modo de canales y demás; extensión de modo a cero
  );
  let start = FIRST_BITRATE_INDEX;
  let error = Number.POSITIVE_INFINITY;
  for (let index = FIRST_BITRATE_INDEX; index <= LAST_BITRATE_INDEX; index++) {
    const candidate = withBitrateIndex(bytes, index);
    if (candidate === null) continue;
    const distance = Math.abs(candidate.bitrateKbps - averageKbps);
    if (distance < error) {
      error = distance;
      start = index;
    }
  }
  for (let index = start; index <= LAST_BITRATE_INDEX; index++) {
    const candidate = withBitrateIndex(bytes, index);
    if (candidate !== null && candidate.frameBytes >= neededBytes) {
      bytes[2] = (bytes[2] & 0x0f) | (index << 4);
      return { bytes, frameBytes: candidate.frameBytes };
    }
  }
  return null;
}

/**
 * @param {Uint8Array} bytes  Cabecera de 4 bytes.
 * @param {number} index
 * @returns {Mp3FrameHeader | null}
 */
function withBitrateIndex(bytes, index) {
  const probe = Uint8Array.of(bytes[0], bytes[1], (bytes[2] & 0x0f) | (index << 4), bytes[3]);
  return parseMp3FrameHeader(probe, 0);
}
