// @ts-check
/**
 * Junta en orden las partes MP3 de una conversión sin retenerlas todas en el montículo de
 * JavaScript.
 *
 * Las partes llegan por índice de segmento y algo desordenadas (cada worker termina a su
 * ritmo). Las que forman el prefijo contiguo se acumulan y, cada FOLD_BYTES, se pliegan en
 * un Blob: el navegador guarda esos bytes en su almacén de blobs (fuera del montículo de la
 * página, y en disco si hace falta) y las partes quedan libres. Un Blob hecho de otros Blobs
 * los referencia sin copiarlos, así que el Blob final apenas cuesta.
 *
 * Sin esto, una hora a 320 kbps son 144 MB de partes vivas en el montículo hasta el final,
 * más su copia al crear el Blob.
 */

/** Bytes del prefijo contiguo a partir de los cuales se pliega en un Blob. */
const FOLD_BYTES = 8 << 20;

export class SegmentCollector {
  /**
   * @param {string} type  Tipo MIME del Blob final.
   * @param {number} [foldBytes]  Umbral de plegado (las pruebas usan uno pequeño).
   */
  constructor(type, foldBytes = FOLD_BYTES) {
    /** @private @readonly */
    this.type = type;
    /** @private @readonly */
    this.foldBytes = foldBytes;
    /** @private @type {Blob[]} Tramos ya plegados, en orden. */
    this.folded = [];
    /** @private @type {Uint8Array<ArrayBuffer>[]} Prefijo contiguo aún sin plegar. */
    this.run = [];
    /** @private */
    this.runBytes = 0;
    /** @private @type {Map<number, Uint8Array<ArrayBuffer>>} Partes llegadas antes de su turno. */
    this.early = new Map();
    /** @private */
    this.earlyBytes = 0;
    /** @private Índice de la siguiente parte del prefijo contiguo. */
    this.next = 0;
  }

  /** Partes recibidas hasta ahora. */
  get received() {
    return this.next + this.early.size;
  }

  /** Bytes que siguen en el montículo (sin plegar o esperando su turno). */
  get heldBytes() {
    return this.runBytes + this.earlyBytes;
  }

  /**
   * Guarda la parte `index`.
   * @param {number} index
   * @param {Uint8Array<ArrayBuffer>} bytes
   * @throws {RangeError} Si el índice no es válido o la parte ya había llegado.
   */
  put(index, bytes) {
    if (!Number.isInteger(index) || index < this.next || this.early.has(index)) {
      throw new RangeError(`Parte MP3 repetida o fuera de rango: ${index}`);
    }
    if (index !== this.next) {
      this.early.set(index, bytes);
      this.earlyBytes += bytes.byteLength;
      return;
    }
    this.extend(bytes);
    // Las que esperaban justo detrás entran ahora en el prefijo.
    let following = this.early.get(this.next);
    while (following !== undefined) {
      this.early.delete(this.next);
      this.earlyBytes -= following.byteLength;
      this.extend(following);
      following = this.early.get(this.next);
    }
  }

  /**
   * Añade una parte al final, para flujos que ya llegan en orden (la copia directa de un
   * MP3). No se mezcla con `put`.
   * @param {Uint8Array<ArrayBuffer>} bytes
   */
  append(bytes) {
    this.put(this.next, bytes);
  }

  /**
   * Si llegaron exactamente las partes 0..expected-1.
   * @param {number} expected
   * @returns {boolean}
   */
  isComplete(expected) {
    return this.next === expected && this.early.size === 0;
  }

  /**
   * Blob con el prefijo contiguo (todo, si `isComplete`).
   * @returns {Blob}
   */
  toBlob() {
    this.fold();
    return new Blob(this.folded, { type: this.type });
  }

  /**
   * @private
   * @param {Uint8Array<ArrayBuffer>} bytes
   */
  extend(bytes) {
    this.run.push(bytes);
    this.runBytes += bytes.byteLength;
    this.next++;
    if (this.runBytes >= this.foldBytes) this.fold();
  }

  /** @private */
  fold() {
    if (this.run.length === 0) return;
    this.folded.push(new Blob(this.run));
    this.run = [];
    this.runBytes = 0;
  }
}
