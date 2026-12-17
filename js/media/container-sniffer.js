// @ts-check
import { fourccAt } from './pcm/chunk-reading.js';
/** @import { ContainerKind } from './audio-track.js' */

/**
 * `id3`: el archivo empieza con una etiqueta ID3v2 y hay que mirar detrás (ver open-demuxer.js).
 * `asf` y `amr` se reconocen solo para no tratarlos a ciegas: ASF es el contenedor de Windows
 * Media (WMA, WMV), que ningún navegador decodifica, y AMR, el códec de voz de los móviles,
 * que algunos sí (ver amrStreamInfo).
 * @typedef {ContainerKind | 'id3' | 'asf' | 'amr' | 'unknown'} DetectedContainer
 *
 * @typedef {object} AmrStreamInfo
 * @property {string} codecName
 * @property {number} sampleRate
 */

const ISO_BMFF_TOP_LEVEL = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pnot', 'styp']);
/** Cabeceras de WAV: RIFF clásico, RIFX (big-endian) y las de 64 bits (RF64, BW64). */
const RIFF_HEADS = new Set(['RIFF', 'RIFX', 'RF64', 'BW64']);

/** GUID del objeto de cabecera de ASF, con el que empieza todo archivo de Windows Media. */
const ASF_HEADER_GUID = Object.freeze([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c]);

/** Firmas de los archivos AMR (RFC 4867, sección 5): banda estrecha y ancha, mono o multicanal. */
/** @type {ReadonlyArray<readonly [string, AmrStreamInfo]>} */
const AMR_MAGICS = [
  ['#!AMR\n', { codecName: 'AMR-NB', sampleRate: 8000 }],
  ['#!AMR-WB\n', { codecName: 'AMR-WB', sampleRate: 16000 }],
  ['#!AMR_MC1.0\n', { codecName: 'AMR-NB', sampleRate: 8000 }],
  ['#!AMR-WB_MC1.0\n', { codecName: 'AMR-WB', sampleRate: 16000 }],
];

/** Bytes de cabecera necesarios para reconocer el contenedor. */
export const SNIFF_BYTES = 16;

/**
 * Reconoce el contenedor por su firma: EBML (WebM/Matroska), cajas ISO BMFF (MP4/MOV/M4A),
 * RIFF…WAVE (WAV), FORM…AIFF/AIFC (AIFF), «OggS», «fLaC», una etiqueta ID3v2, la cabecera de
 * ASF, la de AMR o, sin contenedor, la sincronía de un frame MP3 o ADTS.
 * @param {Uint8Array} head  Primeros bytes del archivo.
 * @returns {DetectedContainer}
 */
export function detectContainer(head) {
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
  if (head.length >= ASF_HEADER_GUID.length && ASF_HEADER_GUID.every((byte, i) => head[i] === byte)) return 'asf';
  if (amrStreamInfo(head) !== null) return 'amr';
  if (head.length >= 12) {
    const first = fourccAt(head, 0);
    const form = fourccAt(head, 8);
    if (RIFF_HEADS.has(first) && form === 'WAVE') return 'wav';
    if (first === 'FORM' && (form === 'AIFF' || form === 'AIFC')) return 'aiff';
  }
  if (head.length >= 4) {
    const first = fourccAt(head, 0);
    if (first === 'OggS') return 'ogg';
    if (first === 'fLaC') return 'flac';
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return 'id3';
  }
  if (head.length >= 8 && ISO_BMFF_TOP_LEVEL.has(fourccAt(head, 4))) return 'mp4';
  return detectFrameSync(head, 0) ?? 'unknown';
}

/**
 * Códec y frecuencia de un archivo AMR, por su firma.
 * @param {Uint8Array} head
 * @returns {AmrStreamInfo | null}
 */
export function amrStreamInfo(head) {
  for (const [magic, info] of AMR_MAGICS) {
    if (head.length >= magic.length && [...magic].every((char, i) => head[i] === char.charCodeAt(0))) return info;
  }
  return null;
}

/**
 * Sincronía de un frame sin contenedor en `at`: MP3 (Layer III) o AAC en ADTS (capa 00).
 * Solo mira los dos primeros bytes; quien abra el flujo comprobará frames enteros.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {'mp3' | 'adts' | null}
 */
export function detectFrameSync(bytes, at) {
  if (bytes.length - at < 2 || bytes[at] !== 0xff) return null;
  const b1 = bytes[at + 1];
  if ((b1 & 0xf6) === 0xf0) return 'adts';
  if ((b1 & 0xe0) === 0xe0 && ((b1 >> 1) & 3) === 1) return 'mp3';
  return null;
}
