// @ts-check
import { BLOCK_TYPE } from './constants.js';

/** Gránulos recordados (potencia de 2): el plan consulta del g−2 al g+2. */
const CACHE = 16;

/**
 * Decide el tipo de bloque de cada gránulo a partir de las marcas de ataque.
 *
 * Un gránulo es corto si tiene ataque, o si lo tienen los dos que lo rodean (no puede ser
 * a la vez ventana de parada y de inicio). El anterior a uno corto es de inicio y el
 * posterior, de parada. Así la secuencia siempre es válida y la decisión de g depende solo
 * de las marcas de g−2 a g+2.
 */
export class BlockPlanner {
  /** @param {(granule: number) => boolean} isAttack */
  constructor(isAttack) {
    /** @private */
    this.isAttack = isAttack;
    /** @private */
    this.keys = new Float64Array(CACHE).fill(Number.NaN);
    /** @private */
    this.flags = new Uint8Array(CACHE);
  }

  /**
   * @param {number} granule
   * @returns {number} BLOCK_TYPE
   */
  typeOf(granule) {
    if (this.isShort(granule)) return BLOCK_TYPE.SHORT;
    if (this.isShort(granule + 1)) return BLOCK_TYPE.START;
    if (this.isShort(granule - 1)) return BLOCK_TYPE.STOP;
    return BLOCK_TYPE.NORMAL;
  }

  /**
   * @private
   * @param {number} granule
   */
  isShort(granule) {
    return this.attack(granule) || (this.attack(granule - 1) && this.attack(granule + 1));
  }

  /**
   * @private
   * @param {number} granule
   */
  attack(granule) {
    const slot = granule & (CACHE - 1);
    if (this.keys[slot] !== granule) {
      this.keys[slot] = granule;
      this.flags[slot] = this.isAttack(granule) ? 1 : 0;
    }
    return this.flags[slot] === 1;
  }
}
