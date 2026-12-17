// @ts-check
/**
 * Lecturas pequeñas que comparten los demultiplexores de fragmentos (WAV y AIFF): los dos
 * formatos son una lista de fragmentos «código de 4 letras + tamaño + contenido», uno en
 * little-endian (RIFF) y otro en big-endian (IFF).
 */

/**
 * Código de cuatro caracteres en `at`.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {string}
 */
export function fourccAt(bytes, at) {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

/**
 * DataView sobre exactamente los bytes de `bytes` (que puede ser una vista parcial).
 * @param {Uint8Array} bytes
 * @returns {DataView}
 */
export function dataViewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Entero sin signo de 64 bits como Number (exacto hasta 2^53, más que cualquier archivo).
 * @param {DataView} view
 * @param {number} at
 * @param {boolean} littleEndian
 * @returns {number}
 */
export function readU64(view, at, littleEndian) {
  const first = view.getUint32(at, littleEndian);
  const second = view.getUint32(at + 4, littleEndian);
  return littleEndian ? second * 4294967296 + first : first * 4294967296 + second;
}

/**
 * Flotante extendido de 80 bits (IEEE 754 de doble precisión extendida, big-endian), el que
 * usa AIFF para la frecuencia de muestreo.
 * @param {DataView} view
 * @param {number} at
 * @returns {number}
 */
export function readExtended80(view, at) {
  const signAndExponent = view.getUint16(at, false);
  const exponent = signAndExponent & 0x7fff;
  const high = view.getUint32(at + 2, false);
  const low = view.getUint32(at + 6, false);
  if (exponent === 0 && high === 0 && low === 0) return 0;
  if (exponent === 0x7fff) return NaN;
  // La mantisa lleva el bit entero explícito: valor = mantisa × 2^(exponente − 16383 − 63).
  const magnitude = (high * 4294967296 + low) * Math.pow(2, exponent - 16383 - 63);
  return (signAndExponent & 0x8000) !== 0 ? -magnitude : magnitude;
}
