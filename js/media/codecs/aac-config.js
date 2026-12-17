// @ts-check
/**
 * Lectura del AudioSpecificConfig de MPEG-4 (ISO/IEC 14496-3) y su cadena de códec.
 */

const AAC_SAMPLE_RATES = Object.freeze([96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]);

/** Canales según channelConfiguration (0 = definido en otro lugar). */
const CHANNELS_BY_CONFIGURATION = Object.freeze([0, 1, 2, 3, 4, 5, 6, 8]);

const OBJECT_TYPE_NAMES = Object.freeze(
  /** @type {Readonly<Record<number, string>>} */ ({ 1: 'AAC Main', 2: 'AAC-LC', 3: 'AAC SSR', 4: 'AAC LTP', 5: 'HE-AAC', 29: 'HE-AAC v2', 42: 'xHE-AAC' }),
);

/**
 * @typedef {object} AacConfig
 * @property {number} objectType
 * @property {number} sampleRate
 * @property {number} channels  0 si la configuración no lo indica.
 * @property {string} codec  Cadena de WebCodecs (mp4a.40.x).
 * @property {string} name
 */

/**
 * @param {Uint8Array} asc
 * @returns {AacConfig | null}
 */
export function parseAudioSpecificConfig(asc) {
  if (asc.length < 2) return null;
  let bitPos = 0;
  /** @param {number} n */
  const read = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = asc[bitPos >> 3] ?? 0;
      v = (v << 1) | ((byte >> (7 - (bitPos & 7))) & 1);
      bitPos++;
    }
    return v;
  };
  let objectType = read(5);
  if (objectType === 31) objectType = 32 + read(6);
  const frequencyIndex = read(4);
  const sampleRate = frequencyIndex === 15 ? read(24) : AAC_SAMPLE_RATES[frequencyIndex] ?? 0;
  const channelConfiguration = read(4);
  if (sampleRate === 0) return null;
  return {
    objectType,
    sampleRate,
    channels: CHANNELS_BY_CONFIGURATION[channelConfiguration] ?? 0,
    codec: `mp4a.40.${objectType}`,
    name: OBJECT_TYPE_NAMES[objectType] ?? `AAC (tipo ${objectType})`,
  };
}
