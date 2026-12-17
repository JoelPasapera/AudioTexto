// @ts-check
/**
 * Lectura de acceso aleatorio sobre un Blob/File sin cargarlo entero en memoria:
 * cada lectura pide al navegador solo el tramo [offset, offset + length).
 */
export class BlobReader {
  /** @param {Blob} blob */
  constructor(blob) {
    /** @private */
    this.blob = blob;
    /** @readonly */
    this.size = blob.size;
  }

  /**
   * Lee hasta `length` bytes desde `offset` (menos si se alcanza el final).
   * @param {number} offset
   * @param {number} length
   * @returns {Promise<Uint8Array<ArrayBuffer>>}
   */
  async read(offset, length) {
    const start = Math.max(0, Math.min(offset, this.size));
    const end = Math.max(start, Math.min(offset + length, this.size));
    return new Uint8Array(await this.blob.slice(start, end).arrayBuffer());
  }
}
