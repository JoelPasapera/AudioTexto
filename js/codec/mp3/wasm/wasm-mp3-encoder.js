// @ts-check
import { CONTEXT_AFTER_FRAMES, CONTEXT_BEFORE_FRAMES, SAMPLES_PER_FRAME } from '../mp3-encoder.js';
/** @import { EncoderSpeed, StereoMode } from '../mp3-encoder.js' */

/**
 * Codificador MP3 compilado a WebAssembly (C++ con SIMD de 128 bits, ver wasm/src).
 *
 * Es la misma cadena que Mp3Encoder, traducida a C++: mismas decisiones y mismo flujo, de
 * modo que sus segmentos encajan con los de la versión JS. En float con SIMD codifica unas
 * 2 veces más rápido; la compilación de validación en double coincide byte a byte con JS.
 *
 * Un segmento se codifica entero dentro de WebAssembly: el PCM se escribe en los planos de
 * entrada del módulo (directamente, si quien lo produce escribe en `inputPlanes`) y se
 * llama una sola vez a `mp3_encode_segment`.
 *
 * @typedef {object} WasmEncoderConfig
 * @property {number} sampleRate
 * @property {1 | 2} channels
 * @property {number} bitrateKbps
 * @property {StereoMode} stereoMode
 * @property {EncoderSpeed} speed
 *
 * @typedef {object} EncoderExports
 * @property {WebAssembly.Memory} memory
 * @property {(sampleRate: number, channels: number, bitrateKbps: number, joint: number, fast: number) => number} mp3_configure
 * @property {(samplesPerChannel: number, outputBytes: number) => number} mp3_reserve
 * @property {(channel: number) => number} mp3_input
 * @property {() => number} mp3_output
 * @property {(startFrame: number, frameCount: number, validSamples: number) => number} mp3_encode_segment
 */

/** Frame MP3 más grande posible: 320 kbps a 32 kHz con relleno. */
const MAX_FRAME_BYTES = 1441;
/** Margen al reservar, para no reservar de nuevo por unas pocas muestras más. */
const RESERVE_SLACK = 1.25;

/** Funciones de Math que importa la compilación de validación (en producción no hay importaciones). */
const VALIDATION_IMPORTS = Object.freeze({ env: { pow: Math.pow, log2: Math.log2, log10: Math.log10, cos: Math.cos } });

/**
 * Compila el módulo de producción. Falla (y hay que usar la versión JS) si el navegador no
 * admite SIMD de 128 bits, memoria masiva o conversiones sin trampa.
 * @returns {Promise<WebAssembly.Module>}
 */
export async function compileEncoderModule() {
  const url = new URL('./mp3-encoder.wasm', import.meta.url);
  if (typeof WebAssembly.compileStreaming === 'function') {
    try {
      return await WebAssembly.compileStreaming(fetch(url));
    } catch (error) {
      // Algunos servidores no envían application/wasm: se reintenta con los bytes.
      if (!(error instanceof TypeError)) throw error;
    }
  }
  const response = await fetch(url);
  return WebAssembly.compile(await response.arrayBuffer());
}

export class WasmMp3Encoder {
  /**
   * @param {WebAssembly.Module} module
   * @returns {Promise<WasmMp3Encoder>}
   */
  static async instantiate(module) {
    const needsMath = WebAssembly.Module.imports(module).length > 0;
    const instance = await WebAssembly.instantiate(module, needsMath ? VALIDATION_IMPORTS : {});
    return new WasmMp3Encoder(/** @type {EncoderExports} */ (/** @type {unknown} */ (instance.exports)));
  }

  /** @param {EncoderExports} exports */
  constructor(exports) {
    /** @private @readonly */
    this.exports = exports;
    /** @private */
    this.configKey = '';
    /** @private */
    this.channels = 0;
    /** @private Muestras por canal reservadas en los planos de entrada. */
    this.inputCapacity = 0;
    /** @private */
    this.outputCapacity = 0;
  }

  /**
   * Configura el codificador si cambió algo desde la última vez.
   * @param {WasmEncoderConfig} config
   */
  configure(config) {
    const key = `${config.sampleRate}:${config.channels}:${config.bitrateKbps}:${config.stereoMode}:${config.speed}`;
    if (key === this.configKey) return;
    const result = this.exports.mp3_configure(
      config.sampleRate,
      config.channels,
      config.bitrateKbps,
      config.stereoMode === 'joint' ? 1 : 0,
      config.speed === 'fast' ? 1 : 0,
    );
    if (result !== 0) throw new RangeError(`Configuración no válida para MPEG-1 Layer III (${key}).`);
    this.configKey = key;
    this.channels = config.channels;
  }

  /**
   * Planos de entrada del módulo con sitio para `samples` muestras por canal, para escribir
   * en ellos el PCM del próximo segmento. Las vistas dejan de valer si la memoria crece:
   * hay que pedirlas de nuevo antes de cada segmento.
   * @param {number} samples
   * @returns {Float32Array[]}
   */
  inputPlanes(samples) {
    this.reserve(samples);
    const buffer = this.exports.memory.buffer;
    const planes = [];
    for (let c = 0; c < this.channels; c++) {
      planes.push(new Float32Array(buffer, this.exports.mp3_input(c), samples));
    }
    return planes;
  }

  /**
   * Codifica el segmento que ya está en los planos de entrada: CONTEXT_BEFORE_FRAMES frames
   * de contexto, `frameCount` frames y CONTEXT_AFTER_FRAMES de anticipación. El módulo sanea
   * antes las muestras válidas con la misma regla que pcm-guard.js (NaN a 0, recorte a ±2).
   * @param {number} startFrame  Índice global del primer frame codificado.
   * @param {number} frameCount
   * @param {number} validSamples  Muestras válidas por canal en los planos.
   * @returns {Uint8Array<ArrayBuffer>} Una copia propia (transferible) de los bytes MP3.
   */
  encodeInput(startFrame, frameCount, validSamples) {
    this.reserve(segmentSamples(frameCount), frameCount);
    const length = this.exports.mp3_encode_segment(startFrame, frameCount, validSamples);
    if (length < 0) throw new Error(`El codificador WebAssembly falló (código ${length}).`);
    return new Uint8Array(this.exports.memory.buffer, this.exports.mp3_output(), length).slice();
  }

  /**
   * Copia el PCM a los planos de entrada y codifica el segmento (lo saneado es la copia: los
   * planos recibidos no cambian). Misma operación que `Mp3Encoder.encodeSegment`.
   * @param {ReadonlyArray<Float32Array>} planes  Un plano por canal, con el contexto.
   * @param {number} startFrame
   * @param {number} frameCount
   * @returns {Uint8Array<ArrayBuffer>}
   */
  encodeSegment(planes, startFrame, frameCount) {
    const samples = segmentSamples(frameCount);
    const inputs = this.inputPlanes(samples);
    const valid = Math.min(samples, planes[0].length);
    for (let c = 0; c < this.channels; c++) {
      inputs[c].set(planes[c].subarray(0, valid));
      if (valid < samples) inputs[c].fill(0, valid);
    }
    return this.encodeInput(startFrame, frameCount, samples);
  }

  /**
   * @private
   * @param {number} samples
   * @param {number} [frameCount]
   */
  reserve(samples, frameCount = Math.ceil(samples / SAMPLES_PER_FRAME)) {
    const outputBytes = (frameCount + 1) * MAX_FRAME_BYTES;
    if (samples <= this.inputCapacity && outputBytes <= this.outputCapacity) return;
    const inputCapacity = Math.max(this.inputCapacity, Math.ceil(samples * RESERVE_SLACK));
    const outputCapacity = Math.max(this.outputCapacity, Math.ceil(outputBytes * RESERVE_SLACK));
    if (this.exports.mp3_reserve(inputCapacity, outputCapacity) !== 0) {
      throw new Error('Sin memoria para el codificador WebAssembly.');
    }
    this.inputCapacity = inputCapacity;
    this.outputCapacity = outputCapacity;
  }
}

/**
 * Muestras por canal de un segmento con su contexto.
 * @param {number} frameCount
 * @returns {number}
 */
export function segmentSamples(frameCount) {
  return (CONTEXT_BEFORE_FRAMES + frameCount + CONTEXT_AFTER_FRAMES) * SAMPLES_PER_FRAME;
}
