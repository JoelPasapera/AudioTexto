// @ts-check
import { BLOCK_TYPE, GRANULE_SIZE, SAMPLES_PER_SUBBAND, SHORT_WINDOW_LINES, SUBBANDS } from './constants.js';

const M = SAMPLES_PER_SUBBAND; // 18 coeficientes por subbanda en bloque largo
const HALF = M / 2; // 9

/**
 * Normalizaciones. La IMDCT del decodificador no está normalizada: la cadena MDCT → IMDCT
 * con ventana senoidal tiene ganancia N/4 (9 para 36 muestras, 3 para 12). Estos factores
 * la dejan en 1 para los dos tamaños.
 */
const LONG_GAIN = 1 / 9;
const SHORT_GAIN = 1 / 3;

/**
 * Ventanas de 36 muestras de los bloques largos (normal, inicio y parada).
 * @param {number} type
 * @returns {Float64Array}
 */
function longWindow(type) {
  const w = new Float64Array(2 * M);
  for (let i = 0; i < 2 * M; i++) {
    let v = Math.sin((Math.PI / 36) * (i + 0.5));
    if (type === BLOCK_TYPE.START) {
      if (i >= 18 && i < 24) v = 1;
      else if (i >= 24 && i < 30) v = Math.sin((Math.PI / 12) * (i - 18 + 0.5));
      else if (i >= 30) v = 0;
    } else if (type === BLOCK_TYPE.STOP) {
      if (i < 6) v = 0;
      else if (i < 12) v = Math.sin((Math.PI / 12) * (i - 6 + 0.5));
      else if (i < 18) v = 1;
    }
    w[i] = v;
  }
  return w;
}

/** Índice = block_type; el corto usa su propia ventana. */
const LONG_WINDOWS = [longWindow(BLOCK_TYPE.NORMAL), longWindow(BLOCK_TYPE.START), longWindow(BLOCK_TYPE.NORMAL), longWindow(BLOCK_TYPE.STOP)];

const SHORT_WINDOW = Float64Array.from({ length: 12 }, (_, i) => Math.sin((Math.PI / 12) * (i + 0.5)));

/*
 * DCT-IV de 18 puntos por medio de una FFT compleja de 9 puntos:
 *
 *   X[2k] − i·X[17−2k] = e^(−iπ(k+¼)/18) · FFT₉( (x[2m] + i·x[17−2m]) · e^(−iπm/18) )[k]
 *
 * La FFT de 9 se resuelve como 3 × 3 (Cooley-Tukey): seis DFT de 3 puntos y cuatro giros.
 * Unas 110 multiplicaciones frente a las 324 de la forma directa. La normalización va
 * incluida en los giros finales.
 */
const HALF_TURN = Math.PI / M;
const PRE_COS = Float64Array.from({ length: HALF }, (_, m) => Math.cos(HALF_TURN * m));
const PRE_SIN = Float64Array.from({ length: HALF }, (_, m) => Math.sin(HALF_TURN * m));
const POST_COS = Float64Array.from({ length: HALF }, (_, k) => LONG_GAIN * Math.cos(HALF_TURN * (k + 0.25)));
const POST_SIN = Float64Array.from({ length: HALF }, (_, k) => LONG_GAIN * Math.sin(HALF_TURN * (k + 0.25)));
/** Raíces novenas W9^p = e^(−2πip/9) que usan los giros internos (p = 1, 2, 4). */
const W9_COS = Float64Array.from({ length: 5 }, (_, p) => Math.cos((2 * Math.PI * p) / 9));
const W9_SIN = Float64Array.from({ length: 5 }, (_, p) => Math.sin((2 * Math.PI * p) / 9));
const SQRT3_HALF = Math.sqrt(3) / 2;

/** Memoria de trabajo de la FFT (parte real e imaginaria). */
const RE = new Float64Array(HALF);
const IM = new Float64Array(HALF);
const ARE = new Float64Array(HALF);
const AIM = new Float64Array(HALF);

/**
 * Gira (ARE[i], AIM[i]) por W9^p.
 * @param {number} i
 * @param {number} p
 */
function rotate(i, p) {
  const r = ARE[i];
  const m = AIM[i];
  ARE[i] = r * W9_COS[p] + m * W9_SIN[p];
  AIM[i] = m * W9_COS[p] - r * W9_SIN[p];
}

/**
 * DCT-IV de 18 puntos normalizada: out[o + k] = (1/9)·Σ u[n]·cos(π/18·(n+½)(k+½)).
 * @param {Float64Array} u
 * @param {Float64Array} out
 * @param {number} o
 */
export function dct4Length18(u, out, o) {
  for (let m = 0; m < HALF; m++) {
    const xr = u[2 * m];
    const xi = u[M - 1 - 2 * m];
    RE[m] = xr * PRE_COS[m] + xi * PRE_SIN[m];
    IM[m] = xi * PRE_COS[m] - xr * PRE_SIN[m];
  }
  // DFT de 3 puntos sobre n1 (índices n2, n2+3, n2+6) → ARE/AIM[3·k1 + n2].
  for (let n2 = 0; n2 < 3; n2++) {
    const r0 = RE[n2];
    const i0 = IM[n2];
    const tr = RE[n2 + 3] + RE[n2 + 6];
    const ti = IM[n2 + 3] + IM[n2 + 6];
    const dr = RE[n2 + 3] - RE[n2 + 6];
    const di = IM[n2 + 3] - IM[n2 + 6];
    const mr = r0 - 0.5 * tr;
    const mi = i0 - 0.5 * ti;
    ARE[n2] = r0 + tr;
    AIM[n2] = i0 + ti;
    ARE[3 + n2] = mr + SQRT3_HALF * di;
    AIM[3 + n2] = mi - SQRT3_HALF * dr;
    ARE[6 + n2] = mr - SQRT3_HALF * di;
    AIM[6 + n2] = mi + SQRT3_HALF * dr;
  }
  rotate(4, 1);
  rotate(5, 2);
  rotate(7, 2);
  rotate(8, 4);
  // DFT de 3 puntos sobre n2 → V[k1 + 3·k2] en RE/IM.
  for (let k1 = 0; k1 < 3; k1++) {
    const b = 3 * k1;
    const r0 = ARE[b];
    const i0 = AIM[b];
    const tr = ARE[b + 1] + ARE[b + 2];
    const ti = AIM[b + 1] + AIM[b + 2];
    const dr = ARE[b + 1] - ARE[b + 2];
    const di = AIM[b + 1] - AIM[b + 2];
    const mr = r0 - 0.5 * tr;
    const mi = i0 - 0.5 * ti;
    RE[k1] = r0 + tr;
    IM[k1] = i0 + ti;
    RE[k1 + 3] = mr + SQRT3_HALF * di;
    IM[k1 + 3] = mi - SQRT3_HALF * dr;
    RE[k1 + 6] = mr - SQRT3_HALF * di;
    IM[k1 + 6] = mi + SQRT3_HALF * dr;
  }
  for (let k = 0; k < HALF; k++) {
    const zr = RE[k] * POST_COS[k] + IM[k] * POST_SIN[k];
    const zi = IM[k] * POST_COS[k] - RE[k] * POST_SIN[k];
    out[o + 2 * k] = zr;
    out[o + M - 1 - 2 * k] = -zi;
  }
}

/** MDCT corta 12 → 6 con la normalización incluida (fila = coeficiente). */
const SHORT_COS = (() => {
  const t = new Float64Array(6 * 12);
  for (let m = 0; m < 6; m++) {
    for (let i = 0; i < 12; i++) t[m * 12 + i] = SHORT_GAIN * Math.cos((Math.PI / 24) * (2 * i + 7) * (2 * m + 1));
  }
  return t;
})();

/** Coeficientes de las mariposas de reducción de aliasing (tabla B.9). */
const ALIAS_COEFFICIENTS = [-0.6, -0.535, -0.33, -0.185, -0.095, -0.041, -0.0142, -0.0037];
const CS = Float64Array.from(ALIAS_COEFFICIENTS, (c) => 1 / Math.sqrt(1 + c * c));
const CA = Float64Array.from(ALIAS_COEFFICIENTS, (c) => c / Math.sqrt(1 + c * c));

/**
 * Constantes de la MDCT, exportadas para generar las tablas de la versión WebAssembly
 * (que así usa exactamente los mismos valores).
 */
export const MDCT_TABLES = Object.freeze({
  LONG_WINDOWS,
  SHORT_WINDOW,
  PRE_COS,
  PRE_SIN,
  POST_COS,
  POST_SIN,
  W9_COS,
  W9_SIN,
  SQRT3_HALF,
  SHORT_COS,
  CS,
  CA,
});

/**
 * Parte MDCT del banco de filtros híbrido de Layer III.
 *
 * Bloques largos (normal, inicio, parada): por subbanda toma 36 muestras (18 del gránulo
 * anterior y 18 del actual), aplica la ventana del tipo y pliega el bloque (a, b, c, d) a
 * (-c_r - d, a - b_r): la MDCT queda en una DCT-IV de 18 puntos, que se resuelve con una
 * FFT de 9 puntos. Después aplica las
 * mariposas de reducción de aliasing entre subbandas vecinas.
 *
 * Bloques cortos: tres MDCT de 12 muestras desplazadas 6 posiciones, sin reducción de
 * aliasing. Los coeficientes se escriben directamente en el orden del flujo (banda de
 * factor de escala, ventana, línea), que es el que usan la cuantización y el Huffman.
 */
export class HybridMdct {
  /** @param {Uint16Array} shortBands  Límites de las bandas cortas (14 valores). */
  constructor(shortBands) {
    /** @private */
    this.windowed = new Float64Array(2 * M);
    /** @private */
    this.folded = new Float64Array(M);
    /** @private */
    this.segment = new Float64Array(12);
    /** @private Posición en el flujo de cada coeficiente corto [ventana · 192 + frecuencia]. */
    this.shortPosition = new Uint16Array(3 * SHORT_WINDOW_LINES);
    for (let b = 0; b + 1 < shortBands.length; b++) {
      const lo = shortBands[b];
      const width = shortBands[b + 1] - lo;
      for (let k = 0; k < 3; k++) {
        for (let f = lo; f < lo + width; f++) this.shortPosition[k * SHORT_WINDOW_LINES + f] = 3 * lo + k * width + (f - lo);
      }
    }
  }

  /**
   * @param {Float64Array} prev  Muestras de subbanda del gránulo anterior, [sb * 18 + t].
   * @param {number} prevOffset
   * @param {Float64Array} cur   Muestras de subbanda del gránulo actual, [sb * 18 + t].
   * @param {number} curOffset
   * @param {Float64Array} out   Recibe las 576 líneas de frecuencia del gránulo.
   * @param {number} outOffset
   * @param {number} blockType
   * @param {number} [subbandCount]  Subbandas que se transforman (ver `Lowpass.subbands`).
   *   Las líneas de las demás salen a cero; las que deja pasar el paso bajo no cambian.
   */
  transform(prev, prevOffset, cur, curOffset, out, outOffset, blockType, subbandCount = SUBBANDS) {
    if (blockType === BLOCK_TYPE.SHORT) {
      // En orden de flujo las frecuencias de una subbanda quedan repartidas: se limpia todo.
      if (subbandCount < SUBBANDS) {
        out.fill(0, outOffset, outOffset + GRANULE_SIZE);
      }
      this.transformShort(prev, prevOffset, cur, curOffset, out, outOffset, subbandCount);
    } else {
      this.transformLong(prev, prevOffset, cur, curOffset, out, outOffset, LONG_WINDOWS[blockType], subbandCount);
      out.fill(0, outOffset + subbandCount * M, outOffset + GRANULE_SIZE);
      reduceAliasing(out, outOffset, subbandCount);
    }
  }

  /**
   * @private
   * @param {Float64Array} prev
   * @param {number} prevOffset
   * @param {Float64Array} cur
   * @param {number} curOffset
   * @param {Float64Array} out
   * @param {number} outOffset
   * @param {Float64Array} window
   * @param {number} subbandCount
   */
  transformLong(prev, prevOffset, cur, curOffset, out, outOffset, window, subbandCount) {
    const z = this.windowed;
    const u = this.folded;
    for (let sb = 0; sb < subbandCount; sb++) {
      const p = prevOffset + sb * M;
      const c = curOffset + sb * M;
      for (let n = 0; n < M; n++) {
        z[n] = window[n] * prev[p + n];
        z[n + M] = window[n + M] * cur[c + n];
      }
      for (let n = 0; n < HALF; n++) {
        u[n] = -z[3 * HALF - 1 - n] - z[3 * HALF + n];
        u[n + HALF] = z[n] - z[M - 1 - n];
      }
      dct4Length18(u, out, outOffset + sb * M);
    }
  }

  /**
   * @private
   * @param {Float64Array} prev
   * @param {number} prevOffset
   * @param {Float64Array} cur
   * @param {number} curOffset
   * @param {Float64Array} out
   * @param {number} outOffset
   * @param {number} subbandCount
   */
  transformShort(prev, prevOffset, cur, curOffset, out, outOffset, subbandCount) {
    const x = this.windowed;
    const seg = this.segment;
    const position = this.shortPosition;
    for (let sb = 0; sb < subbandCount; sb++) {
      const p = prevOffset + sb * M;
      const c = curOffset + sb * M;
      for (let n = 0; n < M; n++) {
        x[n] = prev[p + n];
        x[n + M] = cur[c + n];
      }
      for (let k = 0; k < 3; k++) {
        const base = 6 + 6 * k;
        for (let i = 0; i < 12; i++) seg[i] = SHORT_WINDOW[i] * x[base + i];
        for (let m = 0; m < 6; m++) {
          const row = m * 12;
          let s = 0;
          for (let i = 0; i < 12; i++) s += SHORT_COS[row + i] * seg[i];
          out[outOffset + position[k * SHORT_WINDOW_LINES + 6 * sb + m]] = s;
        }
      }
    }
  }
}

/**
 * Mariposas de reducción de aliasing, en el sentido inverso al del decodificador.
 * @param {Float64Array} out
 * @param {number} outOffset
 * @param {number} subbandCount  Solo las fronteras entre subbandas transformadas.
 */
function reduceAliasing(out, outOffset, subbandCount) {
  for (let sb = 0; sb < subbandCount - 1; sb++) {
    const upper = outOffset + sb * M + (M - 1);
    const lower = outOffset + (sb + 1) * M;
    for (let i = 0; i < 8; i++) {
      const bu = out[upper - i];
      const bd = out[lower + i];
      out[upper - i] = bu * CS[i] + bd * CA[i];
      out[lower + i] = bd * CS[i] - bu * CA[i];
    }
  }
}
