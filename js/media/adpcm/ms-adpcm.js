// @ts-check
import { MS_ADAPTATION_TABLE, MS_MAX_DELTA, MS_MIN_DELTA } from './adpcm-tables.js';

/**
 * ADPCM de Microsoft (WAVE_FORMAT_ADPCM): decodificación de un bloque.
 *
 * Cada bloque empieza, por canal, con el índice del par de coeficientes de predicción, el
 * paso inicial y las dos primeras muestras (en orden inverso); después vienen los códigos de
 * 4 bits, primero el nibble alto. En estéreo cada byte lleva un código de cada canal; con
 * más de dos canales (extensión de FFmpeg) cada canal va entero tras otro.
 *
 * La aritmética reproduce la de FFmpeg bit a bit: predicción con división truncada, paso
 * mínimo de 16 y el mismo tope de paso. Los coeficientes van en 1/256 (FFmpeg guarda los
 * estándar divididos por 4 y divide por 64: la misma cuenta).
 *
 * Rendimiento: cada canal se decodifica en un bucle con su estado en variables locales, en
 * aritmética entera de 32 bits: el signo del código sale de una tabla y la división truncada,
 * de un desplazamiento con corrección para los negativos, sin ramas que dependan del código.
 */

const SCALE = 1 / 32768;
/** Valor con signo de cada código de 4 bits (complemento a dos). */
const SIGNED_CODE = Int32Array.from({ length: 16 }, (_, code) => (code >= 8 ? code - 16 : code));

/** Estado de un canal: coeficientes, paso y las dos últimas muestras. */
class MsChannel {
  constructor() {
    this.c1 = 0;
    this.c2 = 0;
    this.delta = 0;
    this.s1 = 0;
    this.s2 = 0;
  }
}

/**
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {number}  Entero de 16 bits con signo, little-endian.
 */
function int16le(bytes, at) {
  return ((bytes[at] | (bytes[at + 1] << 8)) << 16) >> 16;
}

/**
 * Decodifica `count` códigos de un canal desde el byte `p`.
 * @param {MsChannel} state
 * @param {Uint8Array} bytes
 * @param {number} p
 * @param {number} count
 * @param {number} codesPerByte  2 (mono y más de dos canales: nibble alto y bajo) o 1 (estéreo).
 * @param {number} shift  Con un código por byte, 4 para el canal izquierdo y 0 para el derecho.
 * @param {Float32Array} plane
 * @param {number} at
 */
function decodeCodes(state, bytes, p, count, codesPerByte, shift, plane, at) {
  const { c1, c2 } = state;
  let { s1, s2, delta } = state;
  for (let n = 0; n < count; n++) {
    const code = codesPerByte === 1 ? (bytes[p + n] >> shift) & 15 : (bytes[p + (n >> 1)] >> ((~n & 1) << 2)) & 15;
    // División entera por 256 truncada hacia cero, como en C (los negativos se redondean
    // hacia arriba sumando 255 antes de desplazar). No desborda: ver MS_MAX_COEFFICIENT.
    const weighted = (Math.imul(s1, c1) + Math.imul(s2, c2)) | 0;
    let predictor = (weighted + ((weighted >> 31) & 255)) >> 8;
    predictor += SIGNED_CODE[code] * delta;
    s2 = s1;
    s1 = predictor > 32767 ? 32767 : predictor < -32768 ? -32768 : predictor;
    delta = (MS_ADAPTATION_TABLE[code] * delta) >> 8;
    delta = delta < MS_MIN_DELTA ? MS_MIN_DELTA : delta > MS_MAX_DELTA ? MS_MAX_DELTA : delta;
    plane[at + n] = s1 * SCALE;
  }
  state.s1 = s1;
  state.s2 = s2;
  state.delta = delta;
}

/**
 * Decodificador de bloques de un archivo (guarda el estado de cada canal para no crearlo
 * en cada bloque).
 */
export class MsAdpcmBlockDecoder {
  /**
   * @param {number} channels
   * @param {Int16Array} coefficients  Pares [c1, c2…] en 1/256.
   */
  constructor(channels, coefficients) {
    /** @private @readonly */
    this.channels = channels;
    /** @private @readonly */
    this.coefficients = coefficients;
    /** @private @readonly @type {MsChannel[]} */
    this.state = Array.from({ length: channels }, () => new MsChannel());
  }

  /**
   * Decodifica un bloque (completo o truncado) en `planes`, desde la posición `at`.
   * @param {Uint8Array} bytes
   * @param {number} offset  Primer byte del bloque.
   * @param {number} frames  Frames que da el bloque (ver adpcmFramesIn); al menos 2.
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} at
   */
  decode(bytes, offset, frames, planes, at) {
    const channels = this.channels;
    if (channels > 2) {
      this.decodePlanar(bytes, offset, frames, planes, at);
      return;
    }
    // Cabecera: índices de predicción, pasos, primeras muestras y segundas, canal a canal.
    for (let c = 0; c < channels; c++) {
      const state = this.state[c];
      if (!this.load(state, bytes[offset + c], int16le(bytes, offset + channels + 2 * c))) {
        fillSilence(planes, at, frames);
        return;
      }
      state.s1 = int16le(bytes, offset + 3 * channels + 2 * c);
      state.s2 = int16le(bytes, offset + 5 * channels + 2 * c);
      planes[c][at] = state.s2 * SCALE;
      planes[c][at + 1] = state.s1 * SCALE;
    }
    const data = offset + 7 * channels;
    if (channels === 2) {
      // Cada byte: el código del canal izquierdo (nibble alto) y el del derecho.
      decodeCodes(this.state[0], bytes, data, frames - 2, 1, 4, planes[0], at + 2);
      decodeCodes(this.state[1], bytes, data, frames - 2, 1, 0, planes[1], at + 2);
    } else {
      decodeCodes(this.state[0], bytes, data, frames - 2, 2, 0, planes[0], at + 2);
    }
  }

  /**
   * Más de dos canales: cada uno con su cabecera y sus códigos seguidos.
   * @private
   * @param {Uint8Array} bytes
   * @param {number} offset
   * @param {number} frames
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} at
   */
  decodePlanar(bytes, offset, frames, planes, at) {
    const codes = (frames - 2) & ~1;
    const perChannel = 7 + codes / 2;
    for (let c = 0; c < this.channels; c++) {
      const state = this.state[c];
      const start = offset + c * perChannel;
      if (!this.load(state, bytes[start], int16le(bytes, start + 1))) {
        fillSilence(planes, at, frames);
        return;
      }
      state.s1 = int16le(bytes, start + 3);
      state.s2 = int16le(bytes, start + 5);
      const plane = planes[c];
      plane[at] = state.s2 * SCALE;
      plane[at + 1] = state.s1 * SCALE;
      decodeCodes(state, bytes, start + 7, codes, 2, 0, plane, at + 2);
    }
  }

  /**
   * Carga coeficientes y paso iniciales de un canal.
   * @private
   * @param {MsChannel} state
   * @param {number} predictor  Índice del par de coeficientes.
   * @param {number} delta
   * @returns {boolean}  false si el índice no existe (bloque dañado).
   */
  load(state, predictor, delta) {
    const pair = predictor * 2;
    if (pair + 1 >= this.coefficients.length) return false;
    state.c1 = this.coefficients[pair];
    state.c2 = this.coefficients[pair + 1];
    state.delta = delta;
    return true;
  }
}

/**
 * Un bloque dañado (índice de predicción inexistente) se entrega como silencio: así no se
 * pierde la sincronía con el resto del audio.
 * @param {ReadonlyArray<Float32Array>} planes
 * @param {number} at
 * @param {number} frames
 */
function fillSilence(planes, at, frames) {
  for (const plane of planes) plane.fill(0, at, at + frames);
}
