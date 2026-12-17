// @ts-check
import { BLOCK_TYPE, GRANULE_SIZE, MAX_GRANULE_CHANNEL_BITS, MAX_QUANTIZED_VALUE, MAX_STEP, MIN_STEP } from './constants.js';
import { GranuleInfo } from './granule-info.js';
import { HuffmanCoder } from './huffman-coder.js';
import {
  ROUNDING,
  SCALEFACTOR_DEQUANT,
  SCALEFACTOR_GAIN34,
  prepareMagnitudes,
  quantizeRange,
  rangeNoise,
  stepDequant,
  stepScale,
} from './quantizer.js';
import { selectScalefacCompress } from './scalefactors.js';
/** @import { BitWriter } from './bit-writer.js' */
/** @import { TramoMaxima } from './huffman-coder.js' */

/** Vueltas máximas del bucle externo. */
export const MAX_OUTER_ITERATIONS = 18;
/** Vueltas seguidas sin mejorar la mejor tras las que se deja de buscar. */
const PATIENCE = 3;
/**
 * Una vuelta que no mejora y deja al menos tantas bandas con ruido audible de más que la
 * mejor indica que la amplificación ya se alejó del óptimo: se deja de buscar sin agotar la
 * paciencia.
 */
const DIVERGENCE_BANDS = 4;
const INFEASIBLE = Number.POSITIVE_INFINITY;

/**
 * Tramos de cuantización de un tipo de bloque: una banda de factor de escala (largos) o
 * una banda por ventana (cortos), con el hueco de su factor y el máximo que admite.
 */
class BandLayout {
  /**
   * @param {number[]} starts
   * @param {number[]} ends
   * @param {number[]} slots  Índice en `GranuleInfo.sf`, o -1 si la banda no lleva factor.
   * @param {number[]} limits  Mayor factor codificable (15 con slen1 de 4 bits, 7 con slen2 de 3).
   */
  constructor(starts, ends, slots, limits) {
    this.count = starts.length;
    this.starts = Int32Array.from(starts);
    this.ends = Int32Array.from(ends);
    this.slots = Int32Array.from(slots);
    this.limits = Int32Array.from(limits);
  }
}

/**
 * @param {Uint16Array} edges
 * @returns {BandLayout}
 */
function longLayout(edges) {
  /** @type {number[][]} */
  const [starts, ends, slots, limits] = [[], [], [], []];
  for (let b = 0; b < 22; b++) {
    starts.push(edges[b]);
    ends.push(edges[b + 1]);
    slots.push(b < 21 ? b : -1);
    limits.push(b < 11 ? 15 : 7);
  }
  return new BandLayout(starts, ends, slots, limits);
}

/**
 * Orden de flujo de los bloques cortos: banda, luego ventana.
 * @param {Uint16Array} edges
 * @returns {BandLayout}
 */
function shortLayout(edges) {
  /** @type {number[][]} */
  const [starts, ends, slots, limits] = [[], [], [], []];
  for (let b = 0; b < 13; b++) {
    const width = edges[b + 1] - edges[b];
    for (let k = 0; k < 3; k++) {
      const start = 3 * edges[b] + k * width;
      starts.push(start);
      ends.push(start + width);
      slots.push(b < 12 ? 3 * b + k : -1);
      limits.push(b < 6 ? 15 : 7);
    }
  }
  return new BandLayout(starts, ends, slots, limits);
}

/**
 * Cuantización de un gránulo de un canal con conformación del ruido (uno por canal).
 *
 * Bucle interno: con los factores de escala fijos, busca el paso global más fino cuyo
 * costo (factores + Huffman) cabe en el presupuesto, con búsqueda galopante desde el paso
 * anterior y bisección.
 *
 * Bucle externo: mide el ruido de cada banda frente al permitido por el modelo
 * psicoacústico y amplifica (sube el factor de escala de) las bandas que lo superan, de
 * modo que el ruido se reparte según lo que el oído tolera. Si un factor llega a su tope
 * pasa a scalefac_scale = 1 (pasos de 2 en lugar de √2). Conserva la mejor iteración:
 * la de menos bandas con ruido audible y, a igualdad, la de menor exceso total.
 *
 * Cuántas pasadas hace (medido en un corpus de 14 grabaciones y señales, de 64 a 320 kbps):
 *  - cada búsqueda del paso arranca donde probablemente está la respuesta: la primera vuelta,
 *    en el paso de la primera vuelta del gránulo anterior; las demás, en el paso anterior más
 *    lo que la amplificación previsiblemente encarece (`predictedDelta`). Casi siempre bastan
 *    dos evaluaciones: la del paso que cabe y la del inmediatamente más fino, que no cabe;
 *  - el resultado del paso que cabe se guarda al evaluarlo (`probe`), así que al terminar la
 *    búsqueda no hay que volver a cuantizar ni a contar bits;
 *  - el bucle externo para tras PATIENCE vueltas sin mejora, o antes si diverge
 *    (DIVERGENCE_BANDS). Las vueltas tardías apenas cambian el resultado y, según una medida
 *    de NMR independiente del modelo del codificador, más vueltas no mejoran la calidad: con
 *    paciencia ilimitada empeora hasta 1 dB a 64 kbps.
 */
export class NoiseAllocator {
  /**
   * @param {Uint16Array} longEdges
   * @param {Uint16Array} shortEdges
   * @param {number} [maxOuterIterations]  Vueltas del bucle externo. Con 1 no se amplifica
   *   ninguna banda: solo se busca el paso global más fino que cabe (modo rápido).
   */
  constructor(longEdges, shortEdges, maxOuterIterations = MAX_OUTER_ITERATIONS) {
    /** @private @readonly */
    this.maxOuterIterations = Math.max(1, Math.floor(maxOuterIterations));
    /** @private */
    this.coder = new HuffmanCoder(longEdges);
    /** @private */
    this.longLayout = longLayout(longEdges);
    /** @private */
    this.shortLayout = shortLayout(shortEdges);
    /** @private */
    this.abs = new Float64Array(GRANULE_SIZE);
    /** @private */
    this.xr34 = new Float64Array(GRANULE_SIZE);
    /** @private */
    this.bandMax34 = new Float64Array(39);
    /** @private Factor 2^(0.75·m·sf) de cada tramo. */
    this.bandScale = new Float64Array(39);
    /** @private Factor 2^(−m·sf) de cada tramo. */
    this.bandDequant = new Float64Array(39);
    /** @private */
    this.noise = new Float64Array(39);
    /** @private Máximo cuantizado de cada tramo en la última evaluación. */
    this.bandMaxIx = new Int32Array(39);
    /**
     * @private 1 si el tramo tiene hoy en `ix` algún valor distinto de cero. Un tramo que
     * cuantiza entero a cero no se vuelve a recorrer: basta con dejarlo a cero una vez.
     */
    this.bandNonzero = new Uint8Array(39);
    /** @private Σ|xr|² de cada tramo: el ruido de un tramo cuantizado entero a cero. */
    this.bandEnergy = new Float64Array(39);
    /** @private @type {TramoMaxima} */
    this.maxima = { starts: this.longLayout.starts, ends: this.longLayout.ends, max: this.bandMaxIx, count: 0 };
    /** @private Fin par del espectro activo del gránulo en curso. */
    this.activeEnd = GRANULE_SIZE;
    /** @private Magnitudes cuantizadas de la última evaluación. */
    this.ix = new Int32Array(GRANULE_SIZE);
    /** @private Magnitudes del resultado elegido (las que se escriben). */
    this.bestIx = new Int32Array(GRANULE_SIZE);
    /** @private */
    this.work = new GranuleInfo();
    /** @private */
    this.best = new GranuleInfo();
    /** @private Paso que cupo en la última búsqueda (el punto de partida de la siguiente). */
    this.lastStep = 0;
    /** @private Paso de la primera vuelta del último gránulo: de ahí parte la del siguiente. */
    this.firstStep = 0;
    /** @private Cuántos pasos más grueso se espera el paso tras la última amplificación. */
    this.predictedDelta = 0;
    /** @private Copia de `ix` en el último paso evaluado que cabía. */
    this.fitIx = new Int32Array(GRANULE_SIZE);
    /** @private Copia de `bandNonzero` en ese mismo paso. */
    this.fitNonzero = new Uint8Array(39);
    /** @private Campos Huffman de `work` en ese mismo paso. */
    this.fitInfo = new GranuleInfo();
    /** @private Ese paso (NaN si en la búsqueda en curso aún no cupo ninguno). */
    this.fitStep = Number.NaN;
    /** @private Sus bits Huffman. */
    this.fitBits = 0;
    /** @private */
    this.evaluatedStep = Number.NaN;
    /** @private */
    this.evaluatedBits = 0;
    /** @private */
    this.overNoise = 0;
  }

  reset() {
    this.lastStep = 0;
    this.firstStep = 0;
  }

  /**
   * Cuantiza el gránulo y deja el resultado en `info` (cuyo blockType ya viene fijado).
   * @param {Float64Array} xr
   * @param {number} offset
   * @param {Float64Array} xmin  Ruido permitido por tramo.
   * @param {GranuleInfo} info
   * @param {number} budget  Bits disponibles (part2 + part3).
   * @param {number} [spectrumEnd]  Desde aquí todas las líneas son cero (p. ej. por el paso bajo).
   * @returns {number} Bits usados.
   */
  quantize(xr, offset, xmin, info, budget, spectrumEnd = GRANULE_SIZE) {
    const layout = info.blockType === BLOCK_TYPE.SHORT ? this.shortLayout : this.longLayout;
    const activeEnd = prepareMagnitudes(xr, offset, this.abs, this.xr34, spectrumEnd);
    if (activeEnd === 0) {
      info.clear();
      this.bestIx.fill(0);
      return 0;
    }
    // Las líneas por encima del espectro activo (p. ej. tras el paso bajo) valen cero en todas
    // las evaluaciones: se ponen a cero una vez y no se vuelven a tocar.
    this.activeEnd = (activeEnd + 1) & ~1;
    this.ix.fill(0);
    this.bandNonzero.fill(0);
    this.maxima.starts = layout.starts;
    this.maxima.ends = layout.ends;
    this.maxima.count = layout.count;
    this.measureBands(layout);
    const limit = Math.min(budget, MAX_GRANULE_CHANNEL_BITS);
    const work = this.work;
    work.copyFrom(info);
    work.sf.fill(0);
    work.scalefacScale = 0;

    let bestOver = INFEASIBLE;
    let bestOverNoise = INFEASIBLE;
    let found = false;
    let stale = 0;
    const iterations = this.maxOuterIterations;
    for (let iteration = 0; iteration < iterations; iteration++) {
      const part2 = selectScalefacCompress(work);
      if (part2 < 0) break;
      this.updateBandFactors(layout, work);
      const start = iteration === 0 ? this.firstStep : this.lastStep + this.predictedDelta;
      const step = this.findFinestStep(layout, work, limit - part2, start);
      if (step > MAX_STEP) break;
      if (iteration === 0) this.firstStep = step;
      work.globalGain = step + 210;
      work.part23Length = part2 + this.evaluatedBits;
      const isLast = iteration + 1 === iterations;
      // Con una sola vuelta no hay nada con qué comparar ni que amplificar: medir el ruido
      // no cambiaría el resultado.
      let over = 0;
      if (iteration > 0 || !isLast) {
        over = this.measureNoise(layout, step, xmin);
      } else {
        this.overNoise = 0;
      }
      if (over < bestOver || (over === bestOver && this.overNoise < bestOverNoise)) {
        bestOver = over;
        bestOverNoise = this.overNoise;
        this.best.copyFrom(work);
        this.bestIx.set(this.ix);
        found = true;
        stale = 0;
      } else {
        stale++;
      }
      // En la última vuelta, amplificar no serviría: sus factores ya no se evaluarían.
      if (isLast || over === 0 || stale >= PATIENCE) break;
      if (stale > 0 && over >= bestOver + DIVERGENCE_BANDS) break;
      if (!this.amplify(layout, work, xmin)) break;
    }
    if (!found) {
      info.clear();
      this.bestIx.fill(0);
      return 0;
    }
    info.copyFrom(this.best);
    return info.part23Length;
  }

  /**
   * Escribe los datos Huffman del último gránulo cuantizado.
   * @param {Float64Array} xr  Fuente de los signos.
   * @param {number} offset
   * @param {GranuleInfo} info
   * @param {BitWriter} out
   */
  writeHuffman(xr, offset, info, out) {
    this.coder.write(this.bestIx, xr, offset, info, out);
  }

  /**
   * Máximo de |xr|^¾ y energía de cada tramo, una vez por gránulo.
   * @private
   * @param {BandLayout} layout
   */
  measureBands(layout) {
    const abs = this.abs;
    const xr34 = this.xr34;
    for (let t = 0; t < layout.count; t++) {
      const start = layout.starts[t];
      const end = layout.ends[t];
      let max = 0;
      let energy = 0;
      for (let i = start; i < end; i++) {
        if (xr34[i] > max) {
          max = xr34[i];
        }
        energy += abs[i] * abs[i];
      }
      this.bandMax34[t] = max;
      this.bandEnergy[t] = energy;
    }
  }

  /**
   * @private
   * @param {BandLayout} layout
   * @param {GranuleInfo} work
   */
  updateBandFactors(layout, work) {
    const multiplier = work.scalefacScale === 1 ? 2 : 1;
    for (let t = 0; t < layout.count; t++) {
      const slot = layout.slots[t];
      const k = slot >= 0 ? work.sf[slot] * multiplier : 0;
      this.bandScale[t] = SCALEFACTOR_GAIN34[k];
      this.bandDequant[t] = SCALEFACTOR_DEQUANT[k];
    }
    this.evaluatedStep = Number.NaN;
  }

  /**
   * Paso más fino que cabe en el presupuesto; MAX_STEP + 1 si ninguno cabe. Al volver,
   * `ix` y los campos Huffman de `work` corresponden al paso devuelto.
   *
   * Búsqueda galopante desde `start` (dobla el salto mientras no cruza la frontera) y
   * bisección. Cuando `start` es la respuesta o su vecino, termina con dos evaluaciones.
   * @private
   * @param {BandLayout} layout
   * @param {GranuleInfo} work
   * @param {number} budget
   * @param {number} start  Paso por el que empezar (se acota al rango válido).
   * @returns {number}
   */
  findFinestStep(layout, work, budget, start) {
    this.fitStep = Number.NaN;
    const first = Math.min(MAX_STEP, Math.max(MIN_STEP, start));
    let fits;
    let fails;
    if (this.probe(layout, work, first, budget) <= budget) {
      fits = first;
      let delta = 1;
      fails = fits - delta;
      while (fails >= MIN_STEP && this.probe(layout, work, fails, budget) <= budget) {
        fits = fails;
        delta *= 2;
        fails = fits - delta;
      }
      if (fails < MIN_STEP) fails = MIN_STEP - 1;
    } else {
      fails = first;
      let delta = 1;
      fits = fails + delta;
      while (fits <= MAX_STEP && this.probe(layout, work, fits, budget) > budget) {
        fails = fits;
        delta *= 2;
        fits = fails + delta;
      }
      if (fits > MAX_STEP) {
        if (fails === MAX_STEP || this.probe(layout, work, MAX_STEP, budget) > budget) return MAX_STEP + 1;
        fits = MAX_STEP;
      }
    }
    while (fits - fails > 1) {
      const mid = Math.floor((fits + fails) / 2);
      if (this.probe(layout, work, mid, budget) <= budget) fits = mid;
      else fails = mid;
    }
    // Si lo último evaluado fue un paso que no cabía, se recupera el que sí (sin recalcularlo).
    if (this.evaluatedStep !== fits) {
      if (this.fitStep === fits) this.restoreFit(work);
      else this.evaluate(layout, work, fits);
    }
    this.lastStep = fits;
    return fits;
  }

  /**
   * Evalúa un paso y, si cabe, guarda su resultado para recuperarlo sin recalcular: el
   * último paso que cabe en una búsqueda es siempre el que esta devuelve.
   * @private
   * @param {BandLayout} layout
   * @param {GranuleInfo} work
   * @param {number} step
   * @param {number} budget
   * @returns {number} Bits Huffman del paso.
   */
  probe(layout, work, step, budget) {
    const bits = this.evaluate(layout, work, step);
    if (bits <= budget && step !== this.fitStep) {
      const end = this.activeEnd;
      this.fitIx.set(this.ix.subarray(0, end));
      this.fitNonzero.set(this.bandNonzero);
      this.fitInfo.copyHuffmanFrom(work);
      this.fitStep = step;
      this.fitBits = bits;
    }
    return bits;
  }

  /**
   * Deja `ix`, `bandNonzero` y los campos Huffman de `work` como estaban en el paso guardado.
   * Por encima del espectro activo `ix` vale cero siempre, así que basta copiar hasta ahí.
   * @private
   * @param {GranuleInfo} work
   */
  restoreFit(work) {
    this.ix.set(this.fitIx.subarray(0, this.activeEnd));
    this.bandNonzero.set(this.fitNonzero);
    work.copyHuffmanFrom(this.fitInfo);
    this.evaluatedStep = this.fitStep;
    this.evaluatedBits = this.fitBits;
  }

  /**
   * Cuantiza con el paso dado y devuelve los bits Huffman (Infinity si algún valor no es codificable).
   * @private
   * @param {BandLayout} layout
   * @param {GranuleInfo} work
   * @param {number} step
   * @returns {number}
   */
  evaluate(layout, work, step) {
    if (step === this.evaluatedStep) return this.evaluatedBits;
    const scale = stepScale(step);
    let bits = 0;
    for (let t = 0; t < layout.count; t++) {
      const peak = this.bandMax34[t];
      if (peak === 0) {
        this.bandMaxIx[t] = 0;
        continue;
      }
      const s = scale * this.bandScale[t];
      const top = peak * s + ROUNDING;
      if (top >= MAX_QUANTIZED_VALUE + 1) {
        bits = INFEASIBLE;
        break;
      }
      this.bandMaxIx[t] = top | 0;
      if (top < 1) {
        // Ni el mayor valor del tramo llega a 1: todo el tramo cuantiza a cero.
        if (this.bandNonzero[t] !== 0) {
          this.ix.fill(0, layout.starts[t], layout.ends[t]);
          this.bandNonzero[t] = 0;
        }
        continue;
      }
      quantizeRange(this.xr34, layout.starts[t], layout.ends[t], s, this.ix);
      this.bandNonzero[t] = 1;
    }
    if (bits === 0) bits = this.coder.countBits(this.ix, work, this.activeEnd, this.maxima);
    this.evaluatedStep = step;
    this.evaluatedBits = bits;
    return bits;
  }

  /**
   * Ruido por tramo frente al permitido. Devuelve cuántos tramos lo superan y deja la
   * suma de los excesos (en dB) en `overNoise`.
   * @private
   * @param {BandLayout} layout
   * @param {number} step
   * @param {Float64Array} xmin
   * @returns {number}
   */
  measureNoise(layout, step, xmin) {
    const base = stepDequant(step);
    let over = 0;
    let overNoise = 0;
    for (let t = 0; t < layout.count; t++) {
      if (this.bandMax34[t] === 0) {
        this.noise[t] = 0;
        continue;
      }
      // En un tramo cuantizado a cero el error es la señal entera: su energía, ya calculada
      // (mismos sumandos en el mismo orden que rangeNoise, así que el resultado es idéntico).
      let noise;
      if (this.bandNonzero[t] === 0) {
        noise = this.bandEnergy[t];
      } else {
        noise = rangeNoise(this.abs, this.ix, layout.starts[t], layout.ends[t], base * this.bandDequant[t]);
      }
      this.noise[t] = noise;
      const ratio = noise / xmin[t];
      if (ratio > 1) {
        over++;
        overNoise += 10 * Math.log10(ratio);
      }
    }
    this.overNoise = overNoise;
    return over;
  }

  /**
   * Sube el factor de escala de los tramos con ruido audible y prevé cuánto habrá que
   * engrosar el paso global para pagarlo (`predictedDelta`).
   *
   * Subir un factor en 1 multiplica los valores cuantizados de su tramo por 2^(0.375·(1 + s))
   * (s = scalefac_scale), lo mismo que afinar 2·(1 + s) pasos solo en ese tramo. Para que el
   * gránulo vuelva a caber, el paso global debe engrosarse más o menos esos pasos por la
   * fracción de líneas con valores que se amplificaron. Al pasar a scalefac_scale = 1 los
   * factores se reparten entre pasos dobles y la amplificación casi no cambia: se prevé 0.
   * @private
   * @param {BandLayout} layout
   * @param {GranuleInfo} work
   * @param {Float64Array} xmin
   * @returns {boolean} Si queda algo que probar.
   */
  amplify(layout, work, xmin) {
    let changed = false;
    let saturated = false;
    let codedLines = 0;
    let amplifiedLines = 0;
    for (let t = 0; t < layout.count; t++) {
      const width = layout.ends[t] - layout.starts[t];
      if (this.bandNonzero[t] !== 0) codedLines += width;
      const slot = layout.slots[t];
      if (slot < 0 || this.noise[t] <= xmin[t]) continue;
      if (work.sf[slot] < layout.limits[t]) {
        work.sf[slot]++;
        changed = true;
        if (this.bandNonzero[t] !== 0) amplifiedLines += width;
      } else {
        saturated = true;
      }
    }
    // round(2·(1 + s)·amplificadas / codificadas), en enteros para que sea exacto.
    this.predictedDelta = codedLines > 0 ? Math.floor((4 * (1 + work.scalefacScale) * amplifiedLines + codedLines) / (2 * codedLines)) : 0;
    if (saturated && work.scalefacScale === 0) {
      work.scalefacScale = 1;
      for (let t = 0; t < layout.count; t++) {
        const slot = layout.slots[t];
        if (slot >= 0) work.sf[slot] = (work.sf[slot] + 1) >> 1;
      }
      changed = true;
      this.predictedDelta = 0;
    }
    if (!changed) return false;
    // Si todas las bandas están amplificadas, equivale a cambiar el paso global: no aporta.
    for (let t = 0; t < layout.count; t++) {
      const slot = layout.slots[t];
      if (slot >= 0 && work.sf[slot] === 0) return true;
    }
    return false;
  }
}
