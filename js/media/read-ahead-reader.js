// @ts-check
/** @import { ByteSource } from './byte-source.js' */

/** Ventana por defecto: cubre cabeceras de cajas y fragmentos típicos con una sola lectura. */
const DEFAULT_WINDOW_BYTES = 64 * 1024;
const EMPTY = new Uint8Array(0);

/**
 * Decorador con lectura previa para lecturas pequeñas.
 *
 * En el navegador cada lectura de un File es una llamada asíncrona al proceso del
 * navegador (~1 ms), así que lo caro es el número de llamadas, no los bytes. Las lecturas
 * menores que la ventana se sirven desde una ventana en caché que empieza donde falló la
 * anterior; las grandes pasan directas sin tocar la caché.
 */
export class ReadAheadReader {
  /**
   * @param {ByteSource} source
   * @param {number} [windowBytes]
   */
  constructor(source, windowBytes = DEFAULT_WINDOW_BYTES) {
    /** @private */
    this.source = source;
    /** @readonly */
    this.size = source.size;
    /** @private */
    this.windowBytes = windowBytes;
    /** @private */
    this.cacheStart = 0;
    /** @private @type {Uint8Array<ArrayBuffer>} */
    this.cache = EMPTY;
  }

  /**
   * @param {number} offset
   * @param {number} length
   * @returns {Promise<Uint8Array<ArrayBuffer>>}
   */
  async read(offset, length) {
    const start = Math.max(0, Math.min(offset, this.size));
    const end = Math.max(start, Math.min(offset + length, this.size));
    const cacheEnd = this.cacheStart + this.cache.length;
    if (start >= this.cacheStart && end <= cacheEnd) {
      return this.cache.subarray(start - this.cacheStart, end - this.cacheStart);
    }
    if (end - start >= this.windowBytes) return this.source.read(start, end - start);
    const block = await this.source.read(start, this.windowBytes);
    this.cacheStart = start;
    this.cache = block;
    return block.subarray(0, end - start);
  }
}
