// @ts-check
/**
 * Mezcla descendente de N canales a estéreo o mono.
 *
 * Coeficientes de ITU-R BS.775 (centro y envolventes a -3 dB, LFE descartado). Si se sabe a
 * qué altavoz va cada canal (bits SPEAKER_* de WAVE, que declaran WAVE_FORMAT_EXTENSIBLE y
 * las disposiciones de Core Audio de AIFF y QuickTime), cada canal pesa por lo que es; si
 * no, se supone el orden habitual de Web Audio / WAVE para ese número de canales. La matriz
 * se normaliza por la mayor suma de pesos de una salida, así que el resultado nunca satura
 * aunque todos los canales estén al máximo.
 */

const H = Math.SQRT1_2;

/**
 * Pesos [izquierda, derecha] de cada canal de origen.
 * @type {Readonly<Record<number, ReadonlyArray<readonly [number, number]>>>}
 */
const STEREO_WEIGHTS = Object.freeze({
  1: [[1, 1]],
  2: [[1, 0], [0, 1]],
  3: [[1, 0], [0, 1], [H, H]], // L R C
  4: [[1, 0], [0, 1], [H, 0], [0, H]], // L R Ls Rs
  5: [[1, 0], [0, 1], [H, H], [H, 0], [0, H]], // L R C Ls Rs
  6: [[1, 0], [0, 1], [H, H], [0, 0], [H, 0], [0, H]], // 5.1: L R C LFE Ls Rs
  7: [[1, 0], [0, 1], [H, H], [0, 0], [0.5, 0.5], [H, 0], [0, H]], // 6.1
  8: [[1, 0], [0, 1], [H, H], [0, 0], [H, 0], [0, H], [H, 0], [0, H]], // 7.1
});

/**
 * Pesos [izquierda, derecha] de cada altavoz (bit SPEAKER_* de WAVE). Los de la altura van
 * como sus equivalentes de abajo; los delanteros intermedios, como los delanteros.
 * @type {ReadonlyMap<number, readonly [number, number]>}
 */
const SPEAKER_WEIGHTS = new Map([
  [0x1, [1, 0]], // delantero izquierdo
  [0x2, [0, 1]], // delantero derecho
  [0x4, [H, H]], // central
  [0x8, [0, 0]], // LFE
  [0x10, [H, 0]], // trasero izquierdo
  [0x20, [0, H]], // trasero derecho
  [0x40, [1, 0]], // delantero izquierdo del centro
  [0x80, [0, 1]], // delantero derecho del centro
  [0x100, [0.5, 0.5]], // trasero central
  [0x200, [H, 0]], // lateral izquierdo
  [0x400, [0, H]], // lateral derecho
  [0x800, [0.5, 0.5]], // cenital
  [0x1000, [H, 0]], // alto delantero izquierdo
  [0x2000, [0.5, 0.5]], // alto delantero central
  [0x4000, [0, H]], // alto delantero derecho
  [0x8000, [H, 0]], // alto trasero izquierdo
  [0x10000, [0.5, 0.5]], // alto trasero central
  [0x20000, [0, H]], // alto trasero derecho
]);
/** Un canal sin altavoz conocido se reparte por igual. */
const UNKNOWN_WEIGHTS = /** @type {const} */ ([0.5, 0.5]);

/**
 * @param {number} sourceChannels
 * @param {ReadonlyArray<number>} [positions]  Altavoz de cada canal (0 si no se sabe).
 * @returns {ReadonlyArray<readonly [number, number]>}
 */
function weightsFor(sourceChannels, positions) {
  // Mono y estéreo no dependen de la disposición; con más canales manda la declarada.
  if (sourceChannels > 2 && positions !== undefined && positions.length === sourceChannels && positions.some((p) => p !== 0)) {
    return positions.map((position) => SPEAKER_WEIGHTS.get(position) ?? UNKNOWN_WEIGHTS);
  }
  const known = STEREO_WEIGHTS[sourceChannels];
  if (known) return known;
  // Disposición desconocida: L y R directos, el resto repartido por igual.
  /** @type {Array<readonly [number, number]>} */
  const weights = [[1, 0], [0, 1]];
  for (let c = 2; c < sourceChannels; c++) weights.push([0.5, 0.5]);
  return weights;
}

/**
 * Mezclador con la matriz precalculada para un par (canales de origen → destino).
 */
export class Downmixer {
  /**
   * @param {number} sourceChannels
   * @param {1 | 2} targetChannels
   * @param {ReadonlyArray<number>} [positions]  Altavoz de cada canal de origen (bits SPEAKER_*
   *   de WAVE; 0 si no se sabe), si el contenedor lo declara.
   */
  constructor(sourceChannels, targetChannels, positions) {
    if (sourceChannels < 1) throw new RangeError('Se necesita al menos un canal de origen.');
    /** @readonly */
    this.sourceChannels = sourceChannels;
    /** @readonly */
    this.targetChannels = targetChannels;
    /** @readonly Sin mezcla: los canales pasan tal cual. */
    this.isIdentity = sourceChannels === targetChannels && sourceChannels <= 2;

    const weights = weightsFor(sourceChannels, positions);
    /** @private Matriz plana [destino * origen + c]. */
    this.matrix = new Float64Array(targetChannels * sourceChannels);
    if (targetChannels === 2) {
      let sumL = 0;
      let sumR = 0;
      for (const [l, r] of weights) {
        sumL += l;
        sumR += r;
      }
      const gain = 1 / Math.max(sumL, sumR, 1);
      weights.forEach(([l, r], c) => {
        this.matrix[c] = l * gain;
        this.matrix[sourceChannels + c] = r * gain;
      });
    } else {
      let sum = 0;
      for (const [l, r] of weights) sum += (l + r) / 2;
      const gain = 1 / Math.max(sum, 1);
      weights.forEach(([l, r], c) => {
        this.matrix[c] = ((l + r) / 2) * gain;
      });
    }
  }

  /**
   * @param {ReadonlyArray<Float32Array>} input   Un plano por canal de origen.
   * @param {number} frames
   * @param {ReadonlyArray<Float32Array>} output  Un plano por canal de destino (al menos `frames`).
   */
  process(input, frames, output) {
    if (this.isIdentity) {
      for (let c = 0; c < this.targetChannels; c++) output[c].set(input[c].subarray(0, frames));
      return;
    }
    const src = this.sourceChannels;
    const m = this.matrix;
    for (let d = 0; d < this.targetChannels; d++) {
      const out = output[d];
      const row = d * src;
      out.fill(0, 0, frames);
      for (let c = 0; c < src; c++) {
        const w = m[row + c];
        if (w === 0) continue;
        const inp = input[c];
        for (let i = 0; i < frames; i++) out[i] += w * inp[i];
      }
    }
  }
}
