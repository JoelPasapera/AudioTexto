// @ts-check
/**
 * Estéreo conjunto medio/lateral (M/S) sobre las líneas de frecuencia.
 *
 * Criterio de decisión: con coeficientes aproximadamente gaussianos, el costo en bits de
 * un par de canales crece con el producto de sus energías. Como la rotación M/S es
 * ortonormal (E_M + E_S = E_L + E_R), conviene M/S cuando E_M · E_S < E_L · E_R, es
 * decir, cuando concentra más la energía. Con un canal casi mudo la desigualdad no se
 * cumple y se queda en L/R, que es lo deseable.
 */

/**
 * Acumula energías L, R, M y S en `acc` (4 posiciones) sobre `length` líneas.
 * @param {Float64Array} left
 * @param {Float64Array} right
 * @param {number} offset
 * @param {number} length
 * @param {Float64Array} acc  [E_L, E_R, E_M, E_S]
 */
export function accumulateStereoEnergy(left, right, offset, length, acc) {
  let el = 0;
  let er = 0;
  let em = 0;
  let es = 0;
  for (let i = offset, end = offset + length; i < end; i++) {
    const l = left[i];
    const r = right[i];
    const m = l + r;
    const s = l - r;
    el += l * l;
    er += r * r;
    em += m * m;
    es += s * s;
  }
  acc[0] += el;
  acc[1] += er;
  acc[2] += em * 0.5;
  acc[3] += es * 0.5;
}

/**
 * @param {Float64Array} acc  Energías acumuladas [E_L, E_R, E_M, E_S].
 * @returns {boolean}
 */
export function prefersMidSide(acc) {
  return acc[2] * acc[3] < acc[0] * acc[1];
}

/**
 * Convierte L/R en M/S in situ: M = (L + R)/√2, S = (L − R)/√2.
 * @param {Float64Array} left   Recibe M.
 * @param {Float64Array} right  Recibe S.
 * @param {number} offset
 * @param {number} length
 */
export function applyMidSide(left, right, offset, length) {
  const k = Math.SQRT1_2;
  for (let i = offset, end = offset + length; i < end; i++) {
    const l = left[i];
    const r = right[i];
    left[i] = (l + r) * k;
    right[i] = (l - r) * k;
  }
}
