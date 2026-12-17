// @ts-check
/**
 * DCT-III rápida por el algoritmo recursivo de Byeong Gi Lee (1984):
 *
 *   y[n] = Σ_{k=0}^{N-1} x[k] · cos(π (2n + 1) k / (2N)),   N potencia de 2.
 *
 * Divide en términos pares G[k] = x[2k] e impares H[k] = x[2k+1] + x[2k-1], resuelve dos
 * DCT-III de tamaño N/2 y recombina con mariposas de factor 1 / (2 cos(π (2n+1) / (2N))).
 * Para N = 32 cuesta 80 multiplicaciones frente a las 1024 de la forma directa.
 *
 * Toda la memoria de trabajo se reserva en el constructor: `transform` no asigna nada.
 */
export class FastDct3 {
  /** @param {number} size Potencia de 2, mayor o igual que 2. */
  constructor(size) {
    if (size < 2 || (size & (size - 1)) !== 0) {
      throw new RangeError(`El tamaño de la DCT debe ser potencia de 2 y >= 2 (recibido: ${size})`);
    }
    /** @readonly */
    this.size = size;
    /** @readonly */
    this.levels = Math.log2(size);
    /**
     * Memoria de trabajo por nivel (índice = log2 del tamaño), 2N valores cada una.
     * @private @type {Float64Array[]}
     */
    this.scratch = [];
    /** @private @type {Float64Array[]} */
    this.butterfly = [];
    for (let level = 0; level <= this.levels; level++) {
      const n = 1 << level;
      this.scratch.push(new Float64Array(Math.max(2 * n, 2)));
      const half = n >> 1;
      const factors = new Float64Array(Math.max(half, 1));
      for (let k = 0; k < half; k++) factors[k] = 0.5 / Math.cos((Math.PI * (2 * k + 1)) / (2 * n));
      this.butterfly.push(factors);
    }
  }

  /**
   * @param {Float64Array} src
   * @param {number} srcOffset
   * @param {Float64Array} dst  Puede ser el mismo arreglo que `src` solo si las zonas no se solapan.
   * @param {number} dstOffset
   */
  transform(src, srcOffset, dst, dstOffset) {
    this.run(this.levels, src, srcOffset, dst, dstOffset);
  }

  /**
   * @private
   * @param {number} level
   * @param {Float64Array} src
   * @param {number} so
   * @param {Float64Array} dst
   * @param {number} d0
   */
  run(level, src, so, dst, d0) {
    if (level === 1) {
      const a = src[so];
      const b = src[so + 1] * Math.SQRT1_2;
      dst[d0] = a + b;
      dst[d0 + 1] = a - b;
      return;
    }
    const n = 1 << level;
    const half = n >> 1;
    const t = this.scratch[level];
    t[0] = src[so];
    t[half] = src[so + 1];
    for (let k = 1; k < half; k++) {
      const i = so + 2 * k;
      t[k] = src[i];
      t[half + k] = src[i + 1] + src[i - 1];
    }
    this.run(level - 1, t, 0, t, n);
    this.run(level - 1, t, half, t, n + half);
    const f = this.butterfly[level];
    for (let k = 0; k < half; k++) {
      const g = t[n + k];
      const h = t[n + half + k] * f[k];
      dst[d0 + k] = g + h;
      dst[d0 + n - 1 - k] = g - h;
    }
  }
}
