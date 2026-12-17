// @ts-check
/**
 * Remuestreo polifásico con sinc enventanada (Kaiser), calculado por posición absoluta.
 *
 * Con M = fs_entrada / mcd y L = fs_salida / mcd, la salida n cae en la entrada en la
 * posición exacta n·M/L: entero floor(n·M/L) y fase (n·M mod L). Como no depende de lo
 * calculado antes, cualquier tramo de salida se puede producir por separado (en paralelo,
 * en distintos workers) con un resultado idéntico bit a bit al de un recorrido continuo.
 *
 * Si L ≤ 4096 cada fase tiene su propio núcleo precalculado y el filtrado es exacto; si no,
 * se usa la fase más cercana de una tabla de 4096. Al bajar de frecuencia, el corte se sitúa
 * al 95 % de la nueva Nyquist y el filtro se alarga en proporción. Cada núcleo se normaliza a
 * ganancia unitaria en continua.
 *
 * @typedef {object} RateMap  Correspondencia entre muestras de salida y la entrada que usan.
 * @property {(outStart: number) => number} inputStart  Primera muestra de entrada que usa la salida `outStart`.
 * @property {(outEnd: number) => number} inputEnd  Una más que la última muestra de entrada que usan las salidas anteriores a `outEnd`.
 * @property {(inputLength: number) => number} outputLength  Salidas que produce una entrada de esa longitud.
 */

const MAX_PHASES = 4096;
const KAISER_BETA = 8;
const CUTOFF_MARGIN = 0.95;
/** Mitad de la longitud del filtro al subir de frecuencia; al bajar se escala por la razón. */
const BASE_HALF_TAPS = 32;

/** Sin cambio de frecuencia: cada salida es la entrada de la misma posición. */
/** @type {RateMap} */
export const IDENTITY_RATE_MAP = Object.freeze({
  inputStart: (/** @type {number} */ outStart) => outStart,
  inputEnd: (/** @type {number} */ outEnd) => outEnd,
  outputLength: (/** @type {number} */ inputLength) => inputLength,
});

/**
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
function gcd(a, b) {
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

/**
 * Función de Bessel modificada de primera especie, orden 0 (serie de potencias).
 * @param {number} x
 * @returns {number}
 */
function besselI0(x) {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 50; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

/** @implements {RateMap} */
export class ResamplingKernel {
  /**
   * @param {number} inputRate
   * @param {number} outputRate
   */
  constructor(inputRate, outputRate) {
    const g = gcd(inputRate, outputRate);
    /** @readonly */
    this.inputRate = inputRate;
    /** @readonly */
    this.outputRate = outputRate;
    /** @readonly Avance en la entrada por muestra de salida: stepNum / stepDen. */
    this.stepNum = inputRate / g;
    /** @readonly */
    this.stepDen = outputRate / g;
    /** @readonly Al diezmar, el núcleo abarca más entrada para conservar la banda de transición. */
    this.halfTaps = Math.ceil(BASE_HALF_TAPS * Math.max(1, inputRate / outputRate));
    /** @readonly */
    this.taps = 2 * this.halfTaps;
    /** @readonly */
    this.phases = Math.min(this.stepDen, MAX_PHASES);
    /** @private @type {Float64Array | null} Núcleos por fase; se construyen al primer uso. */
    this.table = null;
  }

  /**
   * @param {number} outStart
   * @returns {number}
   */
  inputStart(outStart) {
    return this.locate(outStart).position - this.halfTaps + 1;
  }

  /**
   * @param {number} outEnd
   * @returns {number}
   */
  inputEnd(outEnd) {
    return this.locate(outEnd - 1).position + this.halfTaps + 1;
  }

  /**
   * @param {number} inputLength
   * @returns {number}
   */
  outputLength(inputLength) {
    return Math.ceil((inputLength * this.stepDen) / this.stepNum);
  }

  /**
   * Calcula las salidas [outStart, outStart + count) en `output[c][outOffset…]`.
   *
   * `input[c][0]` es la muestra absoluta `inputStart`, y el tramo debe cubrir la entrada que
   * usan las salidas calculadas, con ceros donde el flujo no tiene muestras (antes de 0 y
   * desde el final). Las salidas fuera de [0, outputLength) son silencio.
   * @param {ReadonlyArray<Float32Array>} input
   * @param {number} inputStart
   * @param {number} outStart
   * @param {number} count
   * @param {number} outputLength  Total de salidas del flujo (Infinity si aún no se conoce).
   * @param {Float32Array[]} output
   * @param {number} outOffset
   */
  render(input, inputStart, outStart, count, outputLength, output, outOffset) {
    const channels = output.length;
    const from = Math.max(outStart, 0);
    const to = Math.max(from, Math.min(outStart + count, outputLength));
    for (let c = 0; c < channels; c++) {
      output[c].fill(0, outOffset, outOffset + (from - outStart));
      output[c].fill(0, outOffset + (to - outStart), outOffset + count);
    }
    if (to === from) return;
    const kernels = this.kernels();
    const { taps, halfTaps, stepNum, stepDen, phases } = this;
    const exact = phases === stepDen;
    let { position, fraction } = this.locate(from);
    let w = outOffset + (from - outStart);
    if (channels === 2) {
      // Los dos canales comparten cada coeficiente leído; mismo orden de suma que por separado.
      const [left, right] = input;
      const [outLeft, outRight] = output;
      for (let n = from; n < to; n++, w++) {
        const kernelBase = (exact ? fraction : Math.floor((fraction * phases) / stepDen)) * taps;
        const first = position - halfTaps + 1 - inputStart;
        let accLeft = 0;
        let accRight = 0;
        for (let k = 0; k < taps; k++) {
          const h = kernels[kernelBase + k];
          accLeft += left[first + k] * h;
          accRight += right[first + k] * h;
        }
        outLeft[w] = accLeft;
        outRight[w] = accRight;
        fraction += stepNum;
        if (fraction >= stepDen) {
          position += Math.floor(fraction / stepDen);
          fraction %= stepDen;
        }
      }
      return;
    }
    for (let n = from; n < to; n++, w++) {
      const kernelBase = (exact ? fraction : Math.floor((fraction * phases) / stepDen)) * taps;
      const first = position - halfTaps + 1 - inputStart;
      for (let c = 0; c < channels; c++) {
        const buf = input[c];
        let acc = 0;
        for (let k = 0; k < taps; k++) acc += buf[first + k] * kernels[kernelBase + k];
        output[c][w] = acc;
      }
      fraction += stepNum;
      if (fraction >= stepDen) {
        position += Math.floor(fraction / stepDen);
        fraction %= stepDen;
      }
    }
  }

  /**
   * Posición exacta de la salida n en la entrada: n·M/L = position + fraction/L.
   * La división en coma flotante se corrige con aritmética entera (n·M es exacto).
   * @private
   * @param {number} n
   * @returns {{ position: number, fraction: number }}
   */
  locate(n) {
    const num = n * this.stepNum;
    let position = Math.floor(num / this.stepDen);
    let fraction = num - position * this.stepDen;
    if (fraction < 0) {
      position--;
      fraction += this.stepDen;
    } else if (fraction >= this.stepDen) {
      position++;
      fraction -= this.stepDen;
    }
    return { position, fraction };
  }

  /**
   * @private
   * @returns {Float64Array}
   */
  kernels() {
    if (this.table !== null) return this.table;
    const { taps, halfTaps, phases } = this;
    const cutoff = Math.min(1, this.outputRate / this.inputRate) * CUTOFF_MARGIN;
    const table = new Float64Array(phases * taps);
    const norm = besselI0(KAISER_BETA);
    for (let p = 0; p < phases; p++) {
      const f = p / phases;
      let sum = 0;
      for (let k = 0; k < taps; k++) {
        const x = k - halfTaps + 1 - f;
        const t = cutoff * Math.PI * x;
        const sinc = x === 0 ? 1 : Math.sin(t) / t;
        const r = x / halfTaps;
        const taper = Math.abs(r) >= 1 ? 0 : besselI0(KAISER_BETA * Math.sqrt(1 - r * r)) / norm;
        const h = cutoff * sinc * taper;
        table[p * taps + k] = h;
        sum += h;
      }
      for (let k = 0; k < taps; k++) table[p * taps + k] /= sum;
    }
    this.table = table;
    return table;
  }
}
