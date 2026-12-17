// @ts-check
/** @import { ByteSource } from './byte-source.js' */

/**
 * Lector secuencial con ventana deslizante sobre una fuente de bytes.
 *
 * Carga tramos de `windowSize` bytes y sirve lecturas pequeñas desde memoria. Saltar
 * hacia delante fuera de la ventana no lee nada: la siguiente lectura carga una ventana
 * nueva en el destino, así que los datos que no interesan (p. ej. bloques de video)
 * nunca se traen si quedan fuera de la ventana actual.
 *
 * Al cargar una ventana pide ya la siguiente (lectura anticipada): leer un tramo del
 * archivo tarda milisegundos, y así ese tiempo se solapa con el proceso de la ventana
 * actual. Si la siguiente lectura cae fuera del tramo anticipado, se lee de nuevo.
 */
export class SequentialReader {
  /**
   * @param {ByteSource} source
   * @param {number} [windowSize]
   */
  constructor(source, windowSize = 1 << 20) {
    /** @private */
    this.source = source;
    /** @private */
    this.windowSize = windowSize;
    /** @private */
    this.window = new Uint8Array(0);
    /** @private */
    this.windowStart = 0;
    /** Posición absoluta de lectura. */
    this.position = 0;
    /** @private @type {Promise<Uint8Array<ArrayBuffer>> | null} Ventana siguiente ya pedida. */
    this.ahead = null;
    /** @private */
    this.aheadStart = 0;
  }

  get size() {
    return this.source.size;
  }

  get atEnd() {
    return this.position >= this.source.size;
  }

  /**
   * Garantiza `count` bytes disponibles desde la posición actual (o hasta el final).
   * @param {number} count
   * @returns {Promise<number>} Bytes realmente disponibles (≤ count).
   */
  async ensure(count) {
    const offset = this.position - this.windowStart;
    if (offset >= 0 && offset + count <= this.window.length) return count;
    const ahead = this.ahead;
    const windowEnd = this.windowStart + this.window.length;
    // ¿Lo cubre la ventana anticipada, sola o unida al final de la actual?
    const fromWindow = offset >= 0 && offset < this.window.length && this.aheadStart === windowEnd;
    if (ahead !== null && (this.position >= this.aheadStart || fromWindow) && this.position + count <= this.aheadStart + this.windowSize) {
      const block = await ahead;
      const blockEnd = this.aheadStart + block.length;
      if (this.position + count <= blockEnd || blockEnd >= this.source.size) {
        if (this.position >= this.aheadStart) {
          this.window = block;
          this.windowStart = this.aheadStart;
        } else {
          // La lectura cruza el final de la ventana: lo que queda de ella, seguido de la anticipada.
          const tail = this.window.subarray(offset);
          const joined = new Uint8Array(tail.length + block.length);
          joined.set(tail, 0);
          joined.set(block, tail.length);
          this.window = joined;
          this.windowStart = this.position;
        }
        this.readAhead();
        return Math.min(count, blockEnd - this.position);
      }
    }
    this.window = await this.source.read(this.position, Math.max(count, this.windowSize));
    this.windowStart = this.position;
    this.readAhead();
    return Math.min(count, this.window.length);
  }

  /**
   * Pide la ventana que sigue a la actual, si el archivo continúa.
   * @private
   */
  readAhead() {
    const next = this.windowStart + this.window.length;
    if (this.window.length === 0 || next >= this.source.size) {
      this.ahead = null;
      return;
    }
    this.aheadStart = next;
    this.ahead = this.source.read(next, this.windowSize);
    // Si nadie llega a esperarla, que su fallo no quede sin atender.
    this.ahead.catch(() => {});
  }

  /**
   * Byte en `position + index`. Requiere un `ensure` previo que lo cubra.
   * @param {number} index
   * @returns {number}
   */
  peek(index) {
    return this.window[this.position - this.windowStart + index];
  }

  /**
   * Vista sin copia de los próximos `count` bytes. Requiere un `ensure` previo que los cubra
   * y solo vale hasta la siguiente llamada a `ensure` o `take` (la ventana puede cambiar).
   * @param {number} count
   * @returns {Uint8Array<ArrayBuffer>}
   */
  view(count) {
    const start = this.position - this.windowStart;
    return this.window.subarray(start, start + count);
  }

  /** @param {number} count */
  skip(count) {
    this.position += count;
  }

  /**
   * Copia `count` bytes desde la posición actual y avanza.
   * @param {number} count
   * @returns {Promise<Uint8Array<ArrayBuffer>>}
   */
  async take(count) {
    if (count > this.windowSize) {
      const bytes = await this.source.read(this.position, count);
      this.position += bytes.length;
      return bytes;
    }
    const available = await this.ensure(count);
    const start = this.position - this.windowStart;
    const bytes = this.window.slice(start, start + available);
    this.position += available;
    return bytes;
  }
}
