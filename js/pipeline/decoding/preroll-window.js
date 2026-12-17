// @ts-check
/** @import { PrerollPolicy } from './decode-plan.js' */

/** Margen sobre la duración del calentamiento al decidir qué paquetes guardar. */
const KEEP_MARGIN_MICROS = 100_000;

/**
 * Ventana con los últimos paquetes leídos: de ella sale el calentamiento de cada tramo
 * (los paquetes inmediatamente anteriores a su inicio). Un mismo EncodedAudioChunk puede
 * pasar por dos decodificadores: decodificarlo no lo consume.
 */
export class PrerollWindow {
  /** @param {PrerollPolicy} policy */
  constructor(policy) {
    /** @private @readonly */
    this.policy = policy;
    /** @private @type {EncodedAudioChunk[]} */
    this.chunks = [];
    /** @private @type {number[]} */
    this.timestamps = [];
  }

  /**
   * @param {EncodedAudioChunk} chunk
   * @param {number} timestamp  Microsegundos.
   */
  push(chunk, timestamp) {
    this.chunks.push(chunk);
    this.timestamps.push(timestamp);
    // Se suelta el más antiguo solo si sin él sigue habiendo calentamiento de sobra.
    const keepMicros = this.policy.micros + KEEP_MARGIN_MICROS;
    while (this.chunks.length > this.policy.packets + 1 && timestamp - this.timestamps[1] >= keepMicros) {
      this.chunks.shift();
      this.timestamps.shift();
    }
  }

  /**
   * Paquetes de calentamiento para un tramo que empieza en `startTimestamp`: los más
   * recientes, al menos `packets` y que abarquen al menos `micros`.
   * @param {number} startTimestamp
   * @returns {EncodedAudioChunk[]}
   */
  take(startTimestamp) {
    let first = this.chunks.length;
    while (first > 0) {
      first--;
      const count = this.chunks.length - first;
      if (count >= this.policy.packets && startTimestamp - this.timestamps[first] >= this.policy.micros) break;
    }
    return this.chunks.slice(first);
  }
}
