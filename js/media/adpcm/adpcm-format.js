// @ts-check
import { MS_MAX_COEFFICIENT, MS_STANDARD_COEFFICIENTS } from './adpcm-tables.js';

/**
 * Descripción de un ADPCM que se decodifica aquí mismo, por bloques, sin WebCodecs (ningún
 * navegador lo trae): el de Microsoft y el IMA de los WAV, y el IMA de Apple («ima4») de
 * AIFF-C y QuickTime.
 *
 * Los tres guardan el audio en bloques de tamaño fijo que empiezan con una cabecera por
 * canal (muestra y paso iniciales), así que cada bloque se decodifica por su cuenta (en
 * «ima4», casi: el estado sigue de un bloque al siguiente si la cabecera lo confirma).
 *
 * @typedef {'ms' | 'ima' | 'ima-qt'} AdpcmVariant
 *   `ms`: ADPCM de Microsoft (WAVE_FORMAT_ADPCM, 0x0002). `ima`: IMA/DVI de WAV
 *   (WAVE_FORMAT_IMA_ADPCM, 0x0011), con códigos de 2 a 5 bits. `ima-qt`: IMA de Apple,
 *   bloques de 34 bytes por canal con 64 muestras.
 *
 * @typedef {object} AdpcmFormat
 * @property {AdpcmVariant} variant
 * @property {number} channels
 * @property {number} sampleRate
 * @property {number} blockAlign  Bytes de un bloque (todos los canales).
 * @property {number} framesPerBlock  Frames que da un bloque completo.
 * @property {number} bitsPerSample  Bits de cada código (4 salvo en las variantes de IMA de WAV).
 * @property {Int16Array} coefficients  Solo `ms`: pares de predicción [c1, c2, c1, c2…] en 1/256.
 */

/** Bytes de cabecera por canal en cada bloque. */
const MS_HEADER_BYTES = 7;
const IMA_HEADER_BYTES = 4;
/** «ima4»: cada bloque de un canal son 2 bytes de cabecera y 32 de códigos (64 muestras). */
export const IMA_QT_CHANNEL_BYTES = 34;
export const IMA_QT_FRAMES = 64;

/**
 * En IMA de WAV los códigos van en grupos de palabras de 4 bytes por canal, entrelazadas:
 * bytes y muestras de cada grupo según los bits del código (los mismos que FFmpeg).
 * @type {Readonly<Record<number, { bytes: number, samples: number }>>}
 */
export const IMA_WAV_GROUPS = Object.freeze({
  2: { bytes: 4, samples: 16 },
  3: { bytes: 12, samples: 32 },
  4: { bytes: 4, samples: 8 },
  5: { bytes: 20, samples: 32 },
});

/**
 * Canales admitidos. Los formatos solo definen mono y estéreo; con más, el de Microsoft
 * sigue la disposición de FFmpeg (cada canal entero tras otro) y los IMA, la natural del
 * formato (palabras o bloques de cada canal entrelazados).
 */
const MAX_CHANNELS = { ms: 6, ima: 8, 'ima-qt': 8 };
const MIN_SAMPLE_RATE = 1000;
const MAX_SAMPLE_RATE = 768000;
/** El campo de muestras por bloque de WAVEFORMATEX es de 16 bits. */
const MAX_FRAMES_PER_BLOCK = 65535;

/**
 * Frames que da un bloque de `length` bytes: el completo, o uno truncado al final del
 * archivo (se decodifica lo que traiga). Es la misma cuenta que FFmpeg.
 * @param {AdpcmFormat} format
 * @param {number} length  Bytes del bloque (como mucho `blockAlign`).
 * @returns {number}  0 si no llega a dar ninguna muestra.
 */
export function adpcmFramesIn(format, length) {
  const { channels } = format;
  const bytes = Math.min(length, format.blockAlign);
  switch (format.variant) {
    case 'ms': {
      if (bytes < MS_HEADER_BYTES * channels) return 0;
      // Con más de dos canales cada canal va entero tras otro: un bloque truncado no sirve.
      if (channels > 2 && bytes < format.blockAlign) return 0;
      // Dos muestras en la cabecera y dos por byte de códigos (en estéreo, una de cada canal).
      return Math.floor(((bytes - 6 * channels) * 2) / channels);
    }
    case 'ima': {
      if (bytes < IMA_HEADER_BYTES * channels) return 0;
      const group = IMA_WAV_GROUPS[format.bitsPerSample];
      // La muestra de la cabecera y los grupos completos.
      return 1 + Math.floor((bytes - IMA_HEADER_BYTES * channels) / (group.bytes * channels)) * group.samples;
    }
    case 'ima-qt':
      return bytes >= IMA_QT_CHANNEL_BYTES * channels ? IMA_QT_FRAMES : 0;
    default:
      return 0;
  }
}

/**
 * ADPCM de Microsoft. Los coeficientes de la cabecera se usan si son coherentes; si no, los
 * estándar (los siete primeros siempre lo son).
 * @param {number} channels
 * @param {number} sampleRate
 * @param {number} blockAlign
 * @param {Int16Array | null} coefficients
 * @returns {AdpcmFormat}
 */
export function msAdpcmFormat(channels, sampleRate, blockAlign, coefficients) {
  const usable = coefficients !== null && coefficients.length >= 2 && coefficients.every((value) => Math.abs(value) <= MS_MAX_COEFFICIENT);
  /** @type {AdpcmFormat} */
  const format = {
    variant: 'ms',
    channels,
    sampleRate,
    blockAlign,
    framesPerBlock: 0,
    bitsPerSample: 4,
    coefficients: usable ? coefficients : MS_STANDARD_COEFFICIENTS,
  };
  format.framesPerBlock = adpcmFramesIn(format, blockAlign);
  return format;
}

/**
 * IMA/DVI de WAV.
 * @param {number} channels
 * @param {number} sampleRate
 * @param {number} blockAlign
 * @param {number} bitsPerSample  2, 3, 4 o 5.
 * @returns {AdpcmFormat}
 */
export function imaWavFormat(channels, sampleRate, blockAlign, bitsPerSample) {
  /** @type {AdpcmFormat} */
  const format = {
    variant: 'ima',
    channels,
    sampleRate,
    blockAlign,
    framesPerBlock: 0,
    bitsPerSample,
    coefficients: MS_STANDARD_COEFFICIENTS,
  };
  format.framesPerBlock = IMA_WAV_GROUPS[bitsPerSample] === undefined ? 0 : adpcmFramesIn(format, blockAlign);
  return format;
}

/**
 * IMA de Apple («ima4»): el tamaño de bloque lo fija el formato.
 * @param {number} channels
 * @param {number} sampleRate
 * @returns {AdpcmFormat}
 */
export function imaQtFormat(channels, sampleRate) {
  return {
    variant: 'ima-qt',
    channels,
    sampleRate,
    blockAlign: IMA_QT_CHANNEL_BYTES * channels,
    framesPerBlock: IMA_QT_FRAMES,
    bitsPerSample: 4,
    coefficients: MS_STANDARD_COEFFICIENTS,
  };
}

/**
 * Si el formato es coherente y se sabe decodificar.
 * @param {AdpcmFormat} format
 * @returns {boolean}
 */
export function isSupportedAdpcm(format) {
  const { channels, blockAlign } = format;
  if (!Number.isInteger(channels) || channels < 1 || channels > MAX_CHANNELS[format.variant]) return false;
  if (!(format.sampleRate >= MIN_SAMPLE_RATE && format.sampleRate <= MAX_SAMPLE_RATE)) return false;
  if (!Number.isInteger(blockAlign) || format.framesPerBlock < 1 || format.framesPerBlock > MAX_FRAMES_PER_BLOCK) return false;
  switch (format.variant) {
    case 'ms':
      // Bloques que reparten por igual entre canales, y al menos un byte de códigos.
      return blockAlign % channels === 0 && blockAlign > MS_HEADER_BYTES * channels && format.coefficients.length % 2 === 0;
    case 'ima':
      return IMA_WAV_GROUPS[format.bitsPerSample] !== undefined && format.framesPerBlock > 1;
    case 'ima-qt':
      return blockAlign === IMA_QT_CHANNEL_BYTES * channels;
    default:
      return false;
  }
}

/**
 * Nombre legible, para mostrarlo como códec de origen.
 * @param {AdpcmFormat} format
 * @returns {string}
 */
export function describeAdpcm(format) {
  switch (format.variant) {
    case 'ms':
      return 'ADPCM de Microsoft';
    case 'ima':
      return format.bitsPerSample === 4 ? 'ADPCM IMA' : `ADPCM IMA de ${format.bitsPerSample} bits`;
    default:
      return 'ADPCM IMA de Apple (ima4)';
  }
}
