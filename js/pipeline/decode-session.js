// @ts-check
/** @import { ChannelPreference, OutputFormat, SampleRatePreference } from '../codec/mp3/output-format.js' */
/** @import { EncoderSpeed } from '../codec/mp3/mp3-encoder.js' */
/** @import { CopiedMp3, DecodeEvent, DecodeRequest, DecoderKind, EncoderEngine, SourceTrack } from '../workers/protocol.js' */
/** @import { FallbackHint } from './fallback-hint.js' */

/**
 * @typedef {object} DecodeOptions
 * @property {SampleRatePreference} ratePreference
 * @property {ChannelPreference} channelPreference
 * @property {number} bitrateKbps
 * @property {EncoderSpeed} speed
 * @property {MessagePort[]} encoders  Canales con los workers de codificación prestados.
 * @property {number} cores
 *
 * @typedef {object} DecodeHandlers
 * @property {(track: SourceTrack) => void} onTrack
 * @property {(format: OutputFormat, sourceSampleRate: number, sourceChannels: number) => void} onFormat
 * @property {(bytesRead: number, totalBytes: number, outputSamples: number) => void} onProgress
 * @property {(segmentIndex: number, bytes: Uint8Array<ArrayBuffer>, frames: number, engine: EncoderEngine) => void} onPart  Un segmento MP3 codificado.
 * @property {(source: CopiedMp3) => void} onCopy  El audio ya es MP3 y se copiará sin recodificar.
 * @property {(bytes: Uint8Array<ArrayBuffer>, frames: number) => void} onMp3  Frames MP3 copiados.
 * @property {(bytes: Uint8Array<ArrayBuffer>, averageBitrateKbps: number) => void} onMp3Header
 *   Cabecera Xing escrita al final de una copia que resultó de bitrate variable (va delante).
 *
 * @typedef {{ kind: 'done', outputSamples: number, segments: number, decoders: number, decoder: DecoderKind | null }
 *   | { kind: 'unsupported', codecName: string | null, sampleRate: number | null, fallback: FallbackHint }
 *   | { kind: 'error', code: 'no-audio' | 'decode-failed' | 'encode-failed', detail: string }} DecodeOutcome
 */

/**
 * Sesión con un worker de decodificación: traduce sus mensajes a llamadas y a una promesa
 * con el desenlace. Al cerrarla, si la conversión terminó limpia (`done` o `unsupported`),
 * devuelve el worker para reutilizarlo; si no (error, cancelación), lo termina al instante.
 */
export class DecodeSession {
  /** @param {Worker} worker  Recién arrancado; la sesión pasa a ser su dueña. */
  constructor(worker) {
    /** @private */
    this.worker = worker;
    /** @private @type {((outcome: DecodeOutcome) => void) | null} */
    this.settle = null;
    /** @private Si el worker terminó su trabajo limpiamente y puede atender otra conversión. */
    this.reusable = false;
  }

  /**
   * @param {File} file
   * @param {DecodeOptions} options
   * @param {DecodeHandlers} handlers
   * @returns {Promise<DecodeOutcome>}
   */
  run(file, options, handlers) {
    return new Promise((resolve) => {
      this.settle = resolve;
      this.worker.onmessage = (/** @type {MessageEvent<DecodeEvent>} */ event) => {
        const message = event.data;
        switch (message.type) {
          case 'track':
            handlers.onTrack(message.track);
            break;
          case 'format':
            handlers.onFormat(message.format, message.sourceSampleRate, message.sourceChannels);
            break;
          case 'progress':
            handlers.onProgress(message.bytesRead, message.totalBytes, message.outputSamples);
            break;
          case 'part':
            handlers.onPart(message.segmentIndex, message.bytes, message.frames, message.engine);
            break;
          case 'copy':
            handlers.onCopy(message.source);
            break;
          case 'mp3':
            handlers.onMp3(message.bytes, message.frames);
            break;
          case 'mp3-header':
            handlers.onMp3Header(message.bytes, message.averageBitrateKbps);
            break;
          case 'unsupported':
            this.finish({ kind: 'unsupported', codecName: message.codecName, sampleRate: message.sampleRate, fallback: message.fallback });
            break;
          case 'error':
            this.finish({ kind: 'error', code: message.code, detail: message.detail });
            break;
          case 'done':
            this.finish({
              kind: 'done',
              outputSamples: message.outputSamples,
              segments: message.segments,
              decoders: message.decoders,
              decoder: message.decoder,
            });
            break;
        }
      };
      this.worker.onerror = (event) => {
        event.preventDefault();
        this.finish({ kind: 'error', code: 'decode-failed', detail: event.message || 'Error en el worker de decodificación.' });
      };
      /** @type {DecodeRequest} */
      const start = { type: 'start', file, ...options };
      this.worker.postMessage(start, options.encoders);
    });
  }

  /**
   * Cierra la sesión: devuelve el worker si puede reutilizarse y, si no, lo termina.
   * @returns {Worker | null}
   */
  close() {
    this.worker.onmessage = null;
    this.worker.onerror = null;
    if (this.reusable) return this.worker;
    this.worker.terminate();
    return null;
  }

  /**
   * @private
   * @param {DecodeOutcome} outcome
   */
  finish(outcome) {
    if (this.settle === null) return;
    this.reusable = outcome.kind === 'done' || outcome.kind === 'unsupported';
    const settle = this.settle;
    this.settle = null;
    settle(outcome);
  }
}
