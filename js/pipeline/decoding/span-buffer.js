// @ts-check
import { copyAudioData } from './audio-data-copy.js';
/** @import { AudioDataLike } from './decoding-types.js' */

/** Margen sobre el tamaño previsto de un tramo en la primera reserva. */
const RESERVE_SLACK = 1.05;
const RESERVE_EXTRA_FRAMES = 8192;

/**
 * PCM planar de un tramo decodificado, contiguo por canal.
 *
 * Se reutiliza de un tramo al siguiente (`reset` conserva la memoria): con la reserva
 * inicial ajustada a la duración del tramo casi nunca hace falta crecer.
 */
export class SpanBuffer {
  /** @param {number} spanMicros  Duración prevista de un tramo. */
  constructor(spanMicros) {
    /** @private @readonly */
    this.spanMicros = spanMicros;
    /** @type {Float32Array[]} */
    this.planes = [];
    /** Muestras guardadas por canal. */
    this.frames = 0;
    this.sampleRate = 0;
    this.channels = 0;
    /** Muestras de la última salida añadida (la última trama del tramo al terminar). */
    this.lastOutputFrames = 0;
  }

  /** Vacía el búfer para otro tramo, sin soltar la memoria. */
  reset() {
    this.frames = 0;
    this.sampleRate = 0;
    this.channels = 0;
    this.lastOutputFrames = 0;
  }

  /**
   * Copia al final una salida del decodificador.
   * @param {AudioDataLike} data
   */
  append(data) {
    const frames = data.numberOfFrames;
    if (this.channels === 0) {
      this.sampleRate = data.sampleRate;
      this.channels = data.numberOfChannels;
    } else if (data.numberOfChannels !== this.channels || data.sampleRate !== this.sampleRate) {
      throw new Error('El formato del audio cambió a mitad del archivo.');
    }
    this.reserve(this.frames + frames);
    copyAudioData(data, this.planes, this.frames);
    this.frames += frames;
    this.lastOutputFrames = frames;
  }

  /**
   * Vistas (sin copiar) de las muestras [start, end) de cada canal.
   * @param {number} start
   * @param {number} end
   * @returns {Float32Array[]}
   */
  view(start, end) {
    const views = [];
    for (let c = 0; c < this.channels; c++) {
      views.push(this.planes[c].subarray(start, end));
    }
    return views;
  }

  /**
   * @private
   * @param {number} needed
   */
  reserve(needed) {
    const capacity = this.planes.length > 0 ? this.planes[0].length : 0;
    if (this.planes.length >= this.channels && capacity >= needed) return;
    const expected = Math.ceil((this.spanMicros / 1e6) * this.sampleRate * RESERVE_SLACK) + RESERVE_EXTRA_FRAMES;
    let next = Math.max(capacity, expected);
    while (next < needed) next *= 2;
    const old = this.planes;
    this.planes = Array.from({ length: this.channels }, (_, c) => {
      const grown = new Float32Array(next);
      if (c < old.length && this.frames > 0) grown.set(old[c].subarray(0, this.frames));
      return grown;
    });
  }
}
