// @ts-check
/** @import { ByteSource } from './byte-source.js' */

const EMPTY = new Uint8Array(0);

/**
 * Fuente que termina en `end`: para quien la lee, lo que hay detrás no existe. Sirve para
 * leer con un lector de flujos un trozo de otro contenedor (los frames MP3 del fragmento
 * `data` de un WAV) sin que se asome a lo que va después (otros fragmentos, etiquetas).
 * @param {ByteSource} source
 * @param {number} end
 * @returns {ByteSource}
 */
export function limitSource(source, end) {
  const size = Math.max(0, Math.min(end, source.size));
  return {
    size,
    read: (offset, length) => (offset >= size ? Promise.resolve(EMPTY) : source.read(offset, Math.min(length, size - offset))),
  };
}
