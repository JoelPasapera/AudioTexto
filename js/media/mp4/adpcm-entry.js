// @ts-check
import { imaQtFormat, imaWavFormat, isSupportedAdpcm, msAdpcmFormat } from '../adpcm/adpcm-format.js';
import { parseWaveFormat } from '../pcm/wave-format.js';
import { findBox } from './boxes.js';
/** @import { AdpcmFormat } from '../adpcm/adpcm-format.js' */
/** @import { SoundFields } from './pcm-entry.js' */

/** IMA de Apple. */
const IMA4 = 'ima4';
/** Códecs de WAV dentro de QuickTime: «ms» y la etiqueta de WAVE en los dos últimos bytes. */
const MS_ADPCM = 'ms\u0000\u0002';
const MS_IMA_ADPCM = 'ms\u0000\u0011';

/** Códigos de entrada de muestra que son ADPCM. */
export const ADPCM_SAMPLE_ENTRIES = new Set([IMA4, MS_ADPCM, MS_IMA_ADPCM]);

/**
 * ADPCM dentro de MOV: traduce la entrada de muestra a un AdpcmFormat.
 *
 * «ima4» tiene la disposición fija de Apple. Las entradas `ms\0\x02` y `ms\0\x11` llevan
 * dentro de `wave` la WAVEFORMATEX del WAV original (con los coeficientes del ADPCM de
 * Microsoft); si faltara, se reconstruye con los campos v1 de la descripción de sonido.
 * @param {Uint8Array} bytes  La caja moov completa.
 * @param {SoundFields} sound
 * @param {number} timescale  Escala de la pista (en audio, la frecuencia).
 * @returns {AdpcmFormat | null}  null si no es coherente o no se admite.
 */
export function adpcmFromSoundEntry(bytes, sound, timescale) {
  const sampleRate = sound.sampleRate > 0 ? sound.sampleRate : timescale;
  /** @type {AdpcmFormat | null} */
  let format = null;
  if (sound.type === IMA4) {
    format = imaQtFormat(sound.channels, sampleRate);
  } else {
    format = embeddedWaveFormat(bytes, sound);
    if (format === null && sound.v1 !== null) {
      const blockAlign = sound.v1.bytesPerFrame;
      format = sound.type === MS_ADPCM ? msAdpcmFormat(sound.channels, sampleRate, blockAlign, null) : imaWavFormat(sound.channels, sampleRate, blockAlign, 4);
    }
  }
  return format !== null && isSupportedAdpcm(format) ? format : null;
}

/**
 * La WAVEFORMATEX guardada en una caja con el mismo código que la entrada, dentro de `wave`
 * (o directamente en la entrada).
 * @param {Uint8Array} bytes
 * @param {SoundFields} sound
 * @returns {AdpcmFormat | null}
 */
function embeddedWaveFormat(bytes, sound) {
  for (const box of sound.children) {
    const holder = box.type === sound.type ? box : box.type === 'wave' ? findBox(bytes, box.contentStart, box.end, sound.type) : null;
    if (holder !== null) return parseWaveFormat(bytes.subarray(holder.contentStart, holder.end), true).adpcm;
  }
  return null;
}
