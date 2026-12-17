// @ts-check
/**
 * Cabecera de un frame MPEG audio Layer III (los 4 primeros bytes de cada frame).
 *
 * @typedef {object} Mp3FrameHeader
 * @property {1 | 2 | 2.5} version  MPEG-1, MPEG-2 o MPEG-2.5.
 * @property {number} sampleRate
 * @property {number} bitrateKbps  0 en «formato libre».
 * @property {1 | 2} channels
 * @property {'stereo' | 'joint' | 'dual' | 'mono'} channelMode
 * @property {number} samplesPerFrame
 * @property {number} frameBytes  Bytes del frame completo, cabecera y relleno incluidos (0 en
 *   formato libre, cuyo tamaño no se puede saber por la cabecera).
 */

const BITRATES_MPEG1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES_MPEG1 = [44100, 48000, 32000];
const RATES_MPEG2 = [22050, 24000, 16000];
const RATES_MPEG25 = [11025, 12000, 8000];
/** @type {ReadonlyArray<Mp3FrameHeader['channelMode']>} */
const MODES = ['stereo', 'joint', 'dual', 'mono'];

/**
 * Lee la cabecera del frame que empieza en `offset`; null si no es un frame Layer III válido.
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {Mp3FrameHeader | null}
 */
export function parseMp3FrameHeader(bytes, offset = 0) {
  if (offset < 0 || bytes.length - offset < 4) return null;
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  const b3 = bytes[offset + 3];
  if (bytes[offset] !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const versionBits = (b1 >> 3) & 3;
  if (versionBits === 1 || ((b1 >> 1) & 3) !== 1) return null;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (bitrateIndex === 15 || rateIndex === 3) return null;
  /** @type {1 | 2 | 2.5} */
  const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
  const rates = version === 1 ? RATES_MPEG1 : version === 2 ? RATES_MPEG2 : RATES_MPEG25;
  const channelMode = MODES[b3 >> 6];
  const sampleRate = rates[rateIndex];
  const bitrateKbps = (version === 1 ? BITRATES_MPEG1 : BITRATES_MPEG2)[bitrateIndex];
  const samplesPerFrame = version === 1 ? 1152 : 576;
  const padding = (b2 >> 1) & 1;
  return {
    version,
    sampleRate,
    bitrateKbps,
    channels: channelMode === 'mono' ? 1 : 2,
    channelMode,
    samplesPerFrame,
    // Layer III: muestras/8 × bitrate / frecuencia bytes, más el byte de relleno.
    frameBytes: bitrateKbps === 0 ? 0 : Math.floor((samplesPerFrame / 8) * bitrateKbps * 1000 / sampleRate) + padding,
  };
}
