// @ts-check
import { GRANULE_SIZE } from './constants.js';

/** Subbloques de 96 muestras (≈ 2 ms) dentro de cada gránulo. */
const SUBBLOCK = 96;
const SUBBLOCKS = GRANULE_SIZE / SUBBLOCK;
/** Subbloques previos con los que se compara cada uno. */
const LOOKBACK = 4;
/** Salto de energía que se considera ataque (10 dB). */
const ATTACK_RATIO = 10;
/** Energía mínima de un subbloque para que cuente como ataque (ignora señales casi mudas). */
const ENERGY_FLOOR = 1e-4;
/**
 * Retardo aproximado del banco polifásico: alinea el análisis con la segunda mitad de la
 * ventana MDCT del gránulo, que es donde un ataque provocaría pre-eco.
 */
const FILTERBANK_DELAY = 256;

/**
 * Detector de transitorios en el dominio del tiempo.
 *
 * Mide la energía de la primera diferencia de la señal (realza agudos, donde el pre-eco
 * se oye) en subbloques de 2 ms y marca ataque si algún subbloque supera en 10 dB al
 * máximo de los cuatro anteriores. Solo lee muestras de una ventana fija alrededor del
 * gránulo, así que la decisión depende únicamente del PCM: dos workers que codifican
 * segmentos vecinos llegan a la misma conclusión en la frontera.
 */
/** Subbloques recordados (potencia de 2): los vecinos de un gránulo se reutilizan en el siguiente. */
const CACHE = 64;

export class AttackDetector {
  constructor() {
    /** @private */
    this.energy = new Float64Array(LOOKBACK + SUBBLOCKS);
    /** @private Posición de inicio del subbloque guardado en cada hueco. */
    this.cacheKeys = new Float64Array(CACHE).fill(Number.NaN);
    /** @private */
    this.cacheValues = new Float64Array(CACHE);
    /** @private Arreglo al que corresponde la caché. */
    /** @type {Float32Array | null} */
    this.cachedPcm = null;
  }

  /**
   * @param {Float32Array} pcm
   * @param {number} granuleStart  Primera muestra del gránulo; fuera del arreglo se leen ceros.
   * @returns {boolean}
   */
  hasAttack(pcm, granuleStart) {
    if (pcm !== this.cachedPcm) {
      this.cachedPcm = pcm;
      this.cacheKeys.fill(Number.NaN);
    }
    const first = granuleStart - FILTERBANK_DELAY - LOOKBACK * SUBBLOCK;
    const energy = this.energy;
    for (let j = 0; j < energy.length; j++) energy[j] = this.subblockEnergy(pcm, first + j * SUBBLOCK);
    for (let j = LOOKBACK; j < energy.length; j++) {
      let reference = 0;
      for (let k = j - LOOKBACK; k < j; k++) if (energy[k] > reference) reference = energy[k];
      if (energy[j] > ENERGY_FLOOR && energy[j] > ATTACK_RATIO * reference) return true;
    }
    return false;
  }

  /**
   * Energía de la primera diferencia en el subbloque que empieza en `start` (fuera del
   * arreglo se leen ceros), guardada para no recalcularla en el gránulo siguiente.
   * @private
   * @param {Float32Array} pcm
   * @param {number} start
   * @returns {number}
   */
  subblockEnergy(pcm, start) {
    const slot = (start / SUBBLOCK) & (CACHE - 1);
    if (this.cacheKeys[slot] === start) return this.cacheValues[slot];
    let e = 0;
    if (start >= 1 && start + SUBBLOCK <= pcm.length) {
      for (let p = start; p < start + SUBBLOCK; p++) {
        const d = pcm[p] - pcm[p - 1];
        e += d * d;
      }
    } else {
      for (let p = start; p < start + SUBBLOCK; p++) {
        const d = (p >= 0 && p < pcm.length ? pcm[p] : 0) - (p - 1 >= 0 && p - 1 < pcm.length ? pcm[p - 1] : 0);
        e += d * d;
      }
    }
    this.cacheKeys[slot] = start;
    this.cacheValues[slot] = e;
    return e;
  }
}
