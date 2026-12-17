// @ts-check
import { TranscriptionError } from '../shared/transcription-error.js';
/** @import { SpeechErrorEventLike, SpeechRecognitionLike, SpeechResultEventLike } from './speech-types.js' */
/** @import { TranscriptSegment } from './transcript.js' */

/** Pausa antes de reabrir una sesión que el motor cerró. */
const RESTART_DELAY_MS = 60;
/** Más reaperturas que estas en la ventana indican que el motor se niega a seguir. */
const RESTART_BURST = 8;
const RESTART_WINDOW_MS = 3000;
/** Anticipo estimado entre el inicio de una frase y su primer resultado. */
const LATENCY_SECONDS = 0.5;
/** Plazo para que el motor entregue lo pendiente tras pedirle que termine. */
const FINISH_TIMEOUT_MS = 4000;
/** Errores que no impiden seguir: el motor cierra la sesión y se reabre. */
const RECOVERABLE_ERRORS = new Set(['no-speech', 'aborted']);

/**
 * @param {string} error
 * @returns {TranscriptionError}
 */
function toTranscriptionError(error) {
  if (error === 'not-allowed' || error === 'service-not-allowed') return new TranscriptionError('not-allowed', error);
  if (error === 'language-not-supported') return new TranscriptionError('language-unavailable', '');
  return new TranscriptionError('recognition-failed', error);
}

/**
 * Reconocimiento continuo sobre una pista de audio.
 *
 * Los motores cierran la sesión tras silencios o cada cierto tiempo; mientras el audio
 * siga sonando, esta clase la reabre sobre la misma pista. Convierte los resultados
 * definitivos en fragmentos con marcas de tiempo aproximadas y entrega el texto provisional.
 */
export class RecognitionSession {
  /**
   * @param {object} options
   * @param {() => SpeechRecognitionLike} options.create
   * @param {string} options.locale
   * @param {MediaStreamTrack} options.track
   * @param {() => number} options.clock  Posición de reproducción en segundos.
   * @param {(segment: TranscriptSegment) => void} options.onSegment
   * @param {(text: string) => void} options.onInterim
   */
  constructor(options) {
    /** @private */
    this.options = options;
    /** @private @type {SpeechRecognitionLike | null} */
    this.recognition = null;
    /** @private @type {'idle' | 'running' | 'finishing' | 'done'} */
    this.state = 'idle';
    /** @private */
    this.lastEnd = 0;
    /** @private @type {number | null} */
    this.utteranceStart = null;
    /** @private @type {number[]} */
    this.restarts = [];
    /** @private @type {ReturnType<typeof setTimeout> | undefined} */
    this.finishTimer = undefined;
    /** @private @type {() => void} */
    this.resolve = () => {};
    /** @private @type {(error: TranscriptionError) => void} */
    this.reject = () => {};
    /** @private */
    this.done = new Promise((resolve, reject) => {
      this.resolve = () => resolve(undefined);
      this.reject = reject;
    });
  }

  /**
   * Abre el reconocimiento. La promesa se cumple al terminar (tras `finish` o `abort`) y se
   * rechaza con un TranscriptionError si el motor falla sin remedio.
   * @returns {Promise<void>}
   */
  run() {
    if (this.state === 'idle') {
      this.state = 'running';
      this.open();
    }
    return this.done;
  }

  /** Pide al motor que entregue lo pendiente y cierre. */
  finish() {
    if (this.state !== 'running') return;
    this.state = 'finishing';
    this.recognition?.stop();
    this.finishTimer = setTimeout(() => this.settle(), FINISH_TIMEOUT_MS);
  }

  /** Cierra en el acto, sin esperar resultados pendientes. */
  abort() {
    if (this.state === 'done') return;
    this.recognition?.abort();
    this.settle();
  }

  /** @private */
  open() {
    const recognition = this.options.create();
    recognition.lang = this.options.locale;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    // Obligatorio: sin esto el navegador podría enviar el audio a un servicio en la nube.
    recognition.processLocally = true;
    recognition.onresult = (event) => this.handleResult(event);
    recognition.onerror = (event) => this.handleError(event);
    recognition.onend = () => this.handleEnd();
    this.recognition = recognition;
    try {
      recognition.start(this.options.track);
    } catch (error) {
      this.fail(new TranscriptionError('recognition-failed', error instanceof Error ? error.message : String(error)));
    }
  }

  /**
   * @private
   * @param {SpeechResultEventLike} event
   */
  handleResult(event) {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      const text = result.length > 0 ? result[0].transcript : '';
      if (result.isFinal) {
        this.emitSegment(text);
      } else {
        if (this.utteranceStart === null) this.utteranceStart = this.options.clock();
        interim += text;
      }
    }
    this.options.onInterim(interim.replace(/\s+/g, ' ').trim());
  }

  /**
   * @private
   * @param {string} text
   */
  emitSegment(text) {
    const clean = text.replace(/\s+/g, ' ').trim();
    const now = this.options.clock();
    const start = Math.max(this.lastEnd, (this.utteranceStart ?? now) - LATENCY_SECONDS);
    this.utteranceStart = null;
    if (clean.length === 0) return;
    const end = Math.max(start, now - LATENCY_SECONDS);
    this.lastEnd = end;
    this.options.onSegment({ start, end, text: clean });
  }

  /**
   * @private
   * @param {SpeechErrorEventLike} event
   */
  handleError(event) {
    if (RECOVERABLE_ERRORS.has(event.error)) return;
    this.fail(toTranscriptionError(event.error));
  }

  /** @private */
  handleEnd() {
    if (this.state !== 'running') {
      this.settle();
      return;
    }
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    this.restarts.push(now);
    if (this.restarts.length > RESTART_BURST) {
      this.fail(new TranscriptionError('recognition-failed', 'el motor se cierra una y otra vez'));
      return;
    }
    setTimeout(() => {
      if (this.state === 'running') this.open();
    }, RESTART_DELAY_MS);
  }

  /**
   * @private
   * @param {TranscriptionError} error
   */
  fail(error) {
    if (this.state === 'done') return;
    this.state = 'done';
    clearTimeout(this.finishTimer);
    this.recognition?.abort();
    this.reject(error);
  }

  /** @private */
  settle() {
    if (this.state === 'done') return;
    this.state = 'done';
    clearTimeout(this.finishTimer);
    this.resolve();
  }
}
