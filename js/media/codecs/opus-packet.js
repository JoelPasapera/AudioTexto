// @ts-check
/**
 * Duración de un paquete Opus por su byte TOC (RFC 6716, sección 3.1): la usan el lector de
 * Ogg (marcas de tiempo) y el de Matroska (cuánto audio dan los paquetes, para el recorte).
 */

/** Muestras (a 48 kHz) de un frame de Opus según su configuración (RFC 6716, tabla 2). */
const SILK_FRAME = Object.freeze([480, 960, 1920, 2880]);
const CELT_FRAME = Object.freeze([120, 240, 480, 960]);

/**
 * Muestras a 48 kHz de un paquete Opus, por su byte TOC: tamaño de frame según la
 * configuración y número de frames según el código (1, 2 o los que diga el byte siguiente).
 * @param {Uint8Array} packet
 * @returns {number}
 */
export function opusPacketSamples(packet) {
  if (packet.length === 0) return 0;
  const toc = packet[0];
  const config = toc >> 3;
  let frameSamples = 0;
  if (config < 12) {
    frameSamples = SILK_FRAME[config & 3];
  } else if (config < 16) {
    frameSamples = (config & 1) === 0 ? 480 : 960;
  } else {
    frameSamples = CELT_FRAME[config & 3];
  }
  const code = toc & 3;
  let frames = 1;
  if (code === 1 || code === 2) {
    frames = 2;
  } else if (code === 3) {
    frames = packet.length > 1 ? packet[1] & 0x3f : 0;
  }
  return frames * frameSamples;
}
