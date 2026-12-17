// @ts-check
/**
 * Descripción de un PCM sin comprimir, común a WAV, AIFF, MOV/MP4 y Matroska.
 *
 * Con PCM no hace falta decodificador: los bytes ya son las muestras, solo hay que pasarlas
 * a flotante y separar los canales (pcm-converter.js). Por eso estos formatos se leen por
 * partes directamente, sin WebCodecs ni Web Audio.
 *
 * @typedef {'int' | 'uint' | 'float' | 'alaw' | 'ulaw'} PcmEncoding
 *   `int`: entero con signo en complemento a dos. `uint`: entero sin signo (el de 8 bits de
 *   WAV, centrado en 128). `float`: IEEE 754. `alaw` / `ulaw`: G.711 de 8 bits.
 *
 * @typedef {object} PcmFormat
 * @property {PcmEncoding} encoding
 * @property {number} bytesPerSample  Bytes de cada muestra de un canal (1, 2, 3, 4 u 8).
 * @property {boolean} littleEndian
 * @property {number} channels
 * @property {number} sampleRate
 * @property {number} blockAlign  Bytes de un frame (una muestra de cada canal). Puede ser
 *   mayor que `channels × bytesPerSample` si el contenedor deja relleno.
 */

/** Frecuencias que se aceptan: fuera de este rango, el archivo casi seguro está dañado. */
const MIN_SAMPLE_RATE = 1000;
const MAX_SAMPLE_RATE = 768000;
/** Canales que se aceptan (WAVE define posiciones para 18; más es un archivo dañado). */
const MAX_CHANNELS = 32;

/** Tamaños de muestra posibles para cada codificación. */
/** @type {Readonly<Record<PcmEncoding, ReadonlyArray<number>>>} */
const SAMPLE_SIZES = Object.freeze({
  int: [1, 2, 3, 4],
  uint: [1],
  float: [4, 8],
  alaw: [1],
  ulaw: [1],
});

/**
 * Si el formato es coherente y se sabe convertir.
 * @param {PcmFormat} format
 * @returns {boolean}
 */
export function isSupportedPcm(format) {
  return (
    SAMPLE_SIZES[format.encoding].includes(format.bytesPerSample) &&
    Number.isInteger(format.channels) &&
    format.channels >= 1 &&
    format.channels <= MAX_CHANNELS &&
    format.sampleRate >= MIN_SAMPLE_RATE &&
    format.sampleRate <= MAX_SAMPLE_RATE &&
    Number.isInteger(format.blockAlign) &&
    format.blockAlign >= format.channels * format.bytesPerSample
  );
}

/**
 * Nombre legible del formato, para mostrarlo como códec de origen.
 * @param {PcmFormat} format
 * @returns {string}
 */
export function describePcm(format) {
  switch (format.encoding) {
    case 'alaw':
      return 'PCM A-law (G.711)';
    case 'ulaw':
      return 'PCM μ-law (G.711)';
    case 'float':
      return `PCM ${format.bytesPerSample * 8} bits en coma flotante`;
    default:
      return `PCM ${format.bytesPerSample * 8} bits`;
  }
}
