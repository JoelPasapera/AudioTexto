// @ts-check
import { BLOCK_TYPE, SLEN1, SLEN2 } from './constants.js';
/** @import { BitWriter } from './bit-writer.js' */
/** @import { GranuleInfo } from './granule-info.js' */

/**
 * Codificación de los factores de escala (part2) sin reutilización entre gránulos (scfsi = 0).
 *
 * Bloques largos: bandas 0–10 con slen1 bits y 11–20 con slen2 (la 21 no lleva).
 * Bloques cortos: bandas 0–5 × 3 ventanas con slen1 y 6–11 × 3 con slen2 (la 12 no lleva).
 */

/**
 * Elige el scalefac_compress más barato que admite los factores del gránulo y deja el
 * índice y los bits en `info`.
 * @param {GranuleInfo} info
 * @returns {number} Bits de part2, o -1 si ningún índice admite los factores.
 */
export function selectScalefacCompress(info) {
  const sf = info.sf;
  let max1 = 0;
  let max2 = 0;
  let count1;
  let count2;
  if (info.blockType === BLOCK_TYPE.SHORT) {
    for (let s = 0; s < 18; s++) if (sf[s] > max1) max1 = sf[s];
    for (let s = 18; s < 36; s++) if (sf[s] > max2) max2 = sf[s];
    count1 = 18;
    count2 = 18;
  } else {
    for (let b = 0; b < 11; b++) if (sf[b] > max1) max1 = sf[b];
    for (let b = 11; b < 21; b++) if (sf[b] > max2) max2 = sf[b];
    count1 = 11;
    count2 = 10;
  }
  let best = -1;
  let bestBits = Number.POSITIVE_INFINITY;
  for (let c = 0; c < 16; c++) {
    if (max1 > (1 << SLEN1[c]) - 1 || max2 > (1 << SLEN2[c]) - 1) continue;
    const bits = count1 * SLEN1[c] + count2 * SLEN2[c];
    if (bits < bestBits) {
      bestBits = bits;
      best = c;
    }
  }
  if (best < 0) return -1;
  info.scalefacCompress = best;
  info.part2Length = bestBits;
  return bestBits;
}

/**
 * Escribe los factores de escala del gránulo (part2).
 * @param {BitWriter} out
 * @param {GranuleInfo} info
 */
export function writeScalefactors(out, info) {
  const slen1 = SLEN1[info.scalefacCompress];
  const slen2 = SLEN2[info.scalefacCompress];
  const sf = info.sf;
  if (info.blockType === BLOCK_TYPE.SHORT) {
    for (let s = 0; s < 18; s++) out.write(sf[s], slen1);
    for (let s = 18; s < 36; s++) out.write(sf[s], slen2);
  } else {
    for (let b = 0; b < 11; b++) out.write(sf[b], slen1);
    for (let b = 11; b < 21; b++) out.write(sf[b], slen2);
  }
}
