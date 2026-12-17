// @ts-check
import { copyAudioData } from './audio-data-copy.js';
/** @import { SampleBatch } from '../../media/audio-track.js' */
/** @import { AudioDataLike, Backpressure, ChunkFactory, DecoderFactory, PcmSink } from './decoding-types.js' */

/** Paquetes en la cola del decodificador a partir de los cuales se deja de alimentarlo. */
const MAX_DECODE_QUEUE = 48;
/**
 * Al llenarse la cola se espera a que baje hasta aquí y se rellena de una vez: despertar
 * por cada paquete decodificado cuesta más que el propio paquete.
 */
const RESUME_DECODE_QUEUE = 16;
/** Capacidad inicial de los planos de trabajo (crece si llega un bloque mayor). */
const INITIAL_PLANE_FRAMES = 4096;

/**
 * @typedef {object} SequentialDecoderOptions
 * @property {AudioDecoderConfig} config
 * @property {DecoderFactory} createDecoder
 * @property {ChunkFactory} createChunk
 * @property {PcmSink} sink
 * @property {Backpressure} backpressure
 * @property {(bytePosition: number) => void} onProgress
 * @property {number} [skipFrames]  Muestras iniciales que no se entregan porque ya se
 *   entregaron antes (al retomar de corrido tras abandonar la decodificación en paralelo).
 */

/**
 * Decodificación de corrido con un solo AudioDecoder.
 *
 * Contrapresión en dos niveles, comprobada tras cada paquete: no alimenta al decodificador
 * si su cola llega a MAX_DECODE_QUEUE (y entonces espera a que baje a RESUME_DECODE_QUEUE),
 * y no sigue si los codificadores van atrasados. Así la memoria queda acotada aunque el
 * video pese varios GB.
 *
 * Cada salida se copia directamente en los planos del segmento de destino (`writable` +
 * `commit` del destino), sin búferes intermedios.
 */
export class SequentialDecoder {
  /** @param {SequentialDecoderOptions} options */
  constructor(options) {
    /** @private @readonly */
    this.options = options;
    /** @private */
    this.pulse = options.backpressure.pulse;
    /** @private */
    this.skipFrames = options.skipFrames ?? 0;
    /** @private @type {Float32Array[]} */
    this.planes = [];
    /** @private */
    this.channels = 0;
    /** @private @type {unknown} */
    this.failure = null;
  }

  /**
   * @param {AsyncIterable<SampleBatch>} batches
   * @returns {Promise<void>}
   */
  async run(batches) {
    const { createDecoder, createChunk, config, onProgress } = this.options;
    const decoder = createDecoder({
      output: (data) => this.receive(data),
      error: (error) => this.fail(error),
    });
    decoder.ondequeue = () => {
      if (decoder.decodeQueueSize <= RESUME_DECODE_QUEUE) this.pulse.notify();
    };
    decoder.configure(config);

    let position = 0;
    for await (const batch of batches) {
      if (this.failure !== null) break;
      const count = batch.sizes.length;
      for (let i = 0; i < count && this.failure === null; i++) {
        const start = batch.offsets[i];
        decoder.decode(createChunk(batch.timestamps[i], batch.data.subarray(start, start + batch.sizes[i])));
        if (this.mustWait(decoder.decodeQueueSize, MAX_DECODE_QUEUE - 1)) {
          // Avance interpolado: un lote puede abarcar varios MiB.
          onProgress(Math.round(position + ((batch.bytePosition - position) * (i + 1)) / count));
          while (this.mustWait(decoder.decodeQueueSize, RESUME_DECODE_QUEUE)) {
            await this.pulse.wait();
          }
        }
      }
      position = batch.bytePosition;
      onProgress(position);
    }

    if (this.failure === null) {
      await decoder.flush().catch((error) => this.fail(error));
    }
    if (decoder.state !== 'closed') decoder.close();
    if (this.failure !== null) {
      throw this.failure instanceof Error ? this.failure : new Error(String(this.failure));
    }
  }

  /**
   * @private
   * @param {number} decodeQueueSize
   * @param {number} queueLimit  Cola máxima con la que se puede seguir.
   * @returns {boolean}
   */
  mustWait(decodeQueueSize, queueLimit) {
    if (this.failure !== null) return false;
    return decodeQueueSize > queueLimit || this.options.backpressure.saturated();
  }

  /**
   * @private
   * @param {AudioDataLike} data
   */
  receive(data) {
    try {
      const sink = this.options.sink;
      const frames = data.numberOfFrames;
      if (this.channels === 0) {
        this.channels = data.numberOfChannels;
        if (!sink.started) sink.begin(data.sampleRate, data.numberOfChannels);
      }
      if (data.numberOfChannels !== this.channels) throw new Error('El número de canales cambió a mitad del archivo.');
      if (this.skipFrames === 0) {
        copyAudioData(data, sink.writable(frames), 0);
        sink.commit(frames);
        return;
      }
      // Al retomar tras la decodificación en paralelo: se descarta lo ya entregado.
      this.reserve(frames);
      copyAudioData(data, this.planes, 0);
      const skipped = Math.min(frames, this.skipFrames);
      this.skipFrames -= skipped;
      if (skipped < frames) {
        sink.push(this.planes.map((plane) => plane.subarray(skipped, frames)), frames - skipped);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      data.close();
    }
  }

  /**
   * @private
   * @param {number} frames
   */
  reserve(frames) {
    if (this.planes.length === this.channels && this.planes[0].length >= frames) return;
    const capacity = Math.max(frames, INITIAL_PLANE_FRAMES);
    this.planes = Array.from({ length: this.channels }, () => new Float32Array(capacity));
  }

  /**
   * @private
   * @param {unknown} error
   */
  fail(error) {
    if (this.failure === null) this.failure = error ?? new Error('Error desconocido del decodificador.');
    this.pulse.notify();
  }
}
