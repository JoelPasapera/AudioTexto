// @ts-check
import { dct32 } from './dct32.generated.js';
import { WINDOW_HALF_Q16 } from './filterbank-window.js';

/**
 * Ventana de análisis C[0..511] = D[i] / 32, con D en Q16 (por eso se divide entre 2^21).
 * @returns {Float64Array}
 */
function buildAnalysisWindow() {
  const d = new Float64Array(512);
  for (let i = 0; i <= 256; i++) d[i] = WINDOW_HALF_Q16[i];
  for (let i = 1; i < 256; i++) d[512 - i] = (i & 63) !== 0 ? -WINDOW_HALF_Q16[i] : WINDOW_HALF_Q16[i];
  const c = new Float64Array(512);
  for (let i = 0; i < 512; i++) c[i] = d[i] / 2097152;
  return c;
}

/** Ventana de análisis (exportada para generar las tablas de la versión WebAssembly). */
export const ANALYSIS_WINDOW = buildAnalysisWindow();

/**
 * Banco de filtros polifásico de análisis de MPEG-1 (pseudo-QMF de 32 bandas).
 *
 * Por cada 32 muestras nuevas: ventana de 512 coeficientes sobre el historial, sumas
 * parciales Y[k] = Σ_j C[k + 64j] · X[k + 64j] y matrizado
 * S[i] = Σ_k cos((2i + 1)(k - 16)π / 64) · Y[k].
 *
 * El matrizado se pliega por simetría del coseno a 32 valores y se resuelve como una
 * DCT-III rápida en línea recta (80 multiplicaciones en vez de 2048, sin bucles).
 *
 * El historial es un búfer circular duplicado (1024 posiciones para 512 muestras): cada
 * muestra se escribe dos veces y la ventana se lee siempre como un tramo contiguo, sin
 * aritmética modular en el bucle interno.
 */
export class PolyphaseAnalysis {
  constructor() {
    /** @private */
    this.history = new Float64Array(1024);
    /** @private Posición de X[0], la muestra más reciente. */
    this.head = 0;
    /** @private */
    this.partial = new Float64Array(64);
    /** @private */
    this.folded = new Float64Array(32);
  }

  reset() {
    this.history.fill(0);
    this.head = 0;
  }

  /**
   * Consume 32 muestras (de la más antigua a la más reciente) y produce 32 muestras de subbanda.
   * @param {Float32Array | Float64Array} input
   * @param {number} offset
   * @param {Float64Array} out  Recibe S[0..31] en out[0..31].
   */
  analyze(input, offset, out) {
    const h = this.history;
    let head = this.head;
    for (let i = 0; i < 32; i++) {
      head = (head - 1) & 511;
      const s = input[offset + i];
      h[head] = s;
      h[head + 512] = s;
    }
    this.head = head;

    const c = ANALYSIS_WINDOW;
    const y = this.partial;
    for (let k = 0; k < 64; k++) {
      const b = head + k;
      y[k] =
        c[k] * h[b] +
        c[k + 64] * h[b + 64] +
        c[k + 128] * h[b + 128] +
        c[k + 192] * h[b + 192] +
        c[k + 256] * h[b + 256] +
        c[k + 320] * h[b + 320] +
        c[k + 384] * h[b + 384] +
        c[k + 448] * h[b + 448];
    }

    // cos((2i+1)(k-16)π/64) es par en (k-16) y cambia de signo en (k-16) ↔ 64-(k-16).
    const a = this.folded;
    a[0] = y[16];
    for (let j = 1; j <= 16; j++) a[j] = y[16 + j] + y[16 - j];
    for (let j = 17; j < 32; j++) a[j] = y[16 + j] - y[80 - j];
    dct32(a, out);
  }
}
