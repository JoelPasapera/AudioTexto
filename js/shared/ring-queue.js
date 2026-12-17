// @ts-check
/**
 * Cola FIFO sobre un arreglo circular que crece por duplicación.
 * `push` y `shift` son O(1) amortizado, a diferencia de `Array.prototype.shift`.
 * @template T
 */
export class RingQueue {
  /** @param {number} [capacity] Potencia de 2. */
  constructor(capacity = 16) {
    /** @private @type {Array<T | undefined>} */
    this.items = new Array(capacity);
    /** @private */
    this.head = 0;
    /** @private */
    this.count = 0;
  }

  get size() {
    return this.count;
  }

  /** @param {T} item */
  push(item) {
    if (this.count === this.items.length) this.grow();
    this.items[(this.head + this.count) & (this.items.length - 1)] = item;
    this.count++;
  }

  /** @returns {T | undefined} */
  shift() {
    if (this.count === 0) return undefined;
    const item = this.items[this.head];
    this.items[this.head] = undefined;
    this.head = (this.head + 1) & (this.items.length - 1);
    this.count--;
    return item;
  }

  /** Vacía la cola devolviendo sus elementos en orden. */
  drain() {
    /** @type {T[]} */
    const out = [];
    for (let item = this.shift(); item !== undefined; item = this.shift()) out.push(item);
    return out;
  }

  /** @private */
  grow() {
    /** @type {Array<T | undefined>} */
    const next = new Array(this.items.length * 2);
    for (let i = 0; i < this.count; i++) next[i] = this.items[(this.head + i) & (this.items.length - 1)];
    this.items = next;
    this.head = 0;
  }
}
