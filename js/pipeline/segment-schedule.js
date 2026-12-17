// @ts-check
import { SAMPLES_PER_FRAME } from '../codec/mp3/constants.js';

/**
 * Tamaño de cada segmento (en frames MP3) a lo largo del flujo.
 *
 * Los segmentos se codifican en paralelo y por separado, así que su tamaño decide cuánto
 * esperan los codificadores en los dos extremos de la conversión:
 *  - arranque: el primero es pequeño y cada uno dobla al anterior, para que los workers
 *    reciban trabajo en cuanto se decodifica el primer segundo de audio;
 *  - crucero: el tamaño máximo, porque cada corte reinicia la reserva de bits y repite el
 *    análisis de los frames de contexto;
 *  - cierre: si se conoce la duración, cada segmento abarca una fracción de lo que queda
 *    (planificación guiada, como en los bucles paralelos), así que los últimos se achican
 *    en progresión geométrica y todos los workers terminan casi a la vez, sin una cola
 *    final con uno solo trabajando.
 *
 * Es una función pura de la posición: el reparto no depende de la velocidad del equipo y
 * el mismo archivo da siempre los mismos segmentos (y el mismo MP3).
 */

/** Primer segmento: algo más de un segundo de audio. */
export const MIN_SEGMENT_FRAMES = 48;
/** Crucero: unos 6 s de audio a 44.1 kHz. */
export const MAX_SEGMENT_FRAMES = 256;
/**
 * En el cierre, cada segmento abarca 1/(workers · CLOSING_SHARE) de lo que queda: con
 * menos de 1, los últimos crecen demasiado; con más, salen demasiados segmentos pequeños.
 */
const CLOSING_SHARE = 1.5;

export class SegmentSchedule {
  /**
   * @param {object} options
   * @param {number | null} options.totalFrames  Frames que tendrá el flujo, si se conocen (aproximado).
   * @param {number} options.encoders  Workers que se reparten los segmentos.
   * @param {number} [options.minFrames]
   * @param {number} [options.maxFrames]
   */
  constructor({ totalFrames, encoders, minFrames = MIN_SEGMENT_FRAMES, maxFrames = MAX_SEGMENT_FRAMES }) {
    if (minFrames < 1 || maxFrames < minFrames) throw new RangeError('Tamaños de segmento no válidos.');
    /** @readonly */
    this.minFrames = minFrames;
    /** @readonly */
    this.maxFrames = maxFrames;
    /** @private @readonly */
    this.totalFrames = totalFrames;
    /** @private @readonly */
    this.closingDivisor = Math.max(1, encoders) * CLOSING_SHARE;
  }

  /**
   * Frames del segmento `index`, que empieza en el frame `startFrame`.
   * @param {number} index
   * @param {number} startFrame
   * @returns {number}
   */
  framesAt(index, startFrame) {
    // Arranque: min · 2^index, sin pasar del máximo (y sin desbordar con índices grandes).
    const ramp = index >= 30 ? this.maxFrames : Math.min(this.maxFrames, this.minFrames * 2 ** index);
    if (this.totalFrames === null) return ramp;
    const remaining = this.totalFrames - startFrame;
    // Si la duración anunciada se queda corta, lo que falta es desconocido: tamaño de crucero.
    if (remaining <= 0) return ramp;
    const closing = Math.ceil(remaining / this.closingDivisor);
    return Math.max(this.minFrames, Math.min(ramp, closing));
  }
}

/**
 * Calendario para un flujo de la duración anunciada por el contenedor (si la hay).
 * @param {number | null} durationSeconds
 * @param {number} sampleRate  Frecuencia de salida.
 * @param {number} encoders
 * @returns {SegmentSchedule}
 */
export function scheduleFor(durationSeconds, sampleRate, encoders) {
  const totalFrames = durationSeconds === null || !(durationSeconds > 0) ? null : Math.ceil((durationSeconds * sampleRate) / SAMPLES_PER_FRAME);
  return new SegmentSchedule({ totalFrames, encoders });
}
