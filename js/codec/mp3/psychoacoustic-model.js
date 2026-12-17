// @ts-check
import { BLOCK_TYPE, FULL_SCALE_ENERGY, GRANULE_SIZE, SHORT_WINDOW_LINES } from './constants.js';

/** Nivel de presión sonora que se asigna a un seno a 0 dBFS. */
export const FULL_SCALE_SPL = 96;
/** Margen de enmascaramiento de un enmascarador ruidoso y base del tonal (Johnston). */
export const NOISE_OFFSET_DB = 5.5;
export const TONE_OFFSET_BASE_DB = 14.5;
/** Los bloques cortos se tratan como ruidosos, con algo más de margen. */
export const SHORT_OFFSET_DB = 8;
/** Contribuciones de la dispersión por debajo de esto se desprecian. */
export const SPREAD_FLOOR_DB = -60;
/** Control de pre-eco: el umbral no puede superar el doble del umbral bruto anterior. */
export const PRE_ECHO_GROWTH = 2;
/** Un máximo local cuenta como tono si supera a sus vecinos en 7 dB. */
export const TONAL_PEAK_RATIO = 5;

/** @param {number} f */
function bark(f) {
  return 13 * Math.atan(0.00076 * f) + 3.5 * Math.atan((f / 7500) ** 2);
}

/**
 * Umbral absoluto de audición (Terhardt), en dB SPL.
 * @param {number} f
 */
function athDb(f) {
  const k = Math.max(f, 20) / 1000;
  return 3.64 * k ** -0.8 - 6.5 * Math.exp(-0.6 * (k - 3.3) ** 2) + 1e-3 * k ** 4;
}

/**
 * Función de dispersión de Schroeder, en dB, para dz = Bark(enmascarado) − Bark(enmascarador).
 * @param {number} dz
 */
function spreadingDb(dz) {
  const t = dz + 0.474;
  return 15.81 + 7.5 * t - 17.5 * Math.sqrt(1 + t * t);
}

/**
 * Tablas precalculadas de un juego de bandas (largas o cortas). Exportada para generar las
 * tablas de la versión WebAssembly.
 */
export class BandSet {
  /**
   * @param {Uint16Array} edges
   * @param {number} linesPerWindow  576 (largas) o 192 (cortas).
   * @param {number} nyquist
   */
  constructor(edges, linesPerWindow, nyquist) {
    const count = edges.length - 1;
    this.count = count;
    this.edges = edges;
    this.width = new Int32Array(count);
    this.barkWidth = new Float64Array(count);
    this.toneOffsetDb = new Float64Array(count);
    this.ath = new Float64Array(count);
    this.spread = new Float64Array(count * count);
    /** Rango [spreadFrom, spreadTo) de enmascaradores que alcanzan a cada banda. */
    this.spreadFrom = new Int32Array(count);
    this.spreadTo = new Int32Array(count);
    const lineHz = nyquist / linesPerWindow;
    const centers = new Float64Array(count);
    for (let b = 0; b < count; b++) {
      const lo = edges[b];
      const hi = edges[b + 1];
      this.width[b] = hi - lo;
      centers[b] = bark(((lo + hi) / 2) * lineHz);
      this.barkWidth[b] = Math.min(2, Math.max(0.25, bark(hi * lineHz) - bark(lo * lineHz)));
      this.toneOffsetDb[b] = TONE_OFFSET_BASE_DB + centers[b];
      let quietest = Number.POSITIVE_INFINITY;
      for (let i = lo; i < hi; i++) quietest = Math.min(quietest, athDb((i + 0.5) * lineHz));
      this.ath[b] = FULL_SCALE_ENERGY * 10 ** ((quietest - FULL_SCALE_SPL) / 10);
    }
    for (let b = 0; b < count; b++) {
      let from = count;
      let to = 0;
      for (let j = 0; j < count; j++) {
        const db = spreadingDb(centers[b] - centers[j]);
        const s = db < SPREAD_FLOOR_DB ? 0 : 10 ** (db / 10);
        this.spread[b * count + j] = s;
        if (s !== 0) {
          from = Math.min(from, j);
          to = j + 1;
        }
      }
      this.spreadFrom[b] = from;
      this.spreadTo[b] = to;
    }
  }
}

/**
 * Modelo psicoacústico en el dominio MDCT (uno por canal: guarda el umbral anterior).
 *
 * Por banda de factor de escala: energía, energía tonal (máximos locales 7 dB sobre sus
 * vecinos, criterio del modelo 1 de ISO), dispersión en Bark con la función de Schroeder,
 * margen de enmascaramiento interpolado entre tono (14.5 + z dB) y ruido (5.5 dB), control
 * de pre-eco y umbral absoluto de audición. Devuelve el ruido permitido por banda (xmin) y
 * la entropía perceptual, que estima cuántos bits pide el gránulo.
 */
export class PsychoacousticModel {
  /**
   * @param {number} sampleRate
   * @param {Uint16Array} longEdges
   * @param {Uint16Array} shortEdges
   */
  constructor(sampleRate, longEdges, shortEdges) {
    /** @private */
    this.long = new BandSet(longEdges, GRANULE_SIZE, sampleRate / 2);
    /** @private */
    this.short = new BandSet(shortEdges, SHORT_WINDOW_LINES, sampleRate / 2);
    /** @private */
    this.energy = new Float64Array(this.long.count);
    /** @private */
    this.tonal = new Float64Array(this.long.count);
    /** @private */
    this.windowEnergy = new Float64Array(this.short.count);
    /** @private Energía de cada línea del gránulo. */
    this.lineEnergy = new Float64Array(GRANULE_SIZE);
    /** @private Umbral bruto del gránulo largo anterior, para el control de pre-eco. */
    this.previous = new Float64Array(this.long.count).fill(Number.POSITIVE_INFINITY);
  }

  reset() {
    this.previous.fill(Number.POSITIVE_INFINITY);
  }

  /**
   * @param {Float64Array} xr
   * @param {number} offset
   * @param {number} blockType
   * @param {Float64Array} xmin  Recibe 22 valores (largo) o 39 (corto, índice 3·banda + ventana).
   * @param {number} [longStop]  En bloques largos, desde esta línea todo vale cero (p. ej. por
   *   el paso bajo) y no hace falta recorrerla. El resultado es idéntico al de recorrer las 576.
   * @returns {number} Entropía perceptual.
   */
  analyze(xr, offset, blockType, xmin, longStop = GRANULE_SIZE) {
    if (blockType === BLOCK_TYPE.SHORT) {
      this.previous.fill(Number.POSITIVE_INFINITY);
      return this.analyzeShort(xr, offset, xmin);
    }
    return this.analyzeLong(xr, offset, xmin, longStop);
  }

  /**
   * Entropía perceptual con umbrales dados (p. ej. tras convertir a M/S), sin tocar el estado.
   * @param {Float64Array} xr
   * @param {number} offset
   * @param {number} blockType
   * @param {Float64Array} xmin
   * @returns {number}
   */
  entropy(xr, offset, blockType, xmin) {
    let pe = 0;
    if (blockType === BLOCK_TYPE.SHORT) {
      const set = this.short;
      for (let b = 0; b < set.count; b++) {
        const width = set.width[b];
        for (let k = 0; k < 3; k++) {
          const start = offset + 3 * set.edges[b] + k * width;
          let e = 0;
          for (let i = start; i < start + width; i++) e += xr[i] * xr[i];
          const thr = xmin[3 * b + k];
          if (e > thr) pe += width * 0.5 * Math.log2(e / thr);
        }
      }
      return pe;
    }
    const set = this.long;
    for (let b = 0; b < set.count; b++) {
      let e = 0;
      for (let i = offset + set.edges[b]; i < offset + set.edges[b + 1]; i++) e += xr[i] * xr[i];
      if (e > xmin[b]) pe += set.width[b] * 0.5 * Math.log2(e / xmin[b]);
    }
    return pe;
  }

  /**
   * @private
   * @param {Float64Array} xr
   * @param {number} offset
   * @param {Float64Array} xmin
   * @param {number} stop  Desde esta línea todo vale cero.
   * @returns {number}
   */
  analyzeLong(xr, offset, xmin, stop) {
    const set = this.long;
    const n = set.count;
    const edges = set.edges;
    const energy = this.energy;
    const tonal = this.tonal;
    energy.fill(0);
    tonal.fill(0);
    const lines = this.lineEnergy;
    for (let i = 0; i < stop; i++) {
      const v = xr[offset + i];
      lines[i] = v * v;
    }
    // La detección de tonos mira hasta 6 líneas por encima de la última recorrida: esas
    // líneas valen cero, igual que si se hubieran calculado.
    lines.fill(0, stop, Math.min(GRANULE_SIZE, stop + 6));
    let band = 0;
    for (let i = 0; i < stop; i++) {
      while (i >= edges[band + 1]) band++;
      const e = lines[i];
      energy[band] += e;
      if (i >= 2 && i < GRANULE_SIZE - 6 && isTonalPeak(lines, i, e)) {
        tonal[band] += e + lines[i - 1] + lines[i + 1];
      }
    }
    let pe = 0;
    for (let b = 0; b < n; b++) {
      let spreadEnergy = 0;
      let spreadTonal = 0;
      const row = b * n;
      for (let j = set.spreadFrom[b], end = set.spreadTo[b]; j < end; j++) {
        const s = set.spread[row + j];
        spreadEnergy += energy[j] * s;
        spreadTonal += tonal[j] * s;
      }
      const tonality = spreadEnergy > 0 ? Math.min(1, spreadTonal / spreadEnergy) : 0;
      const offsetDb = tonality * set.toneOffsetDb[b] + (1 - tonality) * NOISE_OFFSET_DB;
      const raw = spreadEnergy * set.barkWidth[b] * 10 ** (-offsetDb / 10);
      let threshold = Math.min(raw, PRE_ECHO_GROWTH * this.previous[b]);
      this.previous[b] = raw;
      if (threshold < set.ath[b]) threshold = set.ath[b];
      xmin[b] = threshold;
      if (energy[b] > threshold) pe += set.width[b] * 0.5 * Math.log2(energy[b] / threshold);
    }
    return pe;
  }

  /**
   * @private
   * @param {Float64Array} xr
   * @param {number} offset
   * @param {Float64Array} xmin
   * @returns {number}
   */
  analyzeShort(xr, offset, xmin) {
    const set = this.short;
    const n = set.count;
    const energy = this.windowEnergy;
    const factor = 10 ** (-SHORT_OFFSET_DB / 10);
    let pe = 0;
    for (let k = 0; k < 3; k++) {
      for (let b = 0; b < n; b++) {
        const width = set.width[b];
        const start = offset + 3 * set.edges[b] + k * width;
        let e = 0;
        for (let i = start; i < start + width; i++) e += xr[i] * xr[i];
        energy[b] = e;
      }
      for (let b = 0; b < n; b++) {
        let spreadEnergy = 0;
        const row = b * n;
        for (let j = set.spreadFrom[b], end = set.spreadTo[b]; j < end; j++) spreadEnergy += energy[j] * set.spread[row + j];
        let threshold = spreadEnergy * set.barkWidth[b] * factor;
        if (threshold < set.ath[b]) threshold = set.ath[b];
        xmin[3 * b + k] = threshold;
        if (energy[b] > threshold) pe += set.width[b] * 0.5 * Math.log2(energy[b] / threshold);
      }
    }
    return pe;
  }
}

/**
 * Máximo local que supera en 7 dB a los vecinos de su entorno (más amplio en agudos).
 * @param {Float64Array} lines  Energía por línea.
 * @param {number} i
 * @param {number} e
 * @returns {boolean}
 */
function isTonalPeak(lines, i, e) {
  if (e <= lines[i - 1] || e < lines[i + 1]) return false;
  const reach = i < 64 ? 2 : i < 128 ? 3 : 6;
  for (let j = 2; j <= reach; j++) {
    if (e <= TONAL_PEAK_RATIO * lines[i - j] || e <= TONAL_PEAK_RATIO * lines[i + j]) return false;
  }
  return true;
}
