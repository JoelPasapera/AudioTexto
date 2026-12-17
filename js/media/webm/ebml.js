// @ts-check
/** @import { SequentialReader } from '../sequential-reader.js' */

/** Identificadores EBML/Matroska usados por el demultiplexor. */
export const EBML_ID = Object.freeze({
  EBML: 0x1a45dfa3,
  SEGMENT: 0x18538067,
  SEEK_HEAD: 0x114d9b74,
  INFO: 0x1549a966,
  TIMESTAMP_SCALE: 0x2ad7b1,
  DURATION: 0x4489,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_NUMBER: 0xd7,
  TRACK_TYPE: 0x83,
  CODEC_ID: 0x86,
  CODEC_PRIVATE: 0x63a2,
  CODEC_DELAY: 0x56aa,
  AUDIO: 0xe1,
  SAMPLING_FREQUENCY: 0xb5,
  OUTPUT_SAMPLING_FREQUENCY: 0x78b5,
  CHANNELS: 0x9f,
  BIT_DEPTH: 0x6264,
  CLUSTER: 0x1f43b675,
  CLUSTER_TIMESTAMP: 0xe7,
  SIMPLE_BLOCK: 0xa3,
  BLOCK_GROUP: 0xa0,
  BLOCK: 0xa1,
  DISCARD_PADDING: 0x75a2,
  CUES: 0x1c53bb6b,
  TAGS: 0x1254c367,
  CHAPTERS: 0x1043a770,
  ATTACHMENTS: 0x1941a469,
});

/**
 * Elementos hijos directos de Segment: delimitan los Cluster de tamaño desconocido.
 * @type {ReadonlySet<number>}
 */
export const SEGMENT_CHILDREN = new Set([
  EBML_ID.CLUSTER, EBML_ID.CUES, EBML_ID.TAGS, EBML_ID.CHAPTERS, EBML_ID.ATTACHMENTS,
  EBML_ID.SEEK_HEAD, EBML_ID.INFO, EBML_ID.TRACKS, EBML_ID.EBML, EBML_ID.SEGMENT,
]);

/** Tamaño desconocido (todos los bits de valor a 1). */
export const UNKNOWN_SIZE = -1;

/**
 * @typedef {object} ElementHeader
 * @property {number} id  Con los bits marcadores incluidos, como en la especificación.
 * @property {number} size  Tamaño del contenido o UNKNOWN_SIZE.
 * @property {number} headerLength
 */

/**
 * Lee la cabecera de un elemento en la posición actual del lector y avanza tras ella.
 * @param {SequentialReader} reader
 * @returns {Promise<ElementHeader | null>}  null al final del archivo o ante datos inválidos.
 */
export async function readElementHeader(reader) {
  const available = await reader.ensure(12);
  if (available < 2) return null;
  const first = reader.peek(0);
  const idLength = vintLength(first);
  if (idLength === 0 || idLength > 4 || idLength >= available) return null;
  let id = 0;
  for (let i = 0; i < idLength; i++) id = id * 256 + reader.peek(i);
  const sizeFirst = reader.peek(idLength);
  const sizeLength = vintLength(sizeFirst);
  if (sizeLength === 0 || idLength + sizeLength > available) return null;
  let size = sizeFirst & (0xff >> sizeLength);
  let allOnes = size === 0xff >> sizeLength;
  for (let i = 1; i < sizeLength; i++) {
    const b = reader.peek(idLength + i);
    if (b !== 0xff) allOnes = false;
    size = size * 256 + b;
  }
  reader.skip(idLength + sizeLength);
  return { id, size: allOnes ? UNKNOWN_SIZE : size, headerLength: idLength + sizeLength };
}

/**
 * Longitud de un entero de longitud variable a partir de su primer byte (0 si inválido).
 * @param {number} firstByte
 * @returns {number}
 */
export function vintLength(firstByte) {
  for (let i = 0; i < 8; i++) if (firstByte & (0x80 >> i)) return i + 1;
  return 0;
}

/**
 * Recorre los elementos hijos de un cuerpo ya cargado en memoria.
 * @param {Uint8Array} bytes
 * @param {(id: number, start: number, size: number) => void} visit
 */
export function forEachChild(bytes, visit) {
  let p = 0;
  while (p < bytes.length) {
    const idLength = vintLength(bytes[p]);
    if (idLength === 0 || idLength > 4 || p + idLength >= bytes.length) return;
    let id = 0;
    for (let i = 0; i < idLength; i++) id = id * 256 + bytes[p + i];
    const sizeLength = vintLength(bytes[p + idLength]);
    if (sizeLength === 0 || p + idLength + sizeLength > bytes.length) return;
    let size = bytes[p + idLength] & (0xff >> sizeLength);
    for (let i = 1; i < sizeLength; i++) size = size * 256 + bytes[p + idLength + i];
    const start = p + idLength + sizeLength;
    if (start + size > bytes.length) return;
    visit(id, start, size);
    p = start + size;
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} size
 * @returns {number}
 */
export function readUint(bytes, start, size) {
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + bytes[start + i];
  return v;
}

/**
 * Entero con signo de EBML (complemento a dos, big-endian, de 1 a 8 bytes).
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} size
 * @returns {number}
 */
export function readInt(bytes, start, size) {
  if (size === 0) return 0;
  const value = readUint(bytes, start, size);
  return bytes[start] >= 0x80 ? value - 2 ** (8 * size) : value;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} size  4 u 8.
 * @returns {number}
 */
export function readFloat(bytes, start, size) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, size);
  return size === 4 ? view.getFloat32(0) : size === 8 ? view.getFloat64(0) : 0;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} size
 * @returns {string}
 */
export function readString(bytes, start, size) {
  let s = '';
  for (let i = 0; i < size && bytes[start + i] !== 0; i++) s += String.fromCharCode(bytes[start + i]);
  return s;
}
