// @ts-check
import { CONTEXT_AFTER_FRAMES, CONTEXT_BEFORE_FRAMES, SAMPLES_PER_FRAME } from '../codec/mp3/mp3-encoder.js';
/** @import { RateMap } from '../dsp/resampling-kernel.js' */
/** @import { SegmentSchedule } from './segment-schedule.js' */

/** Frames de más que puede llevar el último segmento respecto al mayor de los normales. */
const LAST_SEGMENT_SLACK = 4;
/**
 * Hueco tras el final de un segmento para escrituras que lo cruzan: una escritura de hasta
 * tantas muestras nunca obliga a agrandar los planos (si es mayor, crecen).
 */
export const MAX_WRITE_FRAMES = 16384;

/**
 * Segmento listo para codificar de forma independiente.
 *
 * Abarca en la salida, además de sus `frameCount` frames, el contexto que necesita el
 * codificador: CONTEXT_BEFORE_FRAMES frames antes (o silencio) y CONTEXT_AFTER_FRAMES
 * después (o silencio). `planes` trae la entrada (en su propia frecuencia) que usan esas
 * salidas, con ceros donde el flujo no tiene muestras. Sin cambio de frecuencia, entrada y
 * salida coinciden muestra a muestra. Los planos pueden ser más largos que `inputLength`.
 *
 * @typedef {object} PcmSegment
 * @property {number} index
 * @property {number} startFrame  Índice global del primer frame codificado.
 * @property {number} frameCount
 * @property {Float32Array[]} planes
 * @property {number} inputStart  Muestra absoluta de entrada en `planes[c][0]`.
 * @property {number} inputLength  Muestras válidas en `planes`.
 * @property {number} outputStart  Muestra absoluta de salida donde empieza el contexto previo.
 * @property {number} outputLength  Muestras de salida del flujo completo (Infinity si aún no se conoce).
 */

/**
 * Segmento en construcción: sus planos reciben la entrada según llega.
 * @typedef {object} OpenSegment
 * @property {number} startFrame
 * @property {number} frameCount
 * @property {number} inputStart
 * @property {number} inputEnd
 * @property {number} outputStart
 * @property {Float32Array[]} planes
 */

/**
 * Corta el flujo de PCM en segmentos alineados a frames MP3 para codificarlos en paralelo.
 *
 * Trabaja en frames de salida, pero guarda la entrada en su frecuencia original: cada
 * segmento lleva el tramo de entrada que sus salidas necesitan, incluido el margen del
 * filtro de remuestreo, y el worker lo remuestrea y lo codifica. El reparto en segmentos es
 * el mismo que si se cortara la salida ya remuestreada, así que el MP3 no cambia. El tamaño
 * de cada uno lo decide `schedule`; el último incluye un frame de vaciado.
 *
 * La entrada se escribe una sola vez, directamente en los planos del segmento abierto
 * (`writable` + `commit`, o `push` copiando): al completarse, solo el solape con el
 * siguiente (el contexto) se copia a los planos de este. Los planos viajan transferidos a
 * los workers y vuelven con `recycle`.
 */
export class Segmenter {
  /**
   * @param {object} options
   * @param {number} options.channels
   * @param {SegmentSchedule} options.schedule
   * @param {RateMap} options.rateMap
   * @param {(segment: PcmSegment) => void} options.onSegment
   */
  constructor({ channels, schedule, rateMap, onSegment }) {
    /** @readonly */
    this.channels = channels;
    /** @private @readonly */
    this.schedule = schedule;
    /** @private @readonly */
    this.rateMap = rateMap;
    /** @private @readonly */
    this.onSegment = onSegment;
    const span = (CONTEXT_BEFORE_FRAMES + schedule.maxFrames + LAST_SEGMENT_SLACK + CONTEXT_AFTER_FRAMES) * SAMPLES_PER_FRAME;
    /** @private Tamaño de los planos reutilizables: el segmento mayor más el hueco de escritura. */
    this.planeCapacity = rateMap.inputEnd(span) - rateMap.inputStart(0) + 2 + MAX_WRITE_FRAMES;
    /** @private @type {Float32Array[][]} */
    this.spare = [];
    /** @private @type {OpenSegment | null} */
    this.open = null;
    /** @private */
    this.index = 0;
    /** Muestras de entrada recibidas por canal. */
    this.inputSamples = 0;
    /** Frames entregados a codificar (incluido el de vaciado). */
    this.totalFrames = 0;
  }

  /** Muestras de salida que corresponden a la entrada recibida. */
  get outputSamples() {
    return this.rateMap.outputLength(this.inputSamples);
  }

  /** Segmentos entregados hasta ahora. */
  get segmentCount() {
    return this.index;
  }

  /**
   * Vistas donde escribir las próximas `frames` muestras de cada canal. Valen hasta el
   * siguiente `commit`, que las confirma.
   * @param {number} frames
   * @returns {Float32Array[]}
   */
  writable(frames) {
    const open = this.openSegment();
    const at = this.inputSamples - open.inputStart;
    if (at + frames > open.planes[0].length) this.grow(open, at + frames);
    const views = [];
    for (let c = 0; c < this.channels; c++) views.push(open.planes[c].subarray(at, at + frames));
    return views;
  }

  /**
   * Confirma las `frames` muestras escritas en las vistas de `writable` y envía los
   * segmentos que ya tienen toda su entrada.
   * @param {number} frames
   */
  commit(frames) {
    this.inputSamples += frames;
    let open = this.openSegment();
    while (open.inputEnd <= this.inputSamples) {
      this.close(open, Number.POSITIVE_INFINITY);
      open = this.openSegment();
    }
  }

  /**
   * Copia `frames` muestras de cada plano, en bloques que caben en el hueco de escritura
   * (un bloque enorme obligaría a copiar varias veces lo que pasa de un segmento a otro).
   * @param {ReadonlyArray<Float32Array>} planes
   * @param {number} frames
   */
  push(planes, frames) {
    for (let at = 0; at < frames; ) {
      const count = Math.min(MAX_WRITE_FRAMES, frames - at);
      const views = this.writable(count);
      for (let c = 0; c < this.channels; c++) views[c].set(planes[c].subarray(at, at + count));
      this.commit(count);
      at += count;
    }
  }

  /** Envía lo que queda: segmentos normales mientras quepan con su anticipación y uno final con el frame de vaciado. */
  finish() {
    const outputLength = this.outputSamples;
    let open = this.openSegment();
    while ((open.startFrame + open.frameCount + CONTEXT_AFTER_FRAMES) * SAMPLES_PER_FRAME <= outputLength) {
      this.close(open, outputLength);
      open = this.openSegment();
    }
    const totalFrames = Math.ceil(outputLength / SAMPLES_PER_FRAME) + 1;
    this.resize(open, totalFrames - open.startFrame);
    this.close(open, outputLength, true);
  }

  /**
   * Devuelve los planos de un segmento ya codificado.
   * @param {Float32Array[]} planes
   */
  recycle(planes) {
    if (planes.length === this.channels && planes[0].length === this.planeCapacity) this.spare.push(planes);
  }

  /**
   * El segmento abierto; si no hay, abre el siguiente con su tamaño según el calendario.
   * @private
   * @returns {OpenSegment}
   */
  openSegment() {
    if (this.open !== null) return this.open;
    const startFrame = this.totalFrames;
    const frameCount = this.schedule.framesAt(this.index, startFrame);
    const outputStart = (startFrame - CONTEXT_BEFORE_FRAMES) * SAMPLES_PER_FRAME;
    const inputStart = this.rateMap.inputStart(outputStart);
    const planes = this.acquire();
    // La entrada anterior al flujo es silencio. La que ya llegó la copia `close` del segmento anterior.
    const silence = Math.min(Math.max(0, -inputStart), planes[0].length);
    for (let c = 0; c < this.channels; c++) planes[c].fill(0, 0, silence);
    /** @type {OpenSegment} */
    const open = { startFrame, frameCount, inputStart, inputEnd: 0, outputStart, planes };
    this.resize(open, frameCount);
    this.open = open;
    return open;
  }

  /**
   * Fija los frames de un segmento abierto (el último puede cambiar al conocer el final).
   * @private
   * @param {OpenSegment} open
   * @param {number} frameCount
   */
  resize(open, frameCount) {
    open.frameCount = frameCount;
    open.inputEnd = this.rateMap.inputEnd((open.startFrame + frameCount + CONTEXT_AFTER_FRAMES) * SAMPLES_PER_FRAME);
    const length = open.inputEnd - open.inputStart;
    if (length > open.planes[0].length) this.grow(open, length);
  }

  /**
   * Envía el segmento abierto. Si no es el último, antes abre el siguiente y le copia la
   * entrada que comparten (contexto y margen del filtro) y la que ya llegó para él.
   * @private
   * @param {OpenSegment} open
   * @param {number} outputLength
   * @param {boolean} [last]
   */
  close(open, outputLength, last = false) {
    const inputLength = open.inputEnd - open.inputStart;
    const written = Math.max(0, this.inputSamples - open.inputStart);
    // Tras el final del flujo, silencio.
    if (written < inputLength) {
      for (let c = 0; c < this.channels; c++) open.planes[c].fill(0, written, inputLength);
    }
    this.open = null;
    this.totalFrames = open.startFrame + open.frameCount;
    this.index++;
    if (!last) this.carryOver(open);
    this.onSegment({
      index: this.index - 1,
      startFrame: open.startFrame,
      frameCount: open.frameCount,
      planes: open.planes,
      inputStart: open.inputStart,
      inputLength,
      outputStart: open.outputStart,
      outputLength,
    });
  }

  /**
   * Abre el segmento siguiente a `closed` y le copia la entrada recibida que le toca.
   * @private
   * @param {OpenSegment} closed
   */
  carryOver(closed) {
    const next = this.openSegment();
    const from = Math.max(next.inputStart, closed.inputStart, 0);
    const to = this.inputSamples;
    if (to <= from) return;
    if (to - next.inputStart > next.planes[0].length) this.grow(next, to - next.inputStart);
    for (let c = 0; c < this.channels; c++) {
      next.planes[c].set(closed.planes[c].subarray(from - closed.inputStart, to - closed.inputStart), from - next.inputStart);
    }
  }

  /**
   * Agranda los planos de un segmento conservando lo escrito (caso raro: una escritura
   * mayor que el hueco previsto). Los planos agrandados no se reutilizan.
   * @private
   * @param {OpenSegment} open
   * @param {number} needed
   */
  grow(open, needed) {
    const keep = Math.max(0, Math.min(this.inputSamples - open.inputStart, open.planes[0].length));
    open.planes = open.planes.map((old) => {
      const grown = new Float32Array(Math.max(needed, old.length * 2));
      grown.set(old.subarray(0, keep));
      return grown;
    });
  }

  /**
   * @private
   * @returns {Float32Array[]}
   */
  acquire() {
    return this.spare.pop() ?? Array.from({ length: this.channels }, () => new Float32Array(this.planeCapacity));
  }
}
