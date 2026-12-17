// @ts-check
/** @import { EncodingRoute } from '../encoding-route.js' */
/** @import { PcmSink } from './decoding-types.js' */

/**
 * Destino del PCM de una pista encadenada (Ogg): para su decodificador es un destino nuevo
 * (empieza sin `begin`), pero todo va al mismo camino de codificación, que adapta su entrada
 * a la frecuencia y los canales que traiga la pista (ver EncodingRoute.changeSource).
 * @implements {PcmSink}
 */
export class LinkSink {
  /** @param {EncodingRoute} route */
  constructor(route) {
    /** @private @readonly */
    this.route = route;
    this.started = false;
  }

  /**
   * @param {number} sampleRate
   * @param {number} channels
   */
  begin(sampleRate, channels) {
    if (this.route.started) this.route.changeSource(sampleRate, channels);
    else this.route.begin(sampleRate, channels);
    this.started = true;
  }

  /**
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} frames
   */
  push(planes, frames) {
    this.route.push(planes, frames);
  }

  /**
   * @param {number} frames
   * @returns {Float32Array[]}
   */
  writable(frames) {
    return this.route.writable(frames);
  }

  /** @param {number} frames */
  commit(frames) {
    this.route.commit(frames);
  }
}
