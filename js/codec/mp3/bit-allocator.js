// @ts-check
import { MAX_GRANULE_CHANNEL_BITS } from './constants.js';

/** Suavizado de la entropía perceptual media (≈ 12 gránulos). */
const PE_SMOOTHING = 0.08;
/** Un gránulo difícil puede pedir hasta un 75 % de los bits medios extra. */
const MAX_ADD_FRACTION = 0.75;
/** Con el depósito por encima del 90 % se gasta el exceso; por debajo, se va llenando. */
const RESERVOIR_FULL = 0.9;
const RESERVOIR_BUILD = 0.1;
/** Como mucho se toma el 60 % del depósito en un gránulo. */
const RESERVOIR_SPEND = 0.6;
/** Parte mínima del reparto para un canal con poca entropía (pero no mudo). */
const MIN_SHARE = 0.02;

/**
 * Reparto de bits por gránulo y canal según la entropía perceptual (PE).
 *
 * Total del gránulo (esquema de depósito de LAME): los bits medios, menos un 10 % mientras
 * el depósito se llena o más el exceso si está casi lleno, y un extra proporcional a cuánto
 * supera la PE del gránulo a su media reciente, con tope en lo que el depósito permite gastar.
 *
 * Reparto entre canales: proporcional a la PE de cada uno. Así un canal lateral casi mudo
 * en M/S, o un canal en silencio, no se queda con bits que acabarían como relleno.
 */
export class BitAllocator {
  /** @param {number} channels */
  constructor(channels) {
    /** @readonly */
    this.channels = channels;
    /** @private */
    this.peAverage = 0;
  }

  reset() {
    this.peAverage = 0;
  }

  /**
   * @param {number} meanBits  Bits medios del gránulo, todos los canales.
   * @param {number} reservoirBits  Bits disponibles en el depósito.
   * @param {number} reservoirMaxBits  Capacidad del depósito.
   * @param {Float64Array} pe  Entropía perceptual por canal.
   * @param {Int32Array} targets  Recibe los bits objetivo de cada canal.
   * @returns {number} Bits asignados al gránulo.
   */
  allocate(meanBits, reservoirBits, reservoirMaxBits, pe, targets) {
    const channels = this.channels;
    let targetBits = meanBits;
    let fullBonus = 0;
    if (reservoirMaxBits > 0) {
      if (reservoirBits * 10 > reservoirMaxBits * 9) {
        fullBonus = reservoirBits - Math.floor(reservoirMaxBits * RESERVOIR_FULL);
        targetBits += fullBonus;
      } else {
        targetBits -= Math.floor(meanBits * RESERVOIR_BUILD);
      }
    }
    const spendable = Math.max(0, Math.min(reservoirBits, Math.floor(reservoirMaxBits * RESERVOIR_SPEND)) - fullBonus);

    let totalPe = 0;
    for (let ch = 0; ch < channels; ch++) totalPe += pe[ch];
    const ratio = this.peAverage > 0 ? totalPe / this.peAverage : 1;
    this.peAverage = this.peAverage > 0 ? this.peAverage + (totalPe - this.peAverage) * PE_SMOOTHING : totalPe;
    const add = Math.max(0, Math.min(Math.round(targetBits * (ratio - 1)), Math.floor(meanBits * MAX_ADD_FRACTION), spendable));
    const total = Math.min(targetBits + add, channels * MAX_GRANULE_CHANNEL_BITS);

    if (channels === 1) {
      targets[0] = Math.min(total, MAX_GRANULE_CHANNEL_BITS);
      return targets[0];
    }
    const floor = MIN_SHARE * totalPe;
    const w0 = totalPe > 0 ? pe[0] + floor : 1;
    const w1 = totalPe > 0 ? pe[1] + floor : 1;
    let first = Math.floor((total * w0) / (w0 + w1));
    let second = total - first;
    if (first > MAX_GRANULE_CHANNEL_BITS) {
      second = Math.min(MAX_GRANULE_CHANNEL_BITS, second + first - MAX_GRANULE_CHANNEL_BITS);
      first = MAX_GRANULE_CHANNEL_BITS;
    } else if (second > MAX_GRANULE_CHANNEL_BITS) {
      first = Math.min(MAX_GRANULE_CHANNEL_BITS, first + second - MAX_GRANULE_CHANNEL_BITS);
      second = MAX_GRANULE_CHANNEL_BITS;
    }
    targets[0] = first;
    targets[1] = second;
    return first + second;
  }
}
