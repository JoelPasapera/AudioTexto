// @ts-check
/** @import { ByteSource } from '../byte-source.js' */

/**
 * @typedef {object} Box
 * @property {string} type
 * @property {number} start  Inicio de la caja (cabecera incluida).
 * @property {number} contentStart  Inicio del contenido.
 * @property {number} end  Fin (exclusivo).
 */

/**
 * @param {Uint8Array} b
 * @param {number} p
 */
function u32(b, p) {
  return ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
}

/**
 * @param {Uint8Array} b
 * @param {number} p
 */
function fourcc(b, p) {
  return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
}

/**
 * Enumera las cajas contenidas en bytes[start, end). Se detiene ante una caja corrupta.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {Box[]}
 */
export function listBoxes(bytes, start, end) {
  /** @type {Box[]} */
  const boxes = [];
  let p = start;
  while (p + 8 <= end) {
    let size = u32(bytes, p);
    const type = fourcc(bytes, p + 4);
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = u32(bytes, p + 8) * 4294967296 + u32(bytes, p + 12);
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) break;
    boxes.push({ type, start: p, contentStart: p + header, end: p + size });
    p += size;
  }
  return boxes;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @param {string} type
 * @returns {Box | null}
 */
export function findBox(bytes, start, end, type) {
  return listBoxes(bytes, start, end).find((box) => box.type === type) ?? null;
}

/**
 * Busca una ruta de cajas anidadas, p. ej. ['mdia', 'minf', 'stbl'].
 * @param {Uint8Array} bytes
 * @param {Box} parent
 * @param {ReadonlyArray<string>} path
 * @returns {Box | null}
 */
export function findPath(bytes, parent, path) {
  /** @type {Box | null} */
  let current = parent;
  for (const type of path) {
    if (current === null) return null;
    current = findBox(bytes, current.contentStart, current.end, type);
  }
  return current;
}

/**
 * @typedef {object} TopLevelHeader
 * @property {string} type
 * @property {number} size  Tamaño total de la caja.
 * @property {number} headerSize
 */

/**
 * Lee la cabecera de una caja de nivel superior directamente del archivo.
 * @param {ByteSource} reader
 * @param {number} offset
 * @returns {Promise<TopLevelHeader | null>}
 */
export async function readTopLevelHeader(reader, offset) {
  const head = await reader.read(offset, 16);
  if (head.length < 8) return null;
  let size = u32(head, 0);
  const type = fourcc(head, 4);
  let headerSize = 8;
  if (size === 1) {
    if (head.length < 16) return null;
    size = u32(head, 8) * 4294967296 + u32(head, 12);
    headerSize = 16;
  } else if (size === 0) {
    size = reader.size - offset;
  }
  if (size < headerSize) return null;
  return { type, size, headerSize };
}
