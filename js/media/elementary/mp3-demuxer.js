// @ts-check
import { parseMp3FrameHeader } from '../codecs/mp3-header.js';
import { XING_FLAG, XING_TOC_SIZE, xingTagOffset } from '../codecs/xing-frame.js';
import { fourccAt } from '../pcm/chunk-reading.js';
import { findFrameRun } from './frame-sync.js';
import { readFramedStream } from './framed-stream.js';
/** @import { AudioDemuxer, AudioTrackInfo, ContainerKind, SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */
/** @import { Mp3FrameHeader } from '../codecs/mp3-header.js' */

/** Bytes que se examinan, tras las etiquetas, buscando el primer frame. */
const SEARCH_BYTES = 64 * 1024;
/** El mayor frame Layer III posible es de 1441 bytes; se deja margen. */
const MAX_FRAME_BYTES = 4096;

/** Retardo del decodificador de MP3 (banco de filtros de síntesis): 528 + 1 muestras. */
const DECODER_DELAY = 529;
/**
 * Codificadores cuya extensión de LAME trae el retardo y el relleno (los que lee FFmpeg; en
 * otros, esos bytes no significan lo mismo).
 */
const GAPLESS_ENCODERS = ['LAME', 'Lavf', 'Lavc'];

/**
 * @typedef {object} VbrTag  Cabecera Xing/Info (LAME) o VBRI (Fraunhofer) del primer frame.
 * @property {boolean} variable  Xing y VBRI marcan bitrate variable; Info, constante.
 * @property {number} frames  Frames de audio declarados (0 si no lo dice).
 * @property {number} bytes  Bytes del flujo declarados (0 si no lo dice).
 * @property {{ startPad: number, endPad: number } | null} gapless  Retardo del codificador y
 *   relleno final, de la extensión de LAME.
 */

/**
 * Demultiplexor de MP3 «a pelo» (.mp3): un flujo de frames MPEG Layer III, quizá con
 * etiquetas ID3v2 delante (las salta quien lo abre) e ID3v1 o APE detrás.
 *
 * El primer frame puede ser una cabecera Xing/Info o VBRI: no lleva audio (se decodifica
 * como silencio), así que no se entrega entre las muestras, pero da el número de frames (la
 * duración exacta), dice si el bitrate es variable y, en la extensión de LAME, cuánto
 * retardo y relleno añadió el codificador. Se guarda tal cual (`leadingFrame`) para
 * anteponerlo si el MP3 se copia, y con el retardo y el relleno se recorta lo que sobra si
 * se recodifica (`trim`, con la misma cuenta que FFmpeg).
 * @implements {AudioDemuxer}
 */
export class Mp3Demuxer {
  /**
   * @param {ByteSource} source
   * @param {AudioTrackInfo} track
   * @param {Mp3FrameHeader} first  Cabecera del primer frame de audio.
   * @param {number} audioStart
   */
  constructor(source, track, first, audioStart) {
    /** @private */
    this.source = source;
    /** @private */
    this.first = first;
    /** @private */
    this.audioStart = audioStart;
    /** @type {AudioTrackInfo | null} */
    this.audioTrack = track;
  }

  /**
   * @param {ByteSource} source
   * @param {number} start  Posición tras las etiquetas ID3v2.
   * @param {ContainerKind} [container]  Quién lleva los frames: un .mp3, o un WAV con MP3.
   * @returns {Promise<Mp3Demuxer>}
   */
  static async open(source, start, container = 'mp3') {
    const head = await source.read(start, SEARCH_BYTES);
    const endsFile = start + head.length >= source.size;
    const match = findFrameRun(head, 0, endsFile, 'mp3');
    const first = match === null ? null : parseMp3FrameHeader(head, match.offset);
    if (match === null || first === null) throw new Error('No se encontró ningún frame MP3.');
    const tag = readVbrTag(head, match.offset, first);
    const audioStart = start + match.offset + (tag !== null ? first.frameBytes : 0);
    const spf = first.samplesPerFrame;
    const secondsPerFrame = spf / first.sampleRate;
    let durationSeconds =
      tag !== null && tag.frames > 0 ? tag.frames * secondsPerFrame : ((source.size - audioStart) * 8) / (first.bitrateKbps * 1000);

    /** @type {AudioTrackInfo} */
    const track = {
      container,
      codecName: first.version === 1 ? 'MP3' : `MP3 (MPEG-${first.version})`,
      codec: 'mp3',
      description: undefined,
      sampleRate: first.sampleRate,
      channels: first.channels,
      durationSeconds,
      variableBitrate: tag?.variable ?? false,
    };
    if (tag !== null) {
      track.leadingFrame = head.slice(match.offset, match.offset + first.frameBytes);
      if (tag.frames > 0 && tag.bytes > 0) track.averageBitrateKbps = (tag.bytes * 8) / (tag.frames * secondsPerFrame) / 1000;
      if (tag.gapless !== null) {
        const { startPad, endPad } = tag.gapless;
        const totalFrames = tag.frames > 0 ? Math.max(0, tag.frames * spf - startPad - endPad) : null;
        track.trim = { skipFrames: startPad + DECODER_DELAY, totalFrames };
        if (totalFrames !== null) durationSeconds = totalFrames / first.sampleRate;
        track.durationSeconds = durationSeconds;
      }
    }
    const audioFirst = tag !== null ? (parseMp3FrameHeader(head, match.offset + first.frameBytes) ?? first) : first;
    return new Mp3Demuxer(source, track, audioFirst, audioStart);
  }

  /**
   * Los frames de audio, completos (cabecera incluida), en lotes.
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  samples() {
    const { sampleRate, channels, samplesPerFrame } = this.first;
    return readFramedStream({
      source: this.source,
      start: this.audioStart,
      parse: (bytes, at) => {
        const header = parseMp3FrameHeader(bytes, at);
        // Solo frames del mismo flujo: otra frecuencia o canales sería basura o un archivo pegado.
        if (header === null || header.frameBytes === 0 || header.sampleRate !== sampleRate || header.channels !== channels) return null;
        return { bytes: header.frameBytes, payloadOffset: 0, payloadBytes: header.frameBytes };
      },
      resync: (bytes, from, endsFile) => findFrameRun(bytes, from, endsFile, 'mp3')?.offset ?? -1,
      frameMicros: (samplesPerFrame / sampleRate) * 1e6,
      maxFrameBytes: MAX_FRAME_BYTES,
    });
  }
}

/**
 * Busca la cabecera Xing/Info (tras la información lateral) o VBRI (a 32 bytes de la
 * cabecera) en el frame que empieza en `at`.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {Mp3FrameHeader} header
 * @returns {VbrTag | null}
 */
function readVbrTag(bytes, at, header) {
  // En formato libre no se conoce el tamaño del frame: se mira hasta donde haya bytes.
  const frameEnd = header.frameBytes > 0 ? Math.min(bytes.length, at + header.frameBytes) : bytes.length;
  const xingAt = at + xingTagOffset(header);
  if (xingAt + 8 <= frameEnd) {
    const id = fourccAt(bytes, xingAt);
    if (id === 'Xing' || id === 'Info') {
      const flags = readU32(bytes, xingAt + 4);
      let p = xingAt + 8;
      /** @param {number} flag @returns {number} */
      const field = (flag) => {
        if ((flags & flag) === 0 || p + 4 > frameEnd) return 0;
        p += 4;
        return readU32(bytes, p - 4);
      };
      const frames = field(XING_FLAG.FRAMES);
      const streamBytes = field(XING_FLAG.BYTES);
      if ((flags & XING_FLAG.TOC) !== 0) p += XING_TOC_SIZE;
      if ((flags & XING_FLAG.QUALITY) !== 0) p += 4;
      return { variable: id === 'Xing', frames, bytes: streamBytes, gapless: readLameDelays(bytes, p, frameEnd) };
    }
  }
  const vbriAt = at + 4 + 32;
  if (vbriAt + 18 <= frameEnd && fourccAt(bytes, vbriAt) === 'VBRI') {
    return { variable: true, frames: readU32(bytes, vbriAt + 14), bytes: readU32(bytes, vbriAt + 10), gapless: null };
  }
  return null;
}

/**
 * Retardo y relleno de la extensión de LAME, que sigue a los campos de Xing/Info: versión
 * del codificador (9 bytes) y, 12 bytes después, dos números de 12 bits.
 * @param {Uint8Array} bytes
 * @param {number} at  Donde empieza la extensión.
 * @param {number} end  Fin del frame.
 * @returns {{ startPad: number, endPad: number } | null}
 */
function readLameDelays(bytes, at, end) {
  if (at + 24 > end) return null;
  const encoder = fourccAt(bytes, at);
  if (!GAPLESS_ENCODERS.includes(encoder)) return null;
  const packed = (bytes[at + 21] << 16) | (bytes[at + 22] << 8) | bytes[at + 23];
  return { startPad: packed >> 12, endPad: packed & 0xfff };
}

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {number} Entero de 32 bits big-endian sin signo.
 */
function readU32(bytes, at) {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}
