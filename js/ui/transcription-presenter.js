// @ts-check
import { formatDuration } from '../shared/format.js';
import { TranscriptionError } from '../shared/transcription-error.js';
import { describeTranscriptionError } from './messages.js';
/** @import { TranscriptionController, TranscriptionPhase } from '../app/transcription-controller.js' */
/** @import { Transcript } from '../transcription/transcript.js' */
/** @import { TranscriptionPanel } from './transcription-panel.js' */

/**
 * @param {TranscriptionPhase} phase
 * @param {string} language
 * @returns {string}
 */
function phaseText(phase, language) {
  const lower = language.toLocaleLowerCase();
  switch (phase) {
    case 'checking':
      return `Comprobando el reconocimiento en ${lower}…`;
    case 'installing':
      return `Descargando el paquete de ${lower} (solo la primera vez)…`;
    case 'preparing':
      return 'Preparando el audio…';
    case 'listening':
      return 'Transcribiendo';
  }
}

/**
 * Une el panel de transcripción con el controlador: arranca y detiene la transcripción del
 * MP3 recién creado, muestra el texto en vivo y ofrece copiarlo o descargarlo.
 */
export class TranscriptionPresenter {
  /**
   * @param {TranscriptionController} controller
   * @param {TranscriptionPanel} panel
   */
  constructor(controller, panel) {
    /** @private */
    this.controller = controller;
    /** @private */
    this.panel = panel;
    /** @private @type {Blob | null} */
    this.audio = null;
    /** @private */
    this.baseName = 'transcripcion';
    /** @private @type {Transcript | null} */
    this.transcript = null;
    /** @private @type {string | null} */
    this.downloadUrl = null;
    /** @private Generación actual: descarta resultados de una transcripción ya abandonada. */
    this.generation = 0;
    panel.setLanguages(controller.languages);
    panel.hide();
  }

  /**
   * Hay un MP3 nuevo para transcribir.
   * @param {Blob} audio
   * @param {string} fileName
   */
  setSource(audio, fileName) {
    this.clear();
    this.audio = audio;
    const dot = fileName.lastIndexOf('.');
    this.baseName = dot > 0 ? fileName.slice(0, dot) : fileName;
    if (this.controller.supported) this.panel.showIdle();
    else this.panel.showUnsupported(describeTranscriptionError(new TranscriptionError('unsupported-browser')));
  }

  /** El MP3 deja de estar disponible: se detiene y se oculta todo. */
  clear() {
    this.generation++;
    this.controller.stop();
    this.audio = null;
    this.transcript = null;
    this.releaseDownload();
    this.panel.hide();
  }

  async start() {
    const audio = this.audio;
    if (audio === null || this.controller.busy) return;
    const generation = ++this.generation;
    this.transcript = null;
    this.releaseDownload();
    this.panel.showWorking();
    /** @type {string[]} */
    const live = [];
    let interim = '';
    try {
      const transcript = await this.controller.transcribe(audio, { languageId: this.panel.languageId, audible: this.panel.audible }, {
        onPhase: (phase, language) => this.panel.setPhase(phaseText(phase, language)),
        onProgress: (position, duration) => {
          this.panel.setProgress(duration > 0 ? position / duration : 0, `${formatDuration(position)} de ${formatDuration(duration)}`);
        },
        onSegment: (segment) => {
          live.push(segment.text);
          interim = '';
          this.panel.setLiveText(live.join(' '), interim);
        },
        onInterim: (text) => {
          interim = text;
          this.panel.setLiveText(live.join(' '), interim);
        },
      });
      if (generation !== this.generation) return;
      if (transcript.isEmpty) {
        this.panel.showOutcome('No se reconoció ninguna frase en el audio.', false);
        return;
      }
      this.transcript = transcript;
      this.render();
    } catch (error) {
      if (generation !== this.generation) return;
      this.panel.showOutcome(describeTranscriptionError(error), true);
    }
  }

  stop() {
    this.controller.stop();
  }

  async copy() {
    if (this.transcript === null) return;
    try {
      await navigator.clipboard.writeText(this.currentText(this.transcript));
      this.panel.flash('Texto copiado.');
    } catch {
      this.panel.flash('No se pudo copiar: selecciona el texto y cópialo a mano.');
    }
  }

  /** Cambio de formato (con o sin marcas de tiempo). */
  render() {
    if (this.transcript === null) return;
    const text = this.currentText(this.transcript);
    this.releaseDownload();
    this.downloadUrl = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    this.panel.showResult(text, this.downloadUrl, `${this.baseName}.txt`);
  }

  /**
   * @private
   * @param {Transcript} transcript
   * @returns {string}
   */
  currentText(transcript) {
    return this.panel.timestamps ? transcript.toTimestampedText() : transcript.toText();
  }

  /** @private */
  releaseDownload() {
    if (this.downloadUrl !== null) URL.revokeObjectURL(this.downloadUrl);
    this.downloadUrl = null;
  }
}
