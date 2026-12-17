// @ts-check
import { ResamplingKernel } from './resampling-kernel.js';

/** Salidas que se calculan de una vez (y tamaño de los planos de salida). */
const OUTPUT_BLOCK = 4096;

/**
 * Remuestreo de un flujo que llega por trozos, con el mismo filtro que el remuestreo por
 * segmentos (ResamplingKernel): sinc enventanada, polifásica, por posición absoluta.
 *
 * Guarda la entrada que aún necesitan las próximas salidas y, en cada `push`, calcula todas
 * las salidas cuyo filtro ya está cubierto. `finish` completa las últimas con silencio
 * detrás del final, como haría un recorrido de todo el flujo de una vez. El resultado es
 * idéntico bit a bit al de calcular el flujo entero con ResamplingKernel.
 *
 * Solo se usa cuando una pista encadenada (Ogg) cambia de frecuencia a mitad del archivo:
 * su audio se lleva a la frecuencia de la primera antes de entrar en los segmentos.
 */
export class StreamResampler {
  /**
   * @param {number} inputRate
   * @param {number} outputRate
   * @param {number} channels
   */
  constructor(inputRate, outputRate, channels) {
    /** @private @readonly */
    this.kernel = new ResamplingKernel(inputRate, outputRate);
    /** @private @readonly */
    this.channels = channels;
    /** @private Posición absoluta de la entrada en `buffer[c][0]` (al principio, negativa: ceros). */
    this.base = Math.min(0, this.kernel.inputStart(0));
    /** @private Entradas guardadas en `buffer` (desde `base`). */
    this.stored = -this.base;
    /** @private @type {Float32Array[]} */
    this.buffer = Array.from({ length: channels }, () => new Float32Array(Math.max(1024, 2 * this.stored)));
    /** @private Entradas recibidas en total. */
    this.received = 0;
    /** @private Salidas entregadas. */
    this.produced = 0;
    /** @private @readonly @type {Float32Array[]} */
    this.output = Array.from({ length: channels }, () => new Float32Array(OUTPUT_BLOCK));
  }

  /**
   * Añade entrada y entrega las salidas que ya se pueden calcular.
   * @param {ReadonlyArray<Float32Array>} planes  Un plano por canal.
   * @param {number} frames
   * @param {(planes: ReadonlyArray<Float32Array>, frames: number) => void} emit
   */
  push(planes, frames, emit) {
    this.append(planes, frames);
    this.received += frames;
    this.produce(this.readyOutputs(), Number.POSITIVE_INFINITY, emit);
    this.discardUsed();
  }

  /**
   * Entrega las salidas que faltan, con silencio tras el final de la entrada.
   * @param {(planes: ReadonlyArray<Float32Array>, frames: number) => void} emit
   */
  finish(emit) {
    const total = this.kernel.outputLength(this.received);
    const needed = this.kernel.inputEnd(Math.max(total, 1)) - this.base;
    this.ensureCapacity(needed);
    for (const plane of this.buffer) plane.fill(0, this.stored, needed);
    this.stored = Math.max(this.stored, needed);
    this.produce(total, total, emit);
  }

  /**
   * Salidas cuyo filtro cubre ya la entrada recibida.
   * @private
   * @returns {number}  Una más que la última que se puede calcular.
   */
  readyOutputs() {
    const kernel = this.kernel;
    // Estimación por la razón de frecuencias y ajuste exacto con inputEnd.
    let n = Math.max(this.produced, Math.floor((this.received * kernel.stepDen) / kernel.stepNum));
    while (n > this.produced && kernel.inputEnd(n) > this.received) n--;
    while (kernel.inputEnd(n + 1) <= this.received) n++;
    return n;
  }

  /**
   * Calcula y entrega las salidas [produced, until).
   * @private
   * @param {number} until
   * @param {number} outputLength
   * @param {(planes: ReadonlyArray<Float32Array>, frames: number) => void} emit
   */
  produce(until, outputLength, emit) {
    while (this.produced < until) {
      const count = Math.min(OUTPUT_BLOCK, until - this.produced);
      const first = this.kernel.inputStart(this.produced) - this.base;
      const window = this.buffer.map((plane) => plane.subarray(first));
      this.kernel.render(window, this.base + first, this.produced, count, outputLength, this.output, 0);
      emit(this.output, count);
      this.produced += count;
    }
  }

  /**
   * Descarta la entrada que ya no usará ninguna salida.
   * @private
   */
  discardUsed() {
    const keepFrom = this.kernel.inputStart(this.produced) - this.base;
    if (keepFrom <= 0) return;
    for (const plane of this.buffer) plane.copyWithin(0, keepFrom, this.stored);
    this.stored -= keepFrom;
    this.base += keepFrom;
  }

  /**
   * @private
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} frames
   */
  append(planes, frames) {
    this.ensureCapacity(this.stored + frames);
    for (let c = 0; c < this.channels; c++) this.buffer[c].set(planes[c].subarray(0, frames), this.stored);
    this.stored += frames;
  }

  /**
   * @private
   * @param {number} size
   */
  ensureCapacity(size) {
    if (size <= this.buffer[0].length) return;
    const capacity = Math.max(size, this.buffer[0].length * 2);
    this.buffer = this.buffer.map((plane) => {
      const grown = new Float32Array(capacity);
      grown.set(plane.subarray(0, this.stored));
      return grown;
    });
  }
}
