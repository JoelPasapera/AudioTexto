// @ts-check
import { resolveOutputFormat } from '../codec/mp3/output-format.js';
import { Downmixer } from '../dsp/downmix.js';
import { IDENTITY_RATE_MAP, ResamplingKernel } from '../dsp/resampling-kernel.js';
import { StreamResampler } from '../dsp/stream-resampler.js';
import { scheduleFor } from './segment-schedule.js';
import { MAX_WRITE_FRAMES, Segmenter } from './segmenter.js';
/** @import { ChannelPreference, OutputFormat, SampleRatePreference } from '../codec/mp3/output-format.js' */
/** @import { EncoderSpeed } from '../codec/mp3/mp3-encoder.js' */
/** @import { EncodeJob } from '../workers/protocol.js' */
/** @import { PcmSegment } from './segmenter.js' */

/**
 * @typedef {object} RouteRequest
 * @property {SampleRatePreference} ratePreference
 * @property {ChannelPreference} channelPreference
 * @property {number} bitrateKbps
 * @property {EncoderSpeed} speed
 *
 * @typedef {object} RouteOptions
 * @property {RouteRequest} request
 * @property {number} encoders  Workers de codificación que se repartirán los segmentos.
 * @property {number | null} durationSeconds  Duración anunciada por el contenedor, si la hay.
 * @property {number[]} [channelPositions]  Altavoz de cada canal de origen, si el contenedor
 *   lo declara (ver downmix.js).
 * @property {(job: EncodeJob) => void} submit  Entrega un segmento para codificarlo.
 * @property {(format: OutputFormat, sourceRate: number, sourceChannels: number) => void} onFormat
 */

/** Tamaño inicial de los planos de origen cuando hay que mezclar canales (crecen si hace falta). */
const INITIAL_STAGING_FRAMES = 4096;

/**
 * Camino del PCM decodificado hasta los codificadores: mezcla los canales a los de salida,
 * lo corta en segmentos alineados a frames MP3 y los convierte en trabajos de codificación.
 *
 * El formato de salida se decide con la primera muestra (`begin`), porque la frecuencia y
 * los canales reales los da el decodificador. La frecuencia no se toca aquí: si hay que
 * remuestrear, cada worker de codificación lo hace con su segmento (ver ResamplingKernel).
 *
 * Admite dos formas de entregar el PCM: `push` (copia desde planos del llamador) y
 * `writable` + `commit`, con la que el decodificador escribe directamente en los planos del
 * segmento que se enviará al codificador. Si hay que mezclar canales, `writable` da planos
 * de origen intermedios y `commit` escribe la mezcla en el segmento.
 *
 * El formato de salida no cambia en toda la conversión, pero el de entrada sí puede
 * (`changeSource`): una pista encadenada de un Ogg con otros canales se mezcla con su propia
 * matriz, y una con otra frecuencia se remuestrea por partes a la de la primera.
 */
export class EncodingRoute {
  /** @param {RouteOptions} options */
  constructor(options) {
    /** @private @readonly */
    this.options = options;
    /** @private @type {Downmixer | null} */
    this.downmixer = null;
    /** @private @type {Segmenter | null} */
    this.segmenter = null;
    /** @private @type {OutputFormat | null} */
    this.format = null;
    /** @private Frecuencia del PCM que entra (la de origen). */
    this.inputRate = 0;
    /** @private @type {Float32Array[]} Planos de origen para `writable` cuando hay mezcla. */
    this.staging = [];
    /** @private @type {StreamResampler | null} Solo si una pista encadenada cambió de frecuencia. */
    this.resampler = null;
    /** @private @type {Float32Array[]} Mezcla previa al remuestreo. */
    this.mixed = [];
  }

  /** Si ya llegó el primer PCM. */
  get started() {
    return this.segmenter !== null;
  }

  /** Muestras de salida que corresponden al PCM recibido. */
  get outputSamples() {
    return this.segmenter?.outputSamples ?? 0;
  }

  /** Segmentos entregados a codificar. */
  get segments() {
    return this.segmenter?.segmentCount ?? 0;
  }

  /**
   * Fija el formato con el PCM que da el decodificador. Se llama una vez, antes de `push`.
   * @param {number} sampleRate
   * @param {number} channels
   */
  begin(sampleRate, channels) {
    if (this.segmenter !== null) throw new Error('El camino de codificación ya había empezado.');
    const { request, durationSeconds } = this.options;
    const format = resolveOutputFormat({
      sourceRate: sampleRate,
      sourceChannels: channels,
      ratePreference: request.ratePreference,
      channelPreference: request.channelPreference,
    });
    this.format = format;
    this.inputRate = sampleRate;
    this.downmixer = new Downmixer(channels, format.channels, this.options.channelPositions);
    this.staging = this.downmixer.isIdentity ? [] : Array.from({ length: channels }, () => new Float32Array(INITIAL_STAGING_FRAMES));
    this.segmenter = new Segmenter({
      channels: format.channels,
      schedule: scheduleFor(durationSeconds, format.sampleRate, this.options.encoders),
      rateMap: sampleRate === format.sampleRate ? IDENTITY_RATE_MAP : new ResamplingKernel(sampleRate, format.sampleRate),
      onSegment: (segment) => this.options.submit(this.jobFor(segment)),
    });
    this.options.onFormat(format, sampleRate, channels);
  }

  /**
   * Cambia el formato del PCM que entra a partir de aquí (una pista encadenada). La salida
   * sigue igual: los canales se mezclan con la matriz del nuevo origen y, si la frecuencia es
   * otra, se remuestrea a la de la primera pista.
   * @param {number} sampleRate
   * @param {number} channels
   */
  changeSource(sampleRate, channels) {
    this.activeSegmenter();
    this.flushResampler();
    const format = /** @type {OutputFormat} */ (this.format);
    this.downmixer = new Downmixer(channels, format.channels);
    this.resampler = sampleRate === this.inputRate ? null : new StreamResampler(sampleRate, this.inputRate, format.channels);
    this.mixed = this.resampler === null ? [] : Array.from({ length: format.channels }, () => new Float32Array(MAX_WRITE_FRAMES));
    this.staging = this.downmixer.isIdentity && this.resampler === null ? [] : Array.from({ length: channels }, () => new Float32Array(INITIAL_STAGING_FRAMES));
  }

  /**
   * Copia `frames` muestras de cada canal de origen.
   * @param {ReadonlyArray<Float32Array>} planes  Un plano por canal de origen.
   * @param {number} frames
   */
  push(planes, frames) {
    const segmenter = this.activeSegmenter();
    const downmixer = /** @type {Downmixer} */ (this.downmixer);
    if (planes.length !== downmixer.sourceChannels) throw new Error('El número de canales cambió a mitad del archivo.');
    const resampler = this.resampler;
    if (resampler !== null) {
      for (let at = 0; at < frames; at += MAX_WRITE_FRAMES) {
        const count = Math.min(MAX_WRITE_FRAMES, frames - at);
        downmixer.process(planes.map((plane) => plane.subarray(at, at + count)), count, this.mixed);
        resampler.push(this.mixed, count, (output, produced) => segmenter.push(output, produced));
      }
      return;
    }
    if (downmixer.isIdentity) {
      segmenter.push(planes, frames);
      return;
    }
    for (let at = 0; at < frames; at += MAX_WRITE_FRAMES) {
      const count = Math.min(MAX_WRITE_FRAMES, frames - at);
      const block = at === 0 && count === frames ? planes : planes.map((plane) => plane.subarray(at, at + count));
      downmixer.process(block, count, segmenter.writable(count));
      segmenter.commit(count);
    }
  }

  /**
   * Planos (uno por canal de origen) donde escribir las próximas `frames` muestras; valen
   * hasta el siguiente `commit`.
   * @param {number} frames
   * @returns {Float32Array[]}
   */
  writable(frames) {
    const segmenter = this.activeSegmenter();
    if (/** @type {Downmixer} */ (this.downmixer).isIdentity && this.resampler === null) return segmenter.writable(frames);
    if (this.staging[0].length < frames) {
      this.staging = this.staging.map(() => new Float32Array(frames * 2));
    }
    return this.staging.map((plane) => plane.subarray(0, frames));
  }

  /**
   * Confirma las muestras escritas en los planos de `writable`.
   * @param {number} frames
   */
  commit(frames) {
    const segmenter = this.activeSegmenter();
    const downmixer = /** @type {Downmixer} */ (this.downmixer);
    if (downmixer.isIdentity && this.resampler === null) {
      segmenter.commit(frames);
      return;
    }
    this.push(this.staging, frames);
  }

  /** Envía los últimos segmentos, con el frame de vaciado. */
  finish() {
    if (this.segmenter === null) return;
    this.flushResampler();
    this.segmenter.finish();
  }

  /**
   * Entrega lo que el remuestreo de una pista encadenada aún retiene.
   * @private
   */
  flushResampler() {
    const resampler = this.resampler;
    if (resampler === null) return;
    const segmenter = this.activeSegmenter();
    resampler.finish((output, produced) => segmenter.push(output, produced));
    this.resampler = null;
  }

  /**
   * Devuelve los búferes de un segmento ya codificado.
   * @param {Float32Array[]} planes
   */
  recycle(planes) {
    this.segmenter?.recycle(planes);
  }

  /**
   * @private
   * @returns {Segmenter}
   */
  activeSegmenter() {
    if (this.segmenter === null) throw new Error('Falta llamar a begin antes de entregar PCM.');
    return this.segmenter;
  }

  /**
   * @private
   * @param {PcmSegment} segment
   * @returns {EncodeJob}
   */
  jobFor(segment) {
    const format = /** @type {OutputFormat} */ (this.format);
    const { request } = this.options;
    return {
      type: 'encode',
      segmentIndex: segment.index,
      startFrame: segment.startFrame,
      frameCount: segment.frameCount,
      planes: segment.planes,
      sampleRate: format.sampleRate,
      channels: format.channels,
      bitrateKbps: request.bitrateKbps,
      stereoMode: format.stereoMode,
      speed: request.speed,
      resample:
        this.inputRate === format.sampleRate
          ? null
          : {
              sourceRate: this.inputRate,
              inputStart: segment.inputStart,
              outputStart: segment.outputStart,
              outputLength: segment.outputLength,
            },
    };
  }
}
