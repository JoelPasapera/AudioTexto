// @ts-check
import { IMA_QT_CHANNEL_BYTES, IMA_QT_FRAMES, IMA_WAV_GROUPS } from './adpcm-format.js';
import { IMA_INDEX_TABLES, IMA_MAX_STEP_INDEX, IMA_STEP_TABLE } from './adpcm-tables.js';

/**
 * ADPCM IMA: decodificación de un bloque, en sus dos disposiciones.
 *
 * - WAV (WAVE_FORMAT_IMA_ADPCM): por canal, una cabecera de 4 bytes (primera muestra e
 *   índice de paso) y después palabras de 4 bytes de cada canal, entrelazadas; dentro de
 *   cada palabra, los códigos van del bit menos significativo al más. Con 4 bits la palabra
 *   son 8 muestras; las variantes de 2, 3 y 5 bits agrupan varias palabras.
 * - Apple («ima4»): cada canal, 34 bytes: cabecera de 16 bits big-endian (los 9 bits altos
 *   de la muestra y el índice de paso) y 64 códigos, nibble bajo primero. El estado sigue de
 *   un bloque al siguiente si la cabecera coincide con él (como en el decodificador de Apple).
 *
 * La reconstrucción reproduce la de FFmpeg bit a bit en cada variante: en WAV calcula la
 * diferencia con una multiplicación, ((2·código + 1)·paso) >> bits; en Apple, con la serie
 * de desplazamientos del algoritmo de referencia, que redondea distinto. La diferencia
 * entre las dos es de unas pocas unidades de 16 bits, inaudible, pero así cada archivo se
 * decodifica como lo hace la referencia de su formato.
 *
 * Rendimiento: el paso y el índice siguiente solo dependen del índice actual y del código,
 * así que se precalculan en tablas de 89 × 2^bits entradas (unos KiB, caben en la caché L1).
 * Cada muestra queda en dos lecturas de tabla, una suma y una saturación, sin ramas que
 * dependan del código (los códigos de ADPCM son casi ruido: una rama por bit fallaría la
 * predicción la mitad de las veces).
 */

const SCALE = 1 / 32768;

/**
 * Tablas de un tamaño de código: diferencia con signo y fila siguiente para cada fila (el
 * índice de paso multiplicado por 2^bits, para no multiplicar en el bucle) y código.
 * @typedef {object} StepTables
 * @property {Int32Array} diff
 * @property {Int32Array} next
 */

/**
 * @param {number} bits
 * @param {(delta: number, step: number) => number} magnitude  Diferencia sin signo de un código.
 * @returns {StepTables}
 */
function buildTables(bits, magnitude) {
  const codes = 1 << bits;
  const signBit = codes >> 1;
  const indexTable = IMA_INDEX_TABLES[bits];
  const diff = new Int32Array((IMA_MAX_STEP_INDEX + 1) * codes);
  const next = new Int32Array((IMA_MAX_STEP_INDEX + 1) * codes);
  for (let index = 0; index <= IMA_MAX_STEP_INDEX; index++) {
    const step = IMA_STEP_TABLE[index];
    for (let code = 0; code < codes; code++) {
      const value = magnitude(code & (signBit - 1), step);
      diff[index * codes + code] = (code & signBit) !== 0 ? -value : value;
      const following = Math.min(IMA_MAX_STEP_INDEX, Math.max(0, index + indexTable[code]));
      next[index * codes + code] = following * codes;
    }
  }
  return { diff, next };
}

/** @type {Map<number, StepTables>} Tablas de WAV por bits de código, creadas al usarlas. */
const wavTables = new Map();

/**
 * Tablas de IMA de WAV: diferencia ((2·magnitud + 1)·paso) >> (bits − 1), como FFmpeg.
 * @param {number} bits
 * @returns {StepTables}
 */
function wavTablesFor(bits) {
  let tables = wavTables.get(bits);
  if (tables === undefined) {
    const shift = bits - 1;
    tables = buildTables(bits, (delta, step) => ((2 * delta + 1) * step) >> shift);
    wavTables.set(bits, tables);
  }
  return tables;
}

/** Tablas de «ima4»: diferencia con los desplazamientos del algoritmo de referencia. */
const QT_TABLES = buildTables(4, (delta, step) => {
  let diff = step >> 3;
  if ((delta & 4) !== 0) diff += step;
  if ((delta & 2) !== 0) diff += step >> 1;
  if ((delta & 1) !== 0) diff += step >> 2;
  return diff;
});

/** Estado de un canal: la última muestra y el índice de paso. */
class ImaChannel {
  constructor() {
    this.predictor = 0;
    this.index = 0;
  }
}

/**
 * @param {number} index
 * @returns {number}  El índice dentro de la tabla (un archivo dañado puede traer otro).
 */
function clampIndex(index) {
  return index > IMA_MAX_STEP_INDEX ? IMA_MAX_STEP_INDEX : index;
}

/**
 * Decodifica `count` códigos de 4 bits seguidos (dos por byte, el nibble bajo primero) de
 * un canal, desde el byte `p`, en `plane[at…]`.
 * @param {StepTables} tables
 * @param {ImaChannel} state
 * @param {Uint8Array} bytes
 * @param {number} p
 * @param {number} count  Par.
 * @param {Float32Array} plane
 * @param {number} at
 */
function decodeNibbles(tables, state, bytes, p, count, plane, at) {
  const { diff, next } = tables;
  let sample = state.predictor;
  let row = state.index << 4;
  for (let i = at, end = at + count; i < end; i += 2) {
    const byte = bytes[p++];
    let k = row + (byte & 15);
    sample += diff[k];
    sample = sample > 32767 ? 32767 : sample < -32768 ? -32768 : sample;
    row = next[k];
    plane[i] = sample * SCALE;
    k = row + (byte >> 4);
    sample += diff[k];
    sample = sample > 32767 ? 32767 : sample < -32768 ? -32768 : sample;
    row = next[k];
    plane[i + 1] = sample * SCALE;
  }
  state.predictor = sample;
  state.index = row >> 4;
}

/** Decodificador de bloques IMA de WAV. */
export class ImaWavBlockDecoder {
  /**
   * @param {number} channels
   * @param {number} bits  2, 3, 4 o 5.
   */
  constructor(channels, bits) {
    /** @private @readonly */
    this.channels = channels;
    /** @private @readonly */
    this.bits = bits;
    /** @private @readonly */
    this.group = IMA_WAV_GROUPS[bits];
    /** @private @readonly */
    this.tables = wavTablesFor(bits);
    /** @private @readonly @type {ImaChannel[]} */
    this.state = Array.from({ length: channels }, () => new ImaChannel());
  }

  /**
   * Decodifica un bloque en `planes`, desde la posición `at`.
   * @param {Uint8Array} bytes
   * @param {number} offset
   * @param {number} frames  Frames que da el bloque (ver adpcmFramesIn); al menos 1.
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} at
   */
  decode(bytes, offset, frames, planes, at) {
    const channels = this.channels;
    for (let c = 0; c < channels; c++) {
      const state = this.state[c];
      const h = offset + 4 * c;
      state.predictor = ((bytes[h] | (bytes[h + 1] << 8)) << 16) >> 16;
      // El byte siguiente al índice está reservado (0); FFmpeg rechaza el bloque si no lo es.
      state.index = clampIndex(bytes[h + 2]);
      planes[c][at] = state.predictor * SCALE;
    }
    const groups = (frames - 1) / this.group.samples;
    const data = offset + 4 * channels;
    if (this.bits !== 4) {
      this.decodeOtherBits(bytes, data, groups, planes, at);
      return;
    }
    // Cada grupo: una palabra (8 códigos) de cada canal.
    for (let g = 0; g < groups; g++) {
      for (let c = 0; c < channels; c++) {
        decodeNibbles(this.tables, this.state[c], bytes, data + (g * channels + c) * 4, 8, planes[c], at + 1 + g * 8);
      }
    }
  }

  /**
   * Variantes de 2, 3 y 5 bits: cada grupo de un canal son `group.bytes` bytes repartidos en
   * palabras de 4 entrelazadas con las de los demás canales, leídos como una tira de bits.
   * @private
   * @param {Uint8Array} bytes
   * @param {number} data  Primer byte tras las cabeceras.
   * @param {number} groups
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} at
   */
  decodeOtherBits(bytes, data, groups, planes, at) {
    const { channels, bits } = this;
    const { diff, next } = this.tables;
    const { bytes: groupBytes, samples: groupSamples } = this.group;
    const mask = (1 << bits) - 1;
    const wordStride = 4 * channels;
    for (let g = 0; g < groups; g++) {
      const groupStart = data + g * groupBytes * channels;
      for (let c = 0; c < channels; c++) {
        const state = this.state[c];
        const plane = planes[c];
        const base = groupStart + 4 * c;
        let sample = state.predictor;
        let row = state.index << bits;
        let accumulator = 0;
        let available = 0;
        let j = 0;
        for (let i = at + 1 + g * groupSamples, end = i + groupSamples; i < end; i++) {
          while (available < bits) {
            accumulator |= bytes[base + (j & 3) + (j >> 2) * wordStride] << available;
            available += 8;
            j++;
          }
          const k = row + (accumulator & mask);
          accumulator >>>= bits;
          available -= bits;
          sample += diff[k];
          sample = sample > 32767 ? 32767 : sample < -32768 ? -32768 : sample;
          row = next[k];
          plane[i] = sample * SCALE;
        }
        state.predictor = sample;
        state.index = row >> bits;
      }
    }
  }
}

/** Decodificador de bloques «ima4» de Apple, con el estado que pasa de un bloque al siguiente. */
export class ImaQtBlockDecoder {
  /** @param {number} channels */
  constructor(channels) {
    /** @private @readonly */
    this.channels = channels;
    /** @private @readonly @type {ImaChannel[]} */
    this.state = Array.from({ length: channels }, () => new ImaChannel());
  }

  /**
   * Decodifica un bloque completo (IMA_QT_FRAMES frames) en `planes`, desde `at`.
   * @param {Uint8Array} bytes
   * @param {number} offset
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} at
   */
  decode(bytes, offset, planes, at) {
    for (let c = 0; c < this.channels; c++) {
      const state = this.state[c];
      const start = offset + c * IMA_QT_CHANNEL_BYTES;
      const header = (((bytes[start] << 8) | bytes[start + 1]) << 16) >> 16;
      const index = header & 0x7f;
      const predictor = header & ~0x7f;
      // La cabecera solo guarda los 9 bits altos de la muestra: si el índice coincide y la
      // muestra está a menos de 128 de la que lleva el decodificador, se sigue con la suya.
      if (state.index !== index || Math.abs(predictor - state.predictor) > 0x7f) {
        state.index = index;
        state.predictor = predictor;
      }
      state.index = clampIndex(state.index);
      decodeNibbles(QT_TABLES, state, bytes, start + 2, IMA_QT_FRAMES, planes[c], at);
    }
  }
}
