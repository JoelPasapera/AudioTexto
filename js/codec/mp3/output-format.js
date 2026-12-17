// @ts-check
import { SUPPORTED_SAMPLE_RATES } from './constants.js';

/**
 * @typedef {'original' | 44100 | 48000} SampleRatePreference
 * @typedef {'joint' | 'stereo' | 'mono'} ChannelPreference
 *
 * @typedef {object} OutputFormat
 * @property {number} sampleRate
 * @property {1 | 2} channels
 * @property {'joint' | 'stereo'} stereoMode
 */

/**
 * Frecuencia MPEG-1 más adecuada para una fuente: la misma si es compatible; si no, la
 * de su familia (múltiplos de 11025 → 44.1 kHz, el resto → 32 o 48 kHz).
 * @param {number} sourceRate
 * @returns {number}
 */
export function nearestSupportedRate(sourceRate) {
  if (SUPPORTED_SAMPLE_RATES.includes(sourceRate)) return sourceRate;
  if (sourceRate % 11025 === 0) return 44100;
  if (sourceRate < 32000 && 32000 % sourceRate === 0) return 32000;
  return 48000;
}

/**
 * Decide el formato de salida a partir de la fuente y las preferencias del usuario.
 * @param {object} input
 * @param {number} input.sourceRate
 * @param {number} input.sourceChannels
 * @param {SampleRatePreference} input.ratePreference
 * @param {ChannelPreference} input.channelPreference
 * @returns {OutputFormat}
 */
export function resolveOutputFormat({ sourceRate, sourceChannels, ratePreference, channelPreference }) {
  const channels = channelPreference === 'mono' || sourceChannels === 1 ? 1 : 2;
  const sampleRate = ratePreference === 'original' ? nearestSupportedRate(sourceRate) : ratePreference;
  return { sampleRate, channels, stereoMode: channelPreference === 'stereo' ? 'stereo' : 'joint' };
}

/**
 * Si un audio que ya es MP3 puede copiarse tal cual en vez de recodificarse.
 *
 * La copia conserva la frecuencia, los canales y el bitrate del original, así que solo se
 * hace cuando eso cumple lo pedido: frecuencia original (o la misma), sin pasar a mono un
 * audio estéreo, y un bitrate de origen que no supere el elegido. Recodificar a un bitrate
 * mayor no recuperaría calidad y sumaría una segunda pérdida.
 * @param {{ sampleRate: number, channels: number, bitrateKbps: number }} source
 * @param {{ ratePreference: SampleRatePreference, channelPreference: ChannelPreference, bitrateKbps: number }} request
 * @returns {boolean}
 */
export function canCopyMp3(source, request) {
  if (source.bitrateKbps <= 0 || source.bitrateKbps > request.bitrateKbps) return false;
  if (request.ratePreference !== 'original' && request.ratePreference !== source.sampleRate) return false;
  return request.channelPreference !== 'mono' || source.channels === 1;
}
