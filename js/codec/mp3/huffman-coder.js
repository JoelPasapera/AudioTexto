// @ts-check
import { BLOCK_TYPE, GRANULE_SIZE, REGION_SUBDIVISION } from './constants.js';
import { PAIR_TABLES, QUAD_TABLES } from './huffman-tables.js';
/** @import { BitWriter } from './bit-writer.js' */
/** @import { GranuleInfo } from './granule-info.js' */

/** Bits por par con los bits de signo ya sumados (los linbits se añaden aparte). */
const PAIR_BITS = PAIR_TABLES.map((table) => {
  const n = table.xlen;
  const bits = new Uint8Array(n * n);
  for (let x = 0; x < n; x++) {
    for (let y = 0; y < n; y++) bits[x * n + y] = table.lengths[x * n + y] + (x > 0 ? 1 : 0) + (y > 0 ? 1 : 0);
  }
  return bits;
});

/**
 * @param {number} tableIndex
 * @returns {Uint8Array}
 */
function quadBitsWithSigns(tableIndex) {
  const table = QUAD_TABLES[tableIndex];
  const bits = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const signs = (i & 1) + ((i >> 1) & 1) + ((i >> 2) & 1) + ((i >> 3) & 1);
    bits[i] = table.lengths[i] + signs;
  }
  return bits;
}

/** Fin de la región 0 cuando hay conmutación de ventanas (MPEG-1). */
const WINDOW_SWITCHING_REGION = 36;

const QUAD_BITS_A = quadBitsWithSigns(0);
const QUAD_BITS_B = quadBitsWithSigns(1);

/**
 * Tablas candidatas sin escape según el máximo de la región (1..15). Todas las de una
 * misma clase comparten dimensión, así que se comparan en una sola pasada.
 * @type {ReadonlyArray<ReadonlyArray<number>>}
 */
const DIRECT_CANDIDATES = Object.freeze([
  [], [1], [2, 3], [5, 6], [7, 8, 9], [7, 8, 9], [10, 11, 12], [10, 11, 12],
  [13, 15], [13, 15], [13, 15], [13, 15], [13, 15], [13, 15], [13, 15], [13, 15],
]);

/**
 * Longitudes de dos tablas empaquetadas en un entero de 32 bits (16 bits cada una): una sola
 * consulta suma ambas. Las sumas parciales caben de sobra en 16 bits (≤ 288 pares × 21 bits).
 * @param {number} a
 * @param {number} b
 * @returns {Uint32Array}
 */
function packPair(a, b) {
  const la = PAIR_BITS[a];
  const lb = PAIR_BITS[b];
  return Uint32Array.from(la, (len, i) => len | (lb[i] << 16));
}

/** Pares empaquetados por tabla principal de cada clase (la tercera de las clases de tres va aparte). */
const PACKED = /** @type {Uint32Array[]} */ ([]);
PACKED[2] = packPair(2, 3);
PACKED[5] = packPair(5, 6);
PACKED[7] = packPair(7, 8);
PACKED[10] = packPair(10, 11);
PACKED[13] = packPair(13, 15);
/** Tablas base de escape 16 y 24 empaquetadas (los linbits se suman aparte). */
const PACKED_ESCAPE = packPair(16, 24);

/**
 * Máximos por tramo (banda o banda × ventana) para elegir tablas sin recorrer las líneas.
 * @typedef {object} TramoMaxima
 * @property {Int32Array} starts
 * @property {Int32Array} ends
 * @property {Int32Array} max
 * @property {number} count
 */

/**
 * Primera tabla del grupo de escape cuyo rango de linbits cubre el exceso.
 * @param {number} first  16 o 24.
 * @param {number} excess Valor máximo menos 15.
 * @returns {number}
 */
function escapeTableFor(first, excess) {
  for (let t = first; t < first + 8; t++) {
    if ((1 << PAIR_TABLES[t].linbits) - 1 >= excess) return t;
  }
  return first + 7;
}

/**
 * Codificación entrópica de un gránulo cuantizado (bloques largos).
 *
 * Divide las 576 magnitudes en las regiones del estándar (big_values en tres subregiones,
 * count1 y ceros finales), elige para cada subregión la tabla que minimiza los bits y
 * escribe los códigos. `countBits` y `write` recorren exactamente los mismos símbolos, de
 * modo que el conteo coincide bit a bit con lo escrito.
 */
export class HuffmanCoder {
  /** @param {Uint16Array} bands Límites de bandas de factor de escala (bloques largos). */
  constructor(bands) {
    /** @private */
    this.bands = bands;
    /** @private Tabla elegida por la última llamada a chooseRegion. */
    this.choice = 0;
    /** @private @type {TramoMaxima | null} */
    this.maxima = null;
  }

  /**
   * Determina regiones y tablas para `ix` y devuelve los bits que ocuparán.
   * @param {Int32Array} ix  Magnitudes cuantizadas.
   * @param {GranuleInfo} info  Recibe la estructura elegida.
   * @param {number} [end]  Desde aquí hasta el final todo es cero (par); acorta el barrido.
   * @param {TramoMaxima | null} [maxima]  Máximos por tramo, para no recorrer las líneas.
   * @returns {number}
   */
  countBits(ix, info, end = GRANULE_SIZE, maxima = null) {
    this.maxima = maxima;
    let i = end;
    while (i > 1 && ix[i - 1] === 0 && ix[i - 2] === 0) i -= 2;
    let count1 = 0;
    while (i > 3 && ix[i - 1] <= 1 && ix[i - 2] <= 1 && ix[i - 3] <= 1 && ix[i - 4] <= 1) {
      count1++;
      i -= 4;
    }
    const bigEnd = i;
    info.bigValues = bigEnd >> 1;
    info.count1 = count1;

    let bitsA = 0;
    let bitsB = 0;
    for (let p = bigEnd, end = bigEnd + 4 * count1; p < end; p += 4) {
      const idx = (ix[p] << 3) | (ix[p + 1] << 2) | (ix[p + 2] << 1) | ix[p + 3];
      bitsA += QUAD_BITS_A[idx];
      bitsB += QUAD_BITS_B[idx];
    }
    let total;
    if (bitsB < bitsA) {
      info.count1Table = 1;
      total = bitsB;
    } else {
      info.count1Table = 0;
      total = bitsA;
    }

    if (bigEnd === 0) {
      info.region0Count = 0;
      info.region1Count = 0;
      info.address1 = 0;
      info.address2 = 0;
      info.table0 = 0;
      info.table1 = 0;
      info.table2 = 0;
      return total;
    }

    if (info.blockType === BLOCK_TYPE.NORMAL) {
      this.subdivide(bigEnd, info);
    } else {
      // Con conmutación de ventanas las regiones son implícitas: [0, 36) y [36, 2·big_values).
      info.region0Count = 0;
      info.region1Count = 0;
      info.address1 = bigEnd < WINDOW_SWITCHING_REGION ? bigEnd : WINDOW_SWITCHING_REGION;
      info.address2 = bigEnd;
    }
    total += this.chooseRegion(ix, 0, info.address1);
    info.table0 = this.choice;
    total += this.chooseRegion(ix, info.address1, info.address2);
    info.table1 = this.choice;
    total += this.chooseRegion(ix, info.address2, bigEnd);
    info.table2 = this.choice;
    return total;
  }

  /**
   * Escribe los datos Huffman (part3) del gránulo.
   * @param {Int32Array} ix  Magnitudes cuantizadas.
   * @param {Float64Array} xr  Líneas de frecuencia (fuente de los signos).
   * @param {number} xrOffset
   * @param {GranuleInfo} info
   * @param {BitWriter} out
   */
  write(ix, xr, xrOffset, info, out) {
    const bigEnd = info.bigValues << 1;
    this.writePairs(ix, xr, xrOffset, 0, info.address1, info.table0, out);
    this.writePairs(ix, xr, xrOffset, info.address1, info.address2, info.table1, out);
    this.writePairs(ix, xr, xrOffset, info.address2, bigEnd, info.table2, out);

    // Cada cuádrupla va en una sola escritura: código (≤ 6 bits) seguido de hasta 4 signos.
    const quad = QUAD_TABLES[info.count1Table];
    for (let p = bigEnd, end = bigEnd + 4 * info.count1; p < end; p += 4) {
      const v = ix[p];
      const w = ix[p + 1];
      const x = ix[p + 2];
      const y = ix[p + 3];
      const idx = (v << 3) | (w << 2) | (x << 1) | y;
      let value = quad.codes[idx];
      let count = quad.lengths[idx];
      if (v !== 0) {
        value = appendSign(value, xr[xrOffset + p]);
        count++;
      }
      if (w !== 0) {
        value = appendSign(value, xr[xrOffset + p + 1]);
        count++;
      }
      if (x !== 0) {
        value = appendSign(value, xr[xrOffset + p + 2]);
        count++;
      }
      if (y !== 0) {
        value = appendSign(value, xr[xrOffset + p + 3]);
        count++;
      }
      out.write(value, count);
    }
  }

  /**
   * Reparto de big_values en tres regiones alineadas a bandas de factor de escala.
   * Las direcciones se acotan a 2·big_values, igual que hace el decodificador.
   * @private
   * @param {number} bigEnd
   * @param {GranuleInfo} info
   */
  subdivide(bigEnd, info) {
    const b = this.bands;
    let bandCount = 0;
    while (b[bandCount] < bigEnd) bandCount++;
    const plan = REGION_SUBDIVISION[bandCount];
    let r0 = plan[0];
    while (r0 > 0 && b[r0 + 1] > bigEnd) r0--;
    let r1 = plan[1];
    while (r1 > 0 && b[r0 + r1 + 2] > bigEnd) r1--;
    info.region0Count = r0;
    info.region1Count = r1;
    const a1 = b[r0 + 1];
    const a2 = b[r0 + r1 + 2];
    info.address1 = a1 < bigEnd ? a1 : bigEnd;
    info.address2 = a2 < bigEnd ? a2 : bigEnd;
  }

  /**
   * Elige la tabla más barata para ix[start, end) y deja el índice en `this.choice`.
   * @private
   * @param {Int32Array} ix
   * @param {number} start
   * @param {number} end
   * @returns {number} Bits de la región.
   */
  chooseRegion(ix, start, end) {
    if (start >= end) {
      this.choice = 0;
      return 0;
    }
    const max = this.regionMax(ix, start, end);
    if (max === 0) {
      this.choice = 0;
      return 0;
    }
    return max <= 15 ? this.chooseDirect(ix, start, end, max) : this.chooseEscape(ix, start, end, max);
  }

  /**
   * Máximo de ix[start, end). Con máximos por tramo basta mirar los tramos que la región
   * toca: sus fronteras internas coinciden con bordes de tramo, y el único corte posible es
   * 2·big_values, más allá del cual solo hay ceros y unos. Si el resultado es 0 o 1 se
   * recorre la región para no confundir un 1 de la zona count1 con uno de la región.
   * @private
   * @param {Int32Array} ix
   * @param {number} start
   * @param {number} end
   * @returns {number}
   */
  regionMax(ix, start, end) {
    const maxima = this.maxima;
    if (maxima !== null) {
      let max = 0;
      for (let t = 0; t < maxima.count; t++) {
        if (maxima.ends[t] <= start) continue;
        if (maxima.starts[t] >= end) break;
        if (maxima.max[t] > max) max = maxima.max[t];
      }
      if (max > 1) return max;
    }
    let max = 0;
    for (let i = start; i < end; i++) if (ix[i] > max) max = ix[i];
    return max;
  }

  /**
   * @private
   * @param {Int32Array} ix
   * @param {number} start
   * @param {number} end
   * @param {number} max
   * @returns {number}
   */
  chooseDirect(ix, start, end, max) {
    const candidates = DIRECT_CANDIDATES[max];
    const n = PAIR_TABLES[candidates[0]].xlen;
    if (candidates.length === 1) {
      const bits = PAIR_BITS[candidates[0]];
      let s = 0;
      for (let i = start; i < end; i += 2) s += bits[ix[i] * n + ix[i + 1]];
      this.choice = candidates[0];
      return s;
    }
    if (candidates.length === 2) {
      const packed = PACKED[candidates[0]];
      let sum = 0;
      for (let i = start; i < end; i += 2) sum += packed[ix[i] * n + ix[i + 1]];
      const s0 = sum & 0xffff;
      const s1 = sum >>> 16;
      if (s1 < s0) {
        this.choice = candidates[1];
        return s1;
      }
      this.choice = candidates[0];
      return s0;
    }
    const packed = PACKED[candidates[0]];
    const b2 = PAIR_BITS[candidates[2]];
    let sum = 0;
    let s2 = 0;
    for (let i = start; i < end; i += 2) {
      const idx = ix[i] * n + ix[i + 1];
      sum += packed[idx];
      s2 += b2[idx];
    }
    const s0 = sum & 0xffff;
    const s1 = sum >>> 16;
    let best = candidates[0];
    let bestBits = s0;
    if (s1 < bestBits) {
      best = candidates[1];
      bestBits = s1;
    }
    if (s2 < bestBits) {
      best = candidates[2];
      bestBits = s2;
    }
    this.choice = best;
    return bestBits;
  }

  /**
   * Compara los dos grupos de tablas con escape (16..23 y 24..31) con el menor número
   * de linbits que cubre el máximo de la región.
   * @private
   * @param {Int32Array} ix
   * @param {number} start
   * @param {number} end
   * @param {number} max
   * @returns {number}
   */
  chooseEscape(ix, start, end, max) {
    const excess = max - 15;
    const t16 = escapeTableFor(16, excess);
    const t24 = escapeTableFor(24, excess);
    const packed = PACKED_ESCAPE;
    let sum = 0;
    let escapes = 0;
    for (let i = start; i < end; i += 2) {
      let x = ix[i];
      let y = ix[i + 1];
      if (x > 14) {
        x = 15;
        escapes++;
      }
      if (y > 14) {
        y = 15;
        escapes++;
      }
      sum += packed[(x << 4) | y];
    }
    const s16 = (sum & 0xffff) + escapes * PAIR_TABLES[t16].linbits;
    const s24 = (sum >>> 16) + escapes * PAIR_TABLES[t24].linbits;
    if (s24 < s16) {
      this.choice = t24;
      return s24;
    }
    this.choice = t16;
    return s16;
  }

  /**
   * Orden de cada par: código Huffman, [linbits x], [signo x], [linbits y], [signo y].
   *
   * Los campos contiguos se juntan en una sola llamada a `out.write`: sin linbits, código y
   * signos (≤ 19 + 2 bits); con linbits, el código y luego cada valor con su signo (≤ 14 bits).
   * El flujo de bits es el mismo que escribiendo campo a campo.
   * @private
   * @param {Int32Array} ix
   * @param {Float64Array} xr
   * @param {number} xrOffset
   * @param {number} start
   * @param {number} end
   * @param {number} tableIndex
   * @param {BitWriter} out
   */
  writePairs(ix, xr, xrOffset, start, end, tableIndex, out) {
    if (tableIndex === 0 || start >= end) return;
    const table = PAIR_TABLES[tableIndex];
    const codes = table.codes;
    const lengths = table.lengths;
    const linbits = table.linbits;
    const n = table.xlen;
    for (let i = start; i < end; i += 2) {
      const x = ix[i];
      const y = ix[i + 1];
      if (linbits === 0) {
        const idx = x * n + y;
        let value = codes[idx];
        let count = lengths[idx];
        if (x !== 0) {
          value = appendSign(value, xr[xrOffset + i]);
          count++;
        }
        if (y !== 0) {
          value = appendSign(value, xr[xrOffset + i + 1]);
          count++;
        }
        out.write(value, count);
      } else {
        const xc = x > 14 ? 15 : x;
        const yc = y > 14 ? 15 : y;
        const idx = (xc << 4) | yc;
        out.write(codes[idx], lengths[idx]);
        writeEscapedValue(out, x, xc === 15, linbits, xr[xrOffset + i]);
        writeEscapedValue(out, y, yc === 15, linbits, xr[xrOffset + i + 1]);
      }
    }
  }
}

/**
 * Añade el bit de signo de `sample` (1 si es negativo) a la derecha de `value`.
 * @param {number} value
 * @param {number} sample
 * @returns {number}
 */
function appendSign(value, sample) {
  return (value << 1) | (sample < 0 ? 1 : 0);
}

/**
 * Escribe de una vez los linbits de un valor de tabla con escape (si los lleva) y su signo
 * (si no es cero).
 * @param {BitWriter} out
 * @param {number} magnitude  Valor cuantizado.
 * @param {boolean} escaped  Si el código usó el símbolo 15 y faltan los linbits.
 * @param {number} linbits
 * @param {number} sample  Línea original, fuente del signo.
 */
function writeEscapedValue(out, magnitude, escaped, linbits, sample) {
  let value = 0;
  let count = 0;
  if (escaped) {
    value = magnitude - 15;
    count = linbits;
  }
  if (magnitude !== 0) {
    value = appendSign(value, sample);
    count++;
  }
  out.write(value, count);
}
