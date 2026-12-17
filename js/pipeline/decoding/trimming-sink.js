// @ts-check
/** @import { FrameTrim, SampleBatch } from '../../media/audio-track.js' */
/** @import { PcmSink } from './decoding-types.js' */

/** Sin recorte: todo lo decodificado vale. */
export const NO_TRIM = Object.freeze({ skipFrames: 0, totalFrames: null });

/**
 * Destino que recorta el PCM decodificado antes de pasarlo a otro: descarta los primeros
 * `skipFrames` frames y todo lo que pase de `totalFrames` (si se conoce). Es lo que hace
 * exacta la duración (reproducción sin huecos): quita el retardo que el codificador de
 * origen puso al principio y el relleno del último paquete o bloque.
 *
 * Funciona igual con cualquier decodificador. Las escrituras directas (`writable` +
 * `commit`) que caen enteras dentro del tramo válido siguen yendo directas al destino; solo
 * las que tocan un borde pasan por unos planos propios, y de ellos se copia lo que vale.
 * @implements {PcmSink}
 */
export class TrimmingSink {
  /**
   * @param {PcmSink} target
   * @param {FrameTrim} trim
   */
  constructor(target, trim) {
    /** @private @readonly */
    this.target = target;
    /** @private @readonly Primer frame que se conserva. */
    this.start = Math.max(0, trim.skipFrames);
    /** @private Frame tras el último que se conserva. */
    this.end = trim.totalFrames === null ? Number.POSITIVE_INFINITY : this.start + Math.max(0, trim.totalFrames);
    /** @private Frames recibidos hasta ahora (antes del recorte). */
    this.position = 0;
    /** @private Si la última escritura pedida va directa al destino. */
    this.direct = false;
    /** @private @type {Float32Array[]} */
    this.scratch = [];
    /** @private */
    this.channels = 0;
  }

  get started() {
    return this.target.started;
  }

  /**
   * Fija el total de frames válidos cuando el contenedor lo dice al final (la posición de
   * gránulo de la última página de un Ogg). Vale mientras el decodificador no haya entregado
   * aún las muestras que sobran: se llama al recibir el último lote, antes de decodificarlo.
   * @param {number} totalFrames  Tras el descarte del principio.
   */
  limitTotal(totalFrames) {
    this.end = this.start + Math.max(0, totalFrames);
  }

  /**
   * @param {number} sampleRate
   * @param {number} channels
   */
  begin(sampleRate, channels) {
    this.channels = channels;
    this.target.begin(sampleRate, channels);
  }

  /**
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} frames
   */
  push(planes, frames) {
    const from = Math.min(frames, Math.max(0, this.start - this.position));
    const to = Math.min(frames, Math.max(0, this.end - this.position));
    this.position += frames;
    if (to <= from) return;
    this.target.push(from === 0 ? planes : planes.map((plane) => plane.subarray(from)), to - from);
  }

  /**
   * @param {number} frames
   * @returns {Float32Array[]}
   */
  writable(frames) {
    this.direct = this.position >= this.start && this.position + frames <= this.end;
    if (this.direct) return this.target.writable(frames);
    if (this.scratch.length === 0 || this.scratch[0].length < frames) {
      this.scratch = Array.from({ length: this.channels }, () => new Float32Array(frames));
    }
    return this.scratch.map((plane) => plane.subarray(0, frames));
  }

  /** @param {number} frames */
  commit(frames) {
    if (this.direct) {
      this.position += frames;
      this.target.commit(frames);
      return;
    }
    this.push(this.scratch, frames);
  }
}

/**
 * Pasa los lotes tal cual y, si uno dice cuántas muestras tiene el flujo (el último de una
 * pista de Ogg), fija ese total en el recorte antes de entregarlo al decodificador.
 * @param {AsyncIterable<SampleBatch>} batches
 * @param {TrimmingSink} trimming
 * @returns {AsyncGenerator<SampleBatch, void, void>}
 */
export async function* limitAtStreamEnd(batches, trimming) {
  for await (const batch of batches) {
    if (batch.streamFrames !== undefined) trimming.limitTotal(batch.streamFrames);
    yield batch;
  }
}
