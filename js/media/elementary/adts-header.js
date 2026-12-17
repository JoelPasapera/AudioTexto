// @ts-check
/**
 * Cabecera ADTS de AAC (ISO/IEC 13818-7 y 14496-3): 7 bytes, o 9 con CRC.
 *
 * @typedef {object} AdtsHeader
 * @property {number} objectType  Tipo de objeto de audio MPEG-4 (perfil + 1; 2 = AAC-LC).
 * @property {number} sampleRateIndex
 * @property {number} sampleRate
 * @property {number} channelConfiguration  0 si los canales van en un PCE dentro del flujo.
 * @property {number} headerBytes  7 o 9.
 * @property {number} frameBytes  Frame completo, cabecera incluida.
 * @property {number} rawBlocks  Bloques AAC en el frame (casi siempre 1).
 */

const SAMPLE_RATES = Object.freeze([96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]);

/**
 * Lee la cabecera ADTS en `at`; null si no hay una válida.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {AdtsHeader | null}
 */
export function parseAdtsHeader(bytes, at) {
  if (at < 0 || bytes.length - at < 7) return null;
  // 12 bits de sincronía, ID, capa 00.
  if (bytes[at] !== 0xff || (bytes[at + 1] & 0xf6) !== 0xf0) return null;
  const protectionAbsent = bytes[at + 1] & 1;
  const b2 = bytes[at + 2];
  const sampleRateIndex = (b2 >> 2) & 0x0f;
  if (sampleRateIndex >= SAMPLE_RATES.length) return null;
  const channelConfiguration = ((b2 & 1) << 2) | (bytes[at + 3] >> 6);
  const frameBytes = ((bytes[at + 3] & 0x03) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
  const headerBytes = protectionAbsent === 1 ? 7 : 9;
  if (frameBytes <= headerBytes) return null;
  return {
    objectType: (b2 >> 6) + 1,
    sampleRateIndex,
    sampleRate: SAMPLE_RATES[sampleRateIndex],
    channelConfiguration,
    headerBytes,
    frameBytes,
    rawBlocks: (bytes[at + 6] & 0x03) + 1,
  };
}

/**
 * AudioSpecificConfig de 2 bytes equivalente a una cabecera ADTS: es lo que WebCodecs espera
 * como `description` cuando los paquetes llegan sin cabecera, igual que desde un MP4.
 * @param {AdtsHeader} header
 * @returns {Uint8Array}
 */
export function audioSpecificConfigFor(header) {
  const bits = (header.objectType << 11) | (header.sampleRateIndex << 7) | (header.channelConfiguration << 3);
  return Uint8Array.of(bits >> 8, bits & 0xff);
}

/**
 * Escritor de cabeceras ADTS para los paquetes AAC-LC de una pista (sin cabecera, como en
 * MP4 o Matroska), a partir de su AudioSpecificConfig: así se puede entregar un trozo del
 * audio como un archivo .aac a quien solo sabe leer archivos (Web Audio).
 * @param {Uint8Array} asc
 * @returns {((payloadBytes: number) => Uint8Array) | null}  null si ADTS no puede expresar
 *   esa configuración (otro perfil, frecuencia explícita o canales en un PCE).
 */
export function adtsHeaderWriter(asc) {
  if (asc.length < 2) return null;
  const objectType = asc[0] >> 3;
  const sampleRateIndex = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
  const channelConfiguration = (asc[1] >> 3) & 0x0f;
  if (objectType !== 2 || sampleRateIndex >= SAMPLE_RATES.length || channelConfiguration < 1 || channelConfiguration > 7) return null;
  const profile = objectType - 1;
  return (payloadBytes) => {
    const frameBytes = 7 + payloadBytes;
    return Uint8Array.of(
      0xff,
      0xf1, // MPEG-4, capa 00, sin CRC
      (profile << 6) | (sampleRateIndex << 2) | (channelConfiguration >> 2),
      ((channelConfiguration & 3) << 6) | (frameBytes >> 11),
      (frameBytes >> 3) & 0xff,
      ((frameBytes & 7) << 5) | 0x1f, // ocupación del búfer 0x7FF: bitrate variable
      0xfc, // un bloque de datos por frame
    );
  };
}
