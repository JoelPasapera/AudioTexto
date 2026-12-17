// @ts-check
import { GRANULE_SIZE, SAMPLES_PER_SUBBAND, SHORT_WINDOW_LINES, SUBBANDS } from './constants.js';

/** Frecuencias que da cada subbanda en una ventana corta (12 muestras → 6 coeficientes). */
const SHORT_LINES_PER_SUBBAND = SHORT_WINDOW_LINES / SUBBANDS;

/**
 * Frecuencia de corte (Hz) según el bitrate total en estéreo; valores de referencia de LAME.
 * Por encima del corte, codificar contenido costaría bits que faltan en las bandas audibles.
 */
export const CUTOFF_BY_BITRATE = Object.freeze([
  [32, 5500], [40, 7000], [48, 7500], [56, 10000], [64, 11000], [80, 13500], [96, 15100], [112, 15600],
  [128, 17000], [160, 17500], [192, 18600], [224, 19400], [256, 19700], [320, 20500],
]);

/**
 * @param {number} bitrateKbps
 * @param {number} channels
 * @param {number} sampleRate
 * @returns {number} Frecuencia de corte en Hz.
 */
export function lowpassCutoff(bitrateKbps, channels, sampleRate) {
  // En mono todo el caudal va a un solo canal: equivale a un bitrate estéreo mayor.
  const effective = Math.min(320, channels === 1 ? bitrateKbps * 1.5 : bitrateKbps);
  let cutoff = CUTOFF_BY_BITRATE[0][1];
  for (let i = 1; i < CUTOFF_BY_BITRATE.length; i++) {
    const [k0, h0] = CUTOFF_BY_BITRATE[i - 1];
    const [k1, h1] = CUTOFF_BY_BITRATE[i];
    if (effective <= k1) {
      cutoff = effective <= k0 ? h0 : h0 + ((h1 - h0) * (effective - k0)) / (k1 - k0);
      break;
    }
    cutoff = h1;
  }
  return Math.min(cutoff, 0.95 * (sampleRate / 2));
}

/**
 * Ganancia con transición en coseno alzado entre el 95 % y el 103 % del corte.
 * @param {number} frequency
 * @param {number} cutoff
 * @returns {number}
 */
function gainAt(frequency, cutoff) {
  const start = cutoff * 0.95;
  const end = cutoff * 1.03;
  if (frequency <= start) return 1;
  if (frequency >= end) return 0;
  return 0.5 * (1 + Math.cos((Math.PI * (frequency - start)) / (end - start)));
}

/**
 * @param {Float64Array} gains
 * @returns {number}
 */
function lastNonZero(gains) {
  for (let i = gains.length - 1; i >= 0; i--) if (gains[i] !== 0) return i;
  return -1;
}

/**
 * Filtro paso bajo aplicado directamente sobre las líneas MDCT de cada gránulo, con
 * ganancias precalculadas para bloques largos y para el orden de flujo de los cortos.
 */
export class Lowpass {
  /**
   * @param {number} cutoff
   * @param {number} sampleRate
   * @param {Uint16Array} shortBands
   */
  constructor(cutoff, sampleRate, shortBands) {
    const nyquist = sampleRate / 2;
    /** @private */
    this.longGain = new Float64Array(GRANULE_SIZE);
    /** @private Primera línea larga con ganancia < 1. */
    this.longStart = GRANULE_SIZE;
    for (let i = 0; i < GRANULE_SIZE; i++) {
      this.longGain[i] = gainAt(((i + 0.5) * nyquist) / GRANULE_SIZE, cutoff);
      if (this.longGain[i] < 1 && this.longStart === GRANULE_SIZE) this.longStart = i;
    }
    /** @private Ganancias en orden de flujo de bloque corto (banda, ventana, línea). */
    this.shortGain = new Float64Array(GRANULE_SIZE);
    for (let b = 0; b + 1 < shortBands.length; b++) {
      const lo = shortBands[b];
      const width = shortBands[b + 1] - lo;
      for (let k = 0; k < 3; k++) {
        for (let j = 0; j < width; j++) {
          this.shortGain[3 * lo + k * width + j] = gainAt(((lo + j + 0.5) * nyquist) / SHORT_WINDOW_LINES, cutoff);
        }
      }
    }
    /** @readonly */
    this.active = this.longStart < GRANULE_SIZE;
    /** @readonly Una más que la última línea larga con ganancia: de ahí en adelante todo es cero. */
    this.longStop = lastNonZero(this.longGain) + 1;
    /** @readonly Lo mismo en el orden de flujo de los bloques cortos. */
    this.shortStop = lastNonZero(this.shortGain) + 1;

    /**
     * @readonly Subbandas cuya MDCT larga influye en alguna línea que deja pasar el filtro:
     * hasta la que contiene la última línea con ganancia, más su vecina superior, que entra
     * en las mariposas de reducción de aliasing de esa frontera.
     */
    this.longSubbands = this.longStop === 0 ? 0 : Math.min(SUBBANDS, Math.floor((this.longStop - 1) / SAMPLES_PER_SUBBAND) + 2);

    let shortFrequencyStop = 0;
    for (let f = 0; f < SHORT_WINDOW_LINES; f++) {
      if (gainAt(((f + 0.5) * nyquist) / SHORT_WINDOW_LINES, cutoff) !== 0) {
        shortFrequencyStop = f + 1;
      }
    }
    /** @readonly Lo mismo en bloques cortos, que no llevan mariposas. */
    this.shortSubbands = Math.ceil(shortFrequencyStop / SHORT_LINES_PER_SUBBAND);
  }

  /**
   * Una más que la última línea que puede ser distinta de cero tras el filtro.
   * @param {boolean} isShort
   * @returns {number}
   */
  stop(isShort) {
    return isShort ? this.shortStop : this.longStop;
  }

  /**
   * Cuántas subbandas hay que pasar por la MDCT: las demás dan solo líneas que el filtro anula.
   * @param {boolean} isShort
   * @returns {number}
   */
  subbands(isShort) {
    return isShort ? this.shortSubbands : this.longSubbands;
  }

  /**
   * @param {Float64Array} xr
   * @param {number} offset
   * @param {boolean} isShort
   */
  apply(xr, offset, isShort) {
    if (!this.active) return;
    if (isShort) {
      const g = this.shortGain;
      for (let i = 0; i < GRANULE_SIZE; i++) xr[offset + i] *= g[i];
    } else {
      const g = this.longGain;
      for (let i = this.longStart; i < GRANULE_SIZE; i++) xr[offset + i] *= g[i];
    }
  }
}
