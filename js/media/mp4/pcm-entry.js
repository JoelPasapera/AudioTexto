// @ts-check
import { BinaryCursor } from '../binary-cursor.js';
import { isSupportedPcm } from '../pcm/pcm-format.js';
import { findBox } from './boxes.js';
/** @import { PcmEncoding, PcmFormat } from '../pcm/pcm-format.js' */
/** @import { Box } from './boxes.js' */

/**
 * PCM dentro de MP4 y MOV: traduce la entrada de muestra a un PcmFormat.
 *
 * QuickTime tiene un código por variante (`sowt`, `twos`, `in24`, `fl32`…, con `enda` para
 * el orden de bytes) y `lpcm` con banderas en la descripción v2; ISO BMFF usa `ipcm` y
 * `fpcm` con la caja `pcmC` (ISO/IEC 23003-5).
 *
 * @typedef {object} SoundFields  Campos de la descripción de sonido (stsd).
 * @property {string} type  Código de la entrada.
 * @property {number} version  0, 1 o 2 (las de QuickTime).
 * @property {number} channels  Canales (de la parte v2 si la hay).
 * @property {number} sampleBits  Campo `samplesize` de la parte v0.
 * @property {number} sampleRate  Frecuencia (de la parte v2 si la hay; 0 si no cabía en 16.16).
 * @property {V1Fields | null} v1
 * @property {V2Fields | null} v2
 * @property {Box[]} children
 *
 * @typedef {object} V1Fields
 * @property {number} samplesPerPacket
 * @property {number} bytesPerPacket  En PCM, bytes de la muestra de un canal.
 * @property {number} bytesPerFrame
 *
 * @typedef {object} V2Fields
 * @property {number} bitsPerChannel
 * @property {number} flags  Banderas de formato de Core Audio.
 * @property {number} bytesPerPacket
 * @property {number} framesPerPacket
 *
 * @typedef {object} TableHints  Lo que la tabla de muestras dice del tamaño de un frame.
 * @property {number} constantSampleSize  Tamaño constante de stsz (0 si varía).
 * @property {boolean} oneFramePerSample  Si cada muestra dura un tick a la frecuencia de audio.
 * @property {number} totalDuration  Suma de las duraciones de stts (en la escala de la pista).
 */

/** Códigos de entrada de muestra que son PCM. */
export const PCM_SAMPLE_ENTRIES = new Set(['twos', 'sowt', 'raw ', 'NONE', 'lpcm', 'in24', 'in32', 'fl32', 'fl64', 'ulaw', 'alaw', 'ipcm', 'fpcm']);

/** Banderas de `lpcm` (AudioStreamBasicDescription de Core Audio). */
const LPCM_FLOAT = 1;
const LPCM_BIG_ENDIAN = 2;
const LPCM_SIGNED = 4;
const LPCM_NON_INTERLEAVED = 32;

/**
 * Codificación de las variantes clásicas de QuickTime y tamaño fijo de muestra, si lo tienen.
 * @type {ReadonlyMap<string, { encoding: PcmEncoding, bytes?: number }>}
 */
const QUICKTIME_PCM = new Map([
  ['twos', { encoding: 'int' }],
  ['sowt', { encoding: 'int' }],
  ['NONE', { encoding: 'int' }],
  ['raw ', { encoding: 'uint', bytes: 1 }],
  ['in24', { encoding: 'int', bytes: 3 }],
  ['in32', { encoding: 'int', bytes: 4 }],
  ['fl32', { encoding: 'float', bytes: 4 }],
  ['fl64', { encoding: 'float', bytes: 8 }],
  ['ulaw', { encoding: 'ulaw', bytes: 1 }],
  ['alaw', { encoding: 'alaw', bytes: 1 }],
]);

/**
 * @param {Uint8Array} bytes  La caja moov completa.
 * @param {SoundFields} sound
 * @param {number} timescale  Escala de la pista: en audio es la frecuencia, y sirve cuando
 *   la entrada no la trae (las de más de 65 535 Hz en ISO).
 * @param {TableHints} hints
 * @returns {PcmFormat | null}  null si no es coherente o no se admite.
 */
export function pcmFromSoundEntry(bytes, sound, timescale, hints) {
  const sampleRate = sound.sampleRate > 0 ? sound.sampleRate : timescale;
  /** @type {PcmFormat | null} */
  let format = null;
  if (sound.type === 'ipcm' || sound.type === 'fpcm') format = isoPcm(bytes, sound, sampleRate, hints);
  else if (sound.type === 'lpcm') format = lpcm(sound, sampleRate);
  else format = quickTimePcm(bytes, sound, sampleRate);
  return format !== null && isSupportedPcm(format) ? format : null;
}

/**
 * `ipcm` / `fpcm` con su caja `pcmC`: banderas (bit 0 = little-endian) y bits por muestra.
 * @param {Uint8Array} bytes
 * @param {SoundFields} sound
 * @param {number} sampleRate
 * @param {TableHints} hints
 * @returns {PcmFormat | null}
 */
function isoPcm(bytes, sound, sampleRate, hints) {
  const pcmC = sound.children.find((box) => box.type === 'pcmC');
  if (pcmC === undefined || pcmC.end - pcmC.contentStart < 6) return null;
  const c = new BinaryCursor(bytes, pcmC.contentStart + 4);
  const littleEndian = (c.u8() & 1) === 1;
  let bytesPerSample = c.u8() / 8;
  const channels = sound.channels;
  // FFmpeg 6 escribe el PCM de 24 bits empaquetado en 3 bytes pero declara 32 en `pcmC`; si
  // la tabla de muestras dice que cada muestra es un frame, su tamaño manda.
  if (sound.type === 'ipcm' && hints.oneFramePerSample && channels > 0 && hints.constantSampleSize % channels === 0) {
    const fromTable = hints.constantSampleSize / channels;
    if (fromTable >= 1 && fromTable <= 4) bytesPerSample = fromTable;
  }
  return {
    encoding: sound.type === 'fpcm' ? 'float' : 'int',
    bytesPerSample,
    littleEndian,
    channels,
    sampleRate,
    blockAlign: channels * bytesPerSample,
  };
}

/**
 * `lpcm` de QuickTime, descrito por completo en la parte v2.
 * @param {SoundFields} sound
 * @param {number} sampleRate
 * @returns {PcmFormat | null}
 */
function lpcm(sound, sampleRate) {
  const v2 = sound.v2;
  if (v2 === null || (v2.flags & LPCM_NON_INTERLEAVED) !== 0 || v2.framesPerPacket !== 1) return null;
  const channels = sound.channels;
  const isFloat = (v2.flags & LPCM_FLOAT) !== 0;
  /** @type {PcmEncoding} */
  const encoding = isFloat ? 'float' : (v2.flags & LPCM_SIGNED) !== 0 ? 'int' : 'uint';
  const bytesPerSample = channels > 0 && v2.bytesPerPacket % channels === 0 ? v2.bytesPerPacket / channels : Math.ceil(v2.bitsPerChannel / 8);
  return {
    encoding,
    bytesPerSample,
    littleEndian: (v2.flags & LPCM_BIG_ENDIAN) === 0,
    channels,
    sampleRate,
    blockAlign: Math.max(v2.bytesPerPacket, channels * bytesPerSample),
  };
}

/**
 * Variantes clásicas de QuickTime (v0 y v1).
 * @param {Uint8Array} bytes
 * @param {SoundFields} sound
 * @param {number} sampleRate
 * @returns {PcmFormat | null}
 */
function quickTimePcm(bytes, sound, sampleRate) {
  const kind = QUICKTIME_PCM.get(sound.type);
  if (kind === undefined) return null;
  const channels = sound.channels;
  // En v1, `bytesPerPacket` es lo que ocupa la muestra de un canal y `bytesPerFrame`, el frame.
  const v1 = sound.v1 !== null && sound.v1.samplesPerPacket === 1 ? sound.v1 : null;
  const bytesPerSample = kind.bytes ?? (v1 !== null && v1.bytesPerPacket > 0 ? v1.bytesPerPacket : Math.ceil(sound.sampleBits / 8));
  let littleEndian = sound.type === 'sowt';
  if (sound.type === 'in24' || sound.type === 'in32' || sound.type === 'fl32' || sound.type === 'fl64') {
    littleEndian = readEnda(bytes, sound.children);
  }
  return {
    encoding: kind.encoding,
    bytesPerSample,
    littleEndian,
    channels,
    sampleRate,
    blockAlign: Math.max(v1?.bytesPerFrame ?? 0, channels * bytesPerSample),
  };
}

/**
 * Caja `enda` (directa o dentro de `wave`): 1 = little-endian. Sin ella, big-endian.
 * @param {Uint8Array} bytes
 * @param {Box[]} children
 * @returns {boolean}
 */
function readEnda(bytes, children) {
  for (const box of children) {
    const enda = box.type === 'enda' ? box : box.type === 'wave' ? findBox(bytes, box.contentStart, box.end, 'enda') : null;
    if (enda !== null && enda.end - enda.contentStart >= 2) {
      return new BinaryCursor(bytes, enda.contentStart).u16() === 1;
    }
  }
  return false;
}
