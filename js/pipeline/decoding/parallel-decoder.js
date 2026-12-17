// @ts-check
import { PrerollWindow } from './preroll-window.js';
import { SpanBuffer } from './span-buffer.js';
import { SpanDecoder } from './span-decoder.js';
/** @import { SampleBatch } from '../../media/audio-track.js' */
/** @import { DecodePlan } from './decode-plan.js' */
/** @import { Backpressure, ChunkFactory, DecoderFactory, PcmSink } from './decoding-types.js' */

/** Bloque con el que se entrega el PCM al destino (entre bloques se atiende la contrapresión). */
const EMIT_BLOCK_FRAMES = 16384;
/**
 * El primer tramo se entrega según se decodifica, en bloques de al menos tantas muestras:
 * así los codificadores empiezan a trabajar sin esperar a que termine.
 */
const HEAD_STREAM_FRAMES = 8192;
/** Paquetes propios mínimos de un tramo, por si las marcas de tiempo vienen mal. */
const MIN_SPAN_PACKETS = 64;

/**
 * @typedef {object} ParallelDecoderOptions
 * @property {AudioDecoderConfig} config
 * @property {DecodePlan} plan
 * @property {DecoderFactory} createDecoder
 * @property {ChunkFactory} createChunk
 * @property {PcmSink} sink
 * @property {Backpressure} backpressure
 * @property {(bytePosition: number) => void} onProgress
 *
 * @typedef {{ kind: 'complete', emittedFrames: number } | { kind: 'fallback', emittedFrames: number }} ParallelOutcome
 *   `fallback`: el navegador no da una salida por paquete y no se puede seguir en paralelo;
 *   hay que retomar de corrido saltando `emittedFrames` muestras, que ya se entregaron.
 */

/**
 * Decodificación en paralelo por tramos.
 *
 * Dos bucles concurrentes:
 *  - lectura: reparte los paquetes en tramos de `plan.spanMicros`, cada uno con su
 *    AudioDecoder y su calentamiento, sin pasar de `plan.decoders` tramos decodificando a la
 *    vez ni de `plan.decoders + 1` en memoria;
 *  - entrega: espera cada tramo en orden y lo pasa al destino. Retiene la última trama de
 *    cada tramo y la funde (fundido en coseno alzado) con la última salida del calentamiento
 *    del siguiente, que es esa misma trama decodificada por el otro decodificador: así la
 *    frontera no tiene saltos aunque las dos versiones difieran mínimamente.
 *
 * El primer tramo no descarta nada ni hace falta verificarlo, así que se entrega mientras se
 * decodifica; los demás, al terminar (solo entonces se sabe si sus salidas casan).
 */
export class ParallelDecoder {
  /** @param {ParallelDecoderOptions} options */
  constructor(options) {
    /** @private @readonly */
    this.options = options;
    /** @private @readonly */
    this.plan = options.plan;
    /** @private */
    this.pulse = options.backpressure.pulse;
    /** @private @readonly */
    this.window = new PrerollWindow(options.plan.preroll);
    /** @private @type {Map<number, SpanDecoder>} Tramos aún no entregados del todo. */
    this.spans = new Map();
    /** @private @type {SpanBuffer[]} */
    this.freeBuffers = [];
    /** @private */
    this.created = 0;
    /** @private Próximo tramo que se entregará. */
    this.nextIndex = 0;
    /** @private */
    this.readingDone = false;
    /** @private */
    this.stopped = false;
    /** @private */
    this.fallback = false;
    /** @private @type {unknown} */
    this.failure = null;
    /** @private */
    this.emittedFrames = 0;
    /** @private Muestras del primer tramo ya entregadas mientras se decodificaba. */
    this.headDelivered = 0;
    /** @private Formato del primer tramo entregado: todos deben coincidir. */
    this.sampleRate = 0;
    /** @private */
    this.channels = 0;
  }

  /**
   * @param {AsyncIterable<SampleBatch>} batches
   * @returns {Promise<ParallelOutcome>}
   */
  async run(batches) {
    const reading = this.read(batches).catch((error) => this.stop(error));
    const delivering = this.deliver().catch((error) => this.stop(error));
    await Promise.all([reading, delivering]);
    if (this.failure !== null) {
      throw this.failure instanceof Error ? this.failure : new Error(String(this.failure));
    }
    return { kind: this.fallback ? 'fallback' : 'complete', emittedFrames: this.emittedFrames };
  }

  /**
   * Bucle de lectura: paquetes → tramos.
   * @private
   * @param {AsyncIterable<SampleBatch>} batches
   */
  async read(batches) {
    const { createChunk, onProgress } = this.options;
    /** @type {SpanDecoder | null} */
    let current = null;
    try {
      for await (const batch of batches) {
        if (this.stopped) break;
        const count = batch.sizes.length;
        for (let i = 0; i < count && !this.stopped; i++) {
          const timestamp = batch.timestamps[i];
          const start = batch.offsets[i];
          const chunk = createChunk(timestamp, batch.data.subarray(start, start + batch.sizes[i]));
          if (current === null) {
            current = this.startSpan(timestamp, []);
          } else if (timestamp - current.startTimestamp >= this.plan.spanMicros && current.ownPackets >= MIN_SPAN_PACKETS) {
            current.finish();
            current = null;
            await this.waitForRoom();
            if (this.stopped) break;
            current = this.startSpan(timestamp, this.window.take(timestamp));
          }
          current.feed(chunk);
          this.window.push(chunk, timestamp);
        }
        if (this.stopped) break;
        onProgress(batch.bytePosition);
      }
    } finally {
      if (current !== null) {
        if (this.stopped) current.abort();
        else current.finish();
      }
      this.readingDone = true;
      this.pulse.notify();
    }
  }

  /**
   * Bucle de entrega: tramos → destino, en orden.
   * @private
   */
  async deliver() {
    /** @type {SpanDecoder | null} Tramo entregado salvo su última trama. */
    let previous = null;
    while (!this.stopped) {
      const span = this.spans.get(this.nextIndex);
      if (span === undefined) {
        if (this.readingDone) break;
        await this.pulse.wait();
        continue;
      }
      if (span.failure !== null) {
        this.stop(span.failure);
        break;
      }
      if (!span.settled) {
        if (span.index === 0) await this.streamHead(span);
        else await this.pulse.wait();
        continue;
      }
      if (!span.verified) {
        this.abandon();
        break;
      }
      if (previous !== null) {
        await this.emitTail(previous, span);
        this.release(previous);
      }
      await this.emitBody(span);
      previous = span;
      this.nextIndex++;
      this.pulse.notify();
    }
    // Al terminar (o al abandonar), la última trama retenida sale sin fundido.
    if (previous !== null && this.failure === null) {
      await this.emitTail(previous, null);
      this.release(previous);
    }
  }

  /**
   * Espera hasta poder empezar otro tramo: hay un decodificador libre y sitio en memoria.
   * No espera a los codificadores: decodificar por delante (como mucho `decoders + 1`
   * tramos en memoria) mantiene ocupados los núcleos mientras ellos se ponen al día; es
   * la entrega la que se detiene cuando van atrasados.
   * @private
   */
  async waitForRoom() {
    const limit = this.plan.decoders;
    while (!this.stopped && (this.decodingSpans() >= limit || this.spans.size > limit)) {
      await this.pulse.wait();
    }
  }

  /**
   * @private
   * @returns {number}
   */
  decodingSpans() {
    let count = 0;
    for (const span of this.spans.values()) {
      if (!span.settled) count++;
    }
    return count;
  }

  /**
   * @private
   * @param {number} startTimestamp
   * @param {EncodedAudioChunk[]} preroll
   * @returns {SpanDecoder}
   */
  startSpan(startTimestamp, preroll) {
    const index = this.created;
    this.created++;
    const span = new SpanDecoder({
      index,
      startTimestamp,
      preroll,
      config: this.options.config,
      createDecoder: this.options.createDecoder,
      buffer: this.freeBuffers.pop() ?? new SpanBuffer(this.plan.spanMicros),
      onChange: () => this.pulse.notify(),
      progressFrames: index === 0 ? HEAD_STREAM_FRAMES : 0,
    });
    this.spans.set(index, span);
    return span;
  }

  /**
   * Entrega lo decodificado del primer tramo mientras sigue decodificándose, salvo la última
   * salida recibida (podría ser su última trama, que se retiene para la frontera).
   * @private
   * @param {SpanDecoder} span
   */
  async streamHead(span) {
    const buffer = span.buffer;
    const ready = buffer.frames - buffer.lastOutputFrames;
    if (ready - this.headDelivered < HEAD_STREAM_FRAMES) {
      await this.pulse.wait();
      return;
    }
    this.checkFormat(buffer);
    await this.emitRange(buffer, this.headDelivered, ready);
    this.headDelivered = ready;
  }

  /**
   * Entrega un tramo salvo su última trama, que se retiene para la frontera con el siguiente.
   * @private
   * @param {SpanDecoder} span
   */
  async emitBody(span) {
    const buffer = span.buffer;
    if (buffer.frames === 0) return;
    this.checkFormat(buffer);
    const from = span.index === 0 ? this.headDelivered : 0;
    await this.emitRange(buffer, from, buffer.frames - buffer.lastOutputFrames);
  }

  /**
   * Fija el formato con el primer PCM entregado; todos los tramos deben coincidir.
   * @private
   * @param {SpanBuffer} buffer
   */
  checkFormat(buffer) {
    if (this.channels === 0) {
      this.sampleRate = buffer.sampleRate;
      this.channels = buffer.channels;
      if (!this.options.sink.started) this.options.sink.begin(buffer.sampleRate, buffer.channels);
    } else if (buffer.sampleRate !== this.sampleRate || buffer.channels !== this.channels) {
      throw new Error('El formato del audio cambió a mitad del archivo.');
    }
  }

  /**
   * Entrega la última trama de `previous`, fundida con la versión de `next` si la hay.
   * @private
   * @param {SpanDecoder} previous
   * @param {SpanDecoder | null} next
   */
  async emitTail(previous, next) {
    const buffer = previous.buffer;
    const frames = buffer.lastOutputFrames;
    const start = buffer.frames - frames;
    if (frames === 0) return;
    if (next !== null && next.overlap !== null && next.overlapFrames === frames && next.overlap.length === buffer.channels) {
      crossfade(buffer.planes, start, next.overlap, frames, buffer.channels);
    }
    await this.emitRange(buffer, start, buffer.frames);
  }

  /**
   * @private
   * @param {SpanBuffer} buffer
   * @param {number} start
   * @param {number} end
   */
  async emitRange(buffer, start, end) {
    const sink = this.options.sink;
    for (let at = start; at < end; ) {
      while (this.failure === null && this.options.backpressure.saturated()) {
        await this.pulse.wait();
      }
      if (this.failure !== null) return;
      const frames = Math.min(EMIT_BLOCK_FRAMES, end - at);
      sink.push(buffer.view(at, at + frames), frames);
      at += frames;
      this.emittedFrames += frames;
    }
  }

  /**
   * Suelta un tramo ya entregado; su búfer queda para otro tramo.
   * @private
   * @param {SpanDecoder} span
   */
  release(span) {
    this.spans.delete(span.index);
    span.buffer.reset();
    this.freeBuffers.push(span.buffer);
    this.pulse.notify();
  }

  /**
   * Las salidas no casan con los paquetes en este navegador: se deja de decodificar en
   * paralelo y se retomará de corrido.
   * @private
   */
  abandon() {
    this.fallback = true;
    this.halt();
  }

  /**
   * @private
   * @param {unknown} error
   */
  stop(error) {
    if (this.failure === null) this.failure = error ?? new Error('Error desconocido en la decodificación.');
    this.halt();
  }

  /** @private */
  halt() {
    this.stopped = true;
    for (const span of this.spans.values()) {
      span.abort();
    }
    this.pulse.notify();
  }
}

/**
 * Fundido en coseno alzado: `planes[c][start + i]` pasa de su valor al de `incoming[c][i]`.
 * Los pesos suman 1, así que una señal idéntica en los dos lados queda intacta.
 * @param {Float32Array[]} planes
 * @param {number} start
 * @param {ReadonlyArray<Float32Array>} incoming
 * @param {number} frames
 * @param {number} channels
 */
function crossfade(planes, start, incoming, frames, channels) {
  for (let i = 0; i < frames; i++) {
    const weight = 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / frames);
    for (let c = 0; c < channels; c++) {
      const plane = planes[c];
      plane[start + i] += weight * (incoming[c][i] - plane[start + i]);
    }
  }
}
