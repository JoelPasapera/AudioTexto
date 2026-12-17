// @ts-check
/**
 * Fuente de bytes de acceso aleatorio que consumen los demultiplexores. La cumplen
 * BlobReader (lectura directa del archivo) y ReadAheadReader (con ventana de lectura previa).
 *
 * Los bytes devueltos pueden compartir memoria con una caché interna: se leen, no se
 * modifican ni se transfieren a otro hilo.
 *
 * @typedef {object} ByteSource
 * @property {number} size
 * @property {(offset: number, length: number) => Promise<Uint8Array<ArrayBuffer>>} read
 *   Hasta `length` bytes desde `offset` (menos si se alcanza el final).
 */

export {};
