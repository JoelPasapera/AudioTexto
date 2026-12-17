// @ts-check
/**
 * Búfer de bytes que crece por duplicación (amortizado O(1) por byte).
 * Acumula los frames emitidos por el ensamblador hasta que se recogen con `take()`.
 */
export class ByteSink {
  /** @param {number} [initialCapacity] */
  constructor(initialCapacity = 1 << 16) {
    /** @private */
    this.buffer = new Uint8Array(initialCapacity);
    /** Bytes válidos acumulados. */
    this.length = 0;
  }

  /**
   * Copia `src[start, end)` al final del búfer.
   * @param {Uint8Array} src
   * @param {number} start
   * @param {number} end
   */
  append(src, start, end) {
    const count = end - start;
    this.ensureCapacity(this.length + count);
    const target = this.buffer;
    const shift = this.length - start;
    for (let i = start; i < end; i++) target[shift + i] = src[i];
    this.length += count;
  }

  /** Descarta lo acumulado sin liberar la capacidad reservada. */
  clear() {
    this.length = 0;
  }

  /**
   * Devuelve una copia exacta de lo acumulado y vacía el sumidero.
   * La copia es propia, así que puede transferirse a otro hilo sin afectar al búfer interno.
   * @returns {Uint8Array<ArrayBuffer>}
   */
  take() {
    const out = this.buffer.slice(0, this.length);
    this.length = 0;
    return out;
  }

  /**
   * @private
   * @param {number} minCapacity
   */
  ensureCapacity(minCapacity) {
    if (minCapacity <= this.buffer.length) return;
    let capacity = this.buffer.length * 2;
    while (capacity < minCapacity) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }
}
