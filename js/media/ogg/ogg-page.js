// @ts-check
/** @import { SequentialReader } from '../sequential-reader.js' */

/**
 * Páginas de un archivo Ogg (RFC 3533): cabecera de 27 bytes («OggS», versión, tipo, posición
 * de gránulo, número de serie, secuencia, CRC y número de segmentos), tabla de segmentos y
 * datos. Cada página lleva un CRC-32 de toda ella: si no cuadra, la página se descarta y se
 * busca la siguiente «OggS».
 *
 * @typedef {object} OggPage
 * @property {number} headerType  Bits: 1 = continúa un paquete, 2 = primera página, 4 = última.
 * @property {number} granule  Posición de gránulo (-1 si ningún paquete termina en la página).
 * @property {number} serial  Flujo lógico al que pertenece.
 * @property {Uint8Array} lacing  Tamaño de cada segmento (255 = el paquete sigue).
 * @property {Uint8Array} body  Datos; es una vista que solo vale hasta pedir la página siguiente.
 */

export const PAGE_CONTINUED = 1;
export const PAGE_FIRST = 2;

/** CRC-32 de Ogg: polinomio 0x04C11DB7 sin reflejar, valor inicial 0. */
const CRC_TABLE = buildCrcTable();

/** Lector de páginas sobre un lector secuencial. */
export class OggPageReader {
  /** @param {SequentialReader} reader */
  constructor(reader) {
    /** @private */
    this.reader = reader;
    /** @private Bytes de la página entregada la última vez (se saltan al pedir la siguiente). */
    this.pending = 0;
  }

  /** Posición en el archivo tras la última página entregada. */
  get position() {
    return this.reader.position + this.pending;
  }

  /**
   * La siguiente página válida, o null al final del archivo.
   * @returns {Promise<OggPage | null>}
   */
  async next() {
    const reader = this.reader;
    reader.skip(this.pending);
    this.pending = 0;
    while (!reader.atEnd) {
      if ((await reader.ensure(27)) < 27) return null;
      if (!isCapture(reader.view(4), 0) || reader.peek(4) !== 0) {
        await this.resync();
        continue;
      }
      const segments = reader.peek(26);
      if ((await reader.ensure(27 + segments)) < 27 + segments) return null;
      const lacing = reader.view(27 + segments).subarray(27);
      let bodyBytes = 0;
      for (const size of lacing) bodyBytes += size;
      const pageBytes = 27 + segments + bodyBytes;
      if ((await reader.ensure(pageBytes)) < pageBytes) return null;
      const page = reader.view(pageBytes);
      if (pageCrc(page) !== readU32(page, 22)) {
        reader.skip(1);
        await this.resync();
        continue;
      }
      this.pending = pageBytes;
      const low = readU32(page, 6);
      const high = readU32(page, 10);
      return {
        headerType: page[5],
        granule: low === 0xffffffff && high === 0xffffffff ? -1 : high * 4294967296 + low,
        serial: readU32(page, 14),
        lacing: page.subarray(27, 27 + segments),
        body: page.subarray(27 + segments),
      };
    }
    return null;
  }

  /**
   * Avanza hasta la siguiente «OggS» (o el final).
   * @private
   */
  async resync() {
    const reader = this.reader;
    for (;;) {
      const available = await reader.ensure(64 * 1024);
      if (available < 4) {
        reader.skip(available);
        return;
      }
      const bytes = reader.view(available);
      for (let at = 1; at + 4 <= available; at++) {
        if (isCapture(bytes, at)) {
          reader.skip(at);
          return;
        }
      }
      reader.skip(available - 3);
    }
  }
}

/**
 * Busca hacia atrás, en el final del archivo, la última página del flujo `serial` con
 * posición de gránulo, para saber la duración sin recorrerlo entero. Solo vale si esa
 * página es también la última del archivo (ver lastPageSerial): si no, detrás hay otras
 * pistas encadenadas.
 * @param {Uint8Array} tail  Últimos bytes del archivo.
 * @param {number} serial
 * @returns {number} Posición de gránulo, o -1.
 */
export function lastGranule(tail, serial) {
  for (let at = tail.length - 27; at >= 0; at--) {
    if (!isCapture(tail, at) || readU32(tail, at + 14) !== serial) continue;
    const low = readU32(tail, at + 6);
    const high = readU32(tail, at + 10);
    if (low === 0xffffffff && high === 0xffffffff) continue;
    return high * 4294967296 + low;
  }
  return -1;
}

/**
 * Número de serie de la última página del archivo (la última «OggS» del final), o -1.
 * @param {Uint8Array} tail  Últimos bytes del archivo.
 * @returns {number}
 */
export function lastPageSerial(tail) {
  for (let at = tail.length - 27; at >= 0; at--) {
    if (isCapture(tail, at) && tail[at + 4] === 0) return readU32(tail, at + 14);
  }
  return -1;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {boolean} Si en `at` está la marca «OggS».
 */
function isCapture(bytes, at) {
  return bytes[at] === 0x4f && bytes[at + 1] === 0x67 && bytes[at + 2] === 0x67 && bytes[at + 3] === 0x53;
}

/**
 * CRC de una página completa, contando como cero su propio campo de CRC (bytes 22-25).
 * @param {Uint8Array} page
 * @returns {number}
 */
function pageCrc(page) {
  let crc = 0;
  for (let i = 0; i < 22; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ page[i]) & 0xff]) >>> 0;
  }
  for (let i = 22; i < 26; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[(crc >>> 24) & 0xff]) >>> 0;
  }
  for (let i = 26; i < page.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ page[i]) & 0xff]) >>> 0;
  }
  return crc;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {number} Entero de 32 bits little-endian sin signo.
 */
function readU32(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

/** @returns {Uint32Array} */
function buildCrcTable() {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    table[i] = r >>> 0;
  }
  return table;
}
