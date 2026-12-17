// @ts-check
/**
 * Escritor de bits MSB-first sobre un Uint8Array preasignado.
 *
 * Acumula en un entero de 32 bits y vuelca bytes completos en cuanto los hay, de modo
 * que el acumulador nunca guarda más de 7 bits pendientes. Cada llamada admite hasta
 * 24 bits, lo que mantiene la cuenta dentro de los 31 bits positivos de un int32.
 * No reserva memoria al escribir: la capacidad se fija en el constructor.
 */
export class BitWriter {
  /** @param {number} capacityBytes */
  constructor(capacityBytes) {
    /** @readonly */
    this.bytes = new Uint8Array(capacityBytes);
    /** Bytes completos escritos. */
    this.bytePos = 0;
    /** @private */
    this.acc = 0;
    /** @private */
    this.accBits = 0;
  }

  reset() {
    this.bytePos = 0;
    this.acc = 0;
    this.accBits = 0;
  }

  /**
   * Escribe los `count` bits menos significativos de `value`.
   * @param {number} value
   * @param {number} count Entre 0 y 24.
   */
  write(value, count) {
    if (count === 0) return;
    const acc = (this.acc << count) | (value & ((1 << count) - 1));
    let bits = this.accBits + count;
    const out = this.bytes;
    let pos = this.bytePos;
    while (bits >= 8) {
      bits -= 8;
      out[pos++] = (acc >>> bits) & 0xff;
    }
    this.acc = acc & ((1 << bits) - 1);
    this.accBits = bits;
    this.bytePos = pos;
  }

  /** Total de bits escritos. */
  get bitLength() {
    return this.bytePos * 8 + this.accBits;
  }

  /** Rellena con ceros hasta el siguiente límite de byte. */
  alignToByte() {
    if (this.accBits > 0) this.write(0, 8 - this.accBits);
  }
}
