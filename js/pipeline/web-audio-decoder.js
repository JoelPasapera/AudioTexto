// @ts-check
/** @import { SampleRatePreference } from '../codec/mp3/output-format.js' */

/**
 * Decodificación de respaldo con Web Audio (`decodeAudioData`).
 *
 * El navegador demultiplexa y decodifica cualquier formato que sepa reproducir y remuestrea a
 * la frecuencia del contexto. Su costo: necesita el archivo entero en memoria, decodifica
 * todo de una vez y solo existe en el hilo principal. Por eso es el camino secundario, y por
 * eso hay dos ayudas para gastar lo justo:
 *
 * - la prueba (`probeWithWebAudio`): decodificar solo el principio del archivo dice si el
 *   navegador lo entiende sin cargar el resto (ver fallback-hint.js);
 * - la frecuencia (`webAudioRate`): decodificar a la de origen (o a la de salida, si es
 *   menor) evita que un audio de voz a 8 kHz ocupe seis veces más a 48 kHz.
 */

/**
 * @typedef {object} DecodedAudio
 * @property {number} sampleRate
 * @property {Float32Array[]} planes  Un plano por canal de origen.
 * @property {number} frames
 */

/** Bytes del principio del archivo con que se prueba si el navegador lo entiende. */
export const PROBE_BYTES = 1 << 20;
/** Frecuencia del contexto cuando no se conoce la de origen ni se pidió otra. */
const DEFAULT_RATE = 44100;

/**
 * Frecuencia a la que conviene decodificar: la de origen si se conoce (o la pedida, si es
 * menor: el navegador ya entrega el audio remuestreado y ocupa menos). Si se pide más que la
 * de origen, se decodifica a la de origen y se remuestrea después por segmentos.
 * @param {SampleRatePreference} preference
 * @param {number | null} sourceRate
 * @returns {number}
 */
export function webAudioRate(preference, sourceRate) {
  if (sourceRate === null) return preference === 'original' ? DEFAULT_RATE : preference;
  if (preference === 'original') return sourceRate;
  return Math.min(preference, sourceRate);
}

/**
 * Decodifica un archivo (o un trozo) entero.
 * @param {Blob} file
 * @param {number} sampleRate  Frecuencia a la que se remuestrea.
 * @returns {Promise<DecodedAudio>}
 */
export async function decodeWithWebAudio(file, sampleRate) {
  const bytes = await file.arrayBuffer();
  const buffer = await contextAt(sampleRate).decodeAudioData(bytes);
  const planes = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) planes.push(buffer.getChannelData(c));
  return { sampleRate: buffer.sampleRate, planes, frames: buffer.length };
}

/**
 * Comprueba si el navegador sabe decodificar el formato, con el principio del archivo.
 * Rechaza si no da ninguna muestra.
 * @param {Blob} file
 * @param {number} sampleRate
 * @returns {Promise<void>}
 */
export async function probeWithWebAudio(file, sampleRate) {
  const bytes = await file.slice(0, PROBE_BYTES).arrayBuffer();
  const buffer = await contextAt(sampleRate).decodeAudioData(bytes);
  if (buffer.length === 0) throw new Error('El principio del archivo no tiene audio que el navegador sepa decodificar.');
}

/**
 * Contexto sin salida de audio a la frecuencia pedida, o a la habitual si el navegador no la
 * admite (la especificación solo garantiza de 8 a 96 kHz).
 * OfflineAudioContext no abre el dispositivo de audio ni depende de la política de autoplay.
 * @param {number} sampleRate
 * @returns {OfflineAudioContext}
 */
function contextAt(sampleRate) {
  try {
    return new OfflineAudioContext(1, 1, sampleRate);
  } catch {
    return new OfflineAudioContext(1, 1, DEFAULT_RATE);
  }
}
