// @ts-check
import { MAX_QUANTIZED_VALUE, MAX_STEP, MIN_STEP } from './constants.js';

/**
 * Núcleos de la cuantización no lineal de Layer III.
 *
 * Para una línea de la banda b con factor de escala sf y multiplicador m (0.5 o 1):
 *   ix  = floor(|xr|^(3/4) · 2^(0.75·m·sf − 3q/16) + 0.4054)
 *   |xr'| = ix^(4/3) · 2^(q/4 − m·sf)
 * donde q = global_gain − 210. |xr|^(3/4) se calcula una vez por gránulo; cada intento
 * del lazo de tasa cuesta una multiplicación y un truncado por línea.
 */

export const ROUNDING = 0.4054;

const STEP_SCALE = new Float64Array(MAX_STEP - MIN_STEP + 1);
const STEP_DEQUANT = new Float64Array(MAX_STEP - MIN_STEP + 1);
for (let q = MIN_STEP; q <= MAX_STEP; q++) {
  STEP_SCALE[q - MIN_STEP] = Math.pow(2, -0.1875 * q);
  STEP_DEQUANT[q - MIN_STEP] = Math.pow(2, 0.25 * q);
}

/** ix^(4/3) para todo valor codificable. */
export const POW43 = Float64Array.from({ length: MAX_QUANTIZED_VALUE + 1 }, (_, i) => Math.pow(i, 4 / 3));

/**
 * @param {number} step
 * @returns {number} 2^(-3q/16)
 */
export function stepScale(step) {
  return STEP_SCALE[step - MIN_STEP];
}

/**
 * @param {number} step
 * @returns {number} 2^(q/4)
 */
export function stepDequant(step) {
  return STEP_DEQUANT[step - MIN_STEP];
}

/**
 * 2^(0.375·k): amplificación de |xr|^(3/4) por un factor de escala (k = sf con pasos de √2,
 * 2·sf con pasos de 2).
 */
export const SCALEFACTOR_GAIN34 = Float64Array.from({ length: 64 }, (_, k) => Math.pow(2, 0.375 * k));
/** 2^(−0.5·k): el factor inverso en la reconstrucción. */
export const SCALEFACTOR_DEQUANT = Float64Array.from({ length: 64 }, (_, k) => Math.pow(2, -0.5 * k));

/**
 * Calcula |xr| y |xr|^(3/4) de un gránulo.
 * @param {Float64Array} xr
 * @param {number} offset
 * @param {Float64Array} abs
 * @param {Float64Array} xr34
 * @param {number} limit  Desde aquí todo es cero (p. ej. tras el paso bajo): no se calcula.
 * @returns {number} Fin del espectro activo: una más que la última línea distinta de cero (0 si todo es cero).
 */
export function prepareMagnitudes(xr, offset, abs, xr34, limit) {
  abs.fill(0, limit);
  xr34.fill(0, limit);
  // Bucle sin ramas: V8 lo compila a una secuencia recta de raíces. Buscar aquí la última
  // línea distinta de cero (un `if` por línea) lo hacía 2.3 veces más lento.
  for (let i = 0; i < limit; i++) {
    const a = Math.abs(xr[offset + i]);
    abs[i] = a;
    xr34[i] = Math.sqrt(a * Math.sqrt(a));
  }
  // El fin del espectro activo se busca después, desde arriba: suele haber pocos ceros finales.
  let end = limit;
  while (end > 0 && xr34[end - 1] === 0) {
    end--;
  }
  return end;
}

/**
 * Cuantiza xr34[start, end) con una escala que ya incluye el paso global y el factor de escala.
 * @param {Float64Array} xr34
 * @param {number} start
 * @param {number} end
 * @param {number} scale
 * @param {Int32Array} ix
 */
export function quantizeRange(xr34, start, end, scale, ix) {
  for (let i = start; i < end; i++) ix[i] = (xr34[i] * scale + ROUNDING) | 0;
}

/**
 * Energía del error de cuantización en [start, end).
 * @param {Float64Array} abs
 * @param {Int32Array} ix
 * @param {number} start
 * @param {number} end
 * @param {number} dequant  2^(q/4 − m·sf)
 * @returns {number}
 */
export function rangeNoise(abs, ix, start, end, dequant) {
  let noise = 0;
  for (let i = start; i < end; i++) {
    const d = abs[i] - POW43[ix[i]] * dequant;
    noise += d * d;
  }
  return noise;
}
