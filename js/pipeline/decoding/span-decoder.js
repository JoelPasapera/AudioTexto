// @ts-check
import { copyAudioData } from './audio-data-copy.js';
/** @import { AudioDataLike, AudioDecoderLike, DecoderFactory } from './decoding-types.js' */
/** @import { SpanBuffer } from './span-buffer.js' */

/**
 * @typedef {object} SpanDecoderOptions
 * @property {number} index  Posición del tramo en el flujo (0 = el primero).
 * @property {number} startTimestamp  Marca de tiempo de su primer paquete propio (µs).
 * @property {ReadonlyArray<EncodedAudioChunk>} preroll  Paquetes previos de calentamiento.
 * @property {AudioDecoderConfig} config
 * @property {DecoderFactory} createDecoder
 * @property {SpanBuffer} buffer  Recibe las salidas que se conservan.
 * @property {() => void} onChange  Al terminar, al fallar y, con `progressFrames`, al avanzar.
 * @property {number} [progressFrames]  Si es mayor que 0, avisa también cada vez que el búfer
 *   crece al menos esas muestras (para entregar el tramo mientras se decodifica).
 */

/**
 * Un tramo del flujo decodificado con su propio AudioDecoder.
 *
 * Recibe primero los paquetes de calentamiento y luego los suyos. Descarta las salidas del
 * calentamiento contándolas, porque las marcas de tiempo de salida no sirven para eso (con
 * Opus, Chromium las numera desde el primer paquete que recibe). Contar solo es válido si
 * cada paquete da exactamente una salida: `verified` lo comprueba al terminar.
 *
 * Conserva aparte la última salida del calentamiento (`overlap`): corresponde a la última
 * trama del tramo anterior y permite fundir los dos tramos en la frontera.
 */
export class SpanDecoder {
  /** @param {SpanDecoderOptions} options */
  constructor(options) {
    /** @readonly */
    this.index = options.index;
    /** @readonly */
    this.startTimestamp = options.startTimestamp;
    /** @readonly */
    this.buffer = options.buffer;
    /** @private @readonly */
    this.prerollCount = options.preroll.length;
    /** @private @readonly */
    this.onChange = options.onChange;
    /** @private @readonly */
    this.progressFrames = options.progressFrames ?? 0;
    /** @private Muestras del búfer en el último aviso de avance. */
    this.reportedFrames = 0;
    /** @private Paquetes entregados al decodificador. */
    this.inputs = 0;
    /** @private Salidas recibidas. */
    this.outputs = 0;
    /** @type {Float32Array[] | null} Última salida del calentamiento. */
    this.overlap = null;
    this.overlapFrames = 0;
    /** @type {unknown} */
    this.failure = null;
    /** Si ya terminó (todas sus salidas recibidas, o con error). */
    this.settled = false;
    /** @private */
    this.closed = false;
    /** @private @type {AudioDecoderLike} */
    this.decoder = options.createDecoder({
      output: (data) => this.receive(data),
      error: (error) => this.fail(error),
    });
    this.decoder.configure(options.config);
    for (const chunk of options.preroll) {
      this.feed(chunk);
    }
  }

  /** Paquetes propios recibidos (sin contar el calentamiento). */
  get ownPackets() {
    return this.inputs - this.prerollCount;
  }

  /**
   * Si las salidas casaron una a una con los paquetes. El primer tramo no lo necesita: no
   * descarta nada y es idéntico a decodificar de corrido.
   */
  get verified() {
    return this.index === 0 || this.outputs === this.inputs;
  }

  /** @param {EncodedAudioChunk} chunk */
  feed(chunk) {
    if (this.closed) return;
    this.decoder.decode(chunk);
    this.inputs++;
  }

  /** No llegarán más paquetes: vacía el decodificador y lo cierra. */
  finish() {
    /** @type {Promise<void>} */
    let flushed;
    try {
      flushed = this.decoder.flush();
    } catch (error) {
      flushed = Promise.reject(error);
    }
    flushed
      .then(
        () => this.closeDecoder(),
        (error) => {
          if (!this.closed) this.fail(error);
        },
      )
      .finally(() => {
        this.settled = true;
        this.onChange();
      });
  }

  /** Detiene el decodificador sin esperar sus salidas pendientes. */
  abort() {
    this.closeDecoder();
  }

  /**
   * @private
   * @param {AudioDataLike} data
   */
  receive(data) {
    try {
      const position = this.outputs;
      this.outputs++;
      if (position >= this.prerollCount) {
        this.buffer.append(data);
        if (this.progressFrames > 0 && this.buffer.frames - this.reportedFrames >= this.progressFrames) {
          this.reportedFrames = this.buffer.frames;
          this.onChange();
        }
      } else if (position === this.prerollCount - 1) {
        this.keepOverlap(data);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      data.close();
    }
  }

  /**
   * @private
   * @param {AudioDataLike} data
   */
  keepOverlap(data) {
    const planes = Array.from({ length: data.numberOfChannels }, () => new Float32Array(data.numberOfFrames));
    copyAudioData(data, planes, 0);
    this.overlap = planes;
    this.overlapFrames = data.numberOfFrames;
  }

  /**
   * @private
   * @param {unknown} error
   */
  fail(error) {
    if (this.failure === null) this.failure = error ?? new Error('Error desconocido del decodificador.');
    this.closeDecoder();
    this.onChange();
  }

  /** @private */
  closeDecoder() {
    if (this.closed) return;
    this.closed = true;
    if (this.decoder.state !== 'closed') this.decoder.close();
  }
}
