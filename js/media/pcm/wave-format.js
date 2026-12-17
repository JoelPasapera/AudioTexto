// @ts-check
import { describeAdpcm, imaWavFormat, isSupportedAdpcm, msAdpcmFormat } from '../adpcm/adpcm-format.js';
import { dataViewOf } from './chunk-reading.js';
import { describePcm, isSupportedPcm } from './pcm-format.js';
/** @import { AdpcmFormat } from '../adpcm/adpcm-format.js' */
/** @import { PcmFormat } from './pcm-format.js' */

/**
 * WAVEFORMATEX y WAVEFORMATEXTENSIBLE: la descripción de audio de Microsoft. La llevan el
 * fragmento `fmt ` de los WAV, las entradas `ms\0\x02`… de QuickTime y el CodecPrivate de
 * A_MS/ACM en Matroska.
 *
 * @typedef {object} WaveFormat
 * @property {number} tag  Códec (la etiqueta clásica; en EXTENSIBLE, la de su subformato).
 * @property {PcmFormat | null} pcm  Si es PCM y se sabe convertir.
 * @property {AdpcmFormat | null} adpcm  Si es ADPCM de Microsoft o IMA y se sabe decodificar.
 * @property {boolean} mp3  Si es MPEG Layer III (los datos son frames MP3).
 * @property {number} channelMask  Altavoces de los canales (WAVE_FORMAT_EXTENSIBLE), o 0.
 * @property {string} codecName
 */

export const WAVE_FORMAT_PCM = 0x0001;
export const WAVE_FORMAT_ADPCM = 0x0002;
export const WAVE_FORMAT_IEEE_FLOAT = 0x0003;
export const WAVE_FORMAT_ALAW = 0x0006;
export const WAVE_FORMAT_MULAW = 0x0007;
export const WAVE_FORMAT_IMA_ADPCM = 0x0011;
export const WAVE_FORMAT_MPEGLAYER3 = 0x0055;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/**
 * Bytes 2 a 15 del GUID de subformato de WAVE_FORMAT_EXTENSIBLE: los de KSDATAFORMAT_SUBTYPE_*,
 * cuyos dos primeros bytes repiten la etiqueta clásica (1 = PCM, 3 = flotante…).
 */
const SUBFORMAT_TAIL = Object.freeze([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]);

/** Bytes que conviene leer del fragmento: con 256 pares de coeficientes de ADPCM caben de sobra. */
export const WAVE_FORMAT_MAX_BYTES = 4096;
/** Pares de coeficientes estándar del ADPCM de Microsoft. */
const MS_STANDARD_PAIRS = 7;

/** Nombres de los códecs que no se decodifican aquí. */
/** @type {ReadonlyMap<number, string>} */
const OTHER_NAMES = new Map([
  [WAVE_FORMAT_ADPCM, 'ADPCM de Microsoft'],
  [WAVE_FORMAT_IMA_ADPCM, 'ADPCM IMA'],
  [0x0031, 'GSM 6.10'],
  [0x0050, 'MPEG (Layer I/II)'],
  [0x0160, 'WMA'],
  [0x0161, 'WMA'],
  [0x0162, 'WMA Pro'],
  [0x0163, 'WMA Lossless'],
  [0x2000, 'AC-3'],
]);

/**
 * @param {Uint8Array} body  El contenido de la estructura.
 * @param {boolean} littleEndian  Orden de sus campos (big-endian solo en RIFX).
 * @returns {WaveFormat}
 */
export function parseWaveFormat(body, littleEndian) {
  if (body.length < 16) return unknown(0, 'con la cabecera de formato dañada');
  const view = dataViewOf(body);
  let tag = view.getUint16(0, littleEndian);
  const channels = view.getUint16(2, littleEndian);
  const sampleRate = view.getUint32(4, littleEndian);
  const declaredAlign = view.getUint16(12, littleEndian);
  const bitsPerSample = view.getUint16(14, littleEndian);
  let channelMask = 0;
  if (tag === WAVE_FORMAT_EXTENSIBLE) {
    if (body.length < 40 || !SUBFORMAT_TAIL.every((byte, i) => body[26 + i] === byte)) return unknown(tag, 'con un subformato desconocido');
    channelMask = view.getUint32(20, littleEndian);
    tag = view.getUint16(24, littleEndian);
  }

  if (tag === WAVE_FORMAT_ADPCM || tag === WAVE_FORMAT_IMA_ADPCM) {
    const adpcm =
      tag === WAVE_FORMAT_ADPCM
        ? msAdpcmFormat(channels, sampleRate, declaredAlign, readCoefficients(view, littleEndian))
        : imaWavFormat(channels, sampleRate, declaredAlign, bitsPerSample);
    if (!isSupportedAdpcm(adpcm)) return unknown(tag, `${describeAdpcm(adpcm)} con un formato que no se admite`);
    return { tag, pcm: null, adpcm, mp3: false, channelMask, codecName: describeAdpcm(adpcm) };
  }
  if (tag === WAVE_FORMAT_MPEGLAYER3) return { tag, pcm: null, adpcm: null, mp3: true, channelMask: 0, codecName: 'MP3' };

  /** @type {PcmFormat['encoding'] | null} */
  let encoding = null;
  if (tag === WAVE_FORMAT_PCM) encoding = bitsPerSample <= 8 ? 'uint' : 'int';
  else if (tag === WAVE_FORMAT_IEEE_FLOAT) encoding = 'float';
  else if (tag === WAVE_FORMAT_ALAW) encoding = 'alaw';
  else if (tag === WAVE_FORMAT_MULAW) encoding = 'ulaw';
  if (encoding === null) return unknown(tag, OTHER_NAMES.get(tag) ?? `códec 0x${tag.toString(16).padStart(4, '0')}`);

  // El tamaño de cada muestra lo da el contenedor (blockAlign / canales): una muestra de
  // 24 bits válidos en un hueco de 32 se lee como entera de 32, alineada arriba.
  const containerBytes = channels > 0 && declaredAlign > 0 && declaredAlign % channels === 0 ? declaredAlign / channels : Math.ceil(bitsPerSample / 8);
  /** @type {PcmFormat} */
  const pcm = {
    encoding,
    bytesPerSample: containerBytes,
    littleEndian,
    channels,
    sampleRate,
    blockAlign: Math.max(declaredAlign, channels * containerBytes),
  };
  if (!isSupportedPcm(pcm)) return unknown(tag, `${describePcm(pcm)} con un formato que no se admite`);
  return { tag, pcm, adpcm: null, mp3: false, channelMask, codecName: describePcm(pcm) };
}

/**
 * @param {number} tag
 * @param {string} name
 * @returns {WaveFormat}
 */
function unknown(tag, name) {
  return { tag, pcm: null, adpcm: null, mp3: false, channelMask: 0, codecName: name };
}

/**
 * Coeficientes de predicción del ADPCM de Microsoft que trae la cabecera ampliada:
 * cbSize, muestras por bloque, número de pares y los pares. null si no están o no cuadran
 * (se usan los estándar).
 * @param {DataView} view
 * @param {boolean} littleEndian
 * @returns {Int16Array | null}
 */
function readCoefficients(view, littleEndian) {
  if (view.byteLength < 22) return null;
  const count = view.getUint16(20, littleEndian);
  // El formato exige al menos los siete pares estándar.
  if (count < MS_STANDARD_PAIRS || count > 256 || 22 + count * 4 > view.byteLength) return null;
  const pairs = new Int16Array(count * 2);
  for (let i = 0; i < pairs.length; i++) pairs[i] = view.getInt16(22 + i * 2, littleEndian);
  return pairs;
}
