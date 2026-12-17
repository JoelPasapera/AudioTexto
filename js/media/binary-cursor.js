// @ts-check
/**
 * Cursor big-endian sobre bytes en memoria, para analizar cajas MP4 y elementos EBML.
 */
export class BinaryCursor {
  /**
   * @param {Uint8Array} bytes
   * @param {number} [position]
   */
  constructor(bytes, position = 0) {
    /** @readonly */
    this.bytes = bytes;
    /** @private */
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.position = position;
  }

  get remaining() {
    return this.bytes.length - this.position;
  }

  /** @param {number} count */
  skip(count) {
    this.position += count;
  }

  u8() {
    return this.view.getUint8(this.position++);
  }

  u16() {
    const v = this.view.getUint16(this.position);
    this.position += 2;
    return v;
  }

  i16() {
    const v = this.view.getInt16(this.position);
    this.position += 2;
    return v;
  }

  u24() {
    const v = (this.view.getUint16(this.position) << 8) | this.view.getUint8(this.position + 2);
    this.position += 3;
    return v;
  }

  u32() {
    const v = this.view.getUint32(this.position);
    this.position += 4;
    return v;
  }

  i32() {
    const v = this.view.getInt32(this.position);
    this.position += 4;
    return v;
  }

  /** Entero de 64 bits como Number (exacto hasta 2^53). */
  u64() {
    const hi = this.view.getUint32(this.position);
    const lo = this.view.getUint32(this.position + 4);
    this.position += 8;
    return hi * 4294967296 + lo;
  }

  /**
   * Entero sin signo de 1 a 8 bytes.
   * @param {number} length
   */
  uint(length) {
    let v = 0;
    for (let i = 0; i < length; i++) v = v * 256 + this.view.getUint8(this.position + i);
    this.position += length;
    return v;
  }

  /**
   * Flotante IEEE de 4 u 8 bytes.
   * @param {number} length
   */
  float(length) {
    const v = length === 4 ? this.view.getFloat32(this.position) : this.view.getFloat64(this.position);
    this.position += length;
    return v;
  }

  /** Código de cuatro caracteres (tipo de caja MP4). */
  fourcc() {
    const b = this.bytes;
    const p = this.position;
    this.position += 4;
    return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
  }

  /**
   * Cadena ASCII de longitud fija, sin los ceros finales.
   * @param {number} length
   */
  ascii(length) {
    let s = '';
    for (let i = 0; i < length; i++) {
      const c = this.bytes[this.position + i];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    this.position += length;
    return s;
  }

  /**
   * Vista (sin copia) de los próximos `count` bytes.
   * @param {number} count
   */
  view8(count) {
    const v = this.bytes.subarray(this.position, this.position + count);
    this.position += count;
    return v;
  }
}
