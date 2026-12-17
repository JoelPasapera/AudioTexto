// @ts-check
/** @import { TranscriptionLanguage } from '../transcription/languages.js' */

/**
 * @typedef {object} TranscriptionElements
 * @property {HTMLElement} section
 * @property {HTMLElement} controls
 * @property {HTMLSelectElement} language
 * @property {HTMLInputElement} audible
 * @property {HTMLButtonElement} start
 * @property {HTMLElement} note
 * @property {HTMLElement} meter
 * @property {HTMLElement} phase
 * @property {HTMLElement} time
 * @property {HTMLProgressElement} bar
 * @property {HTMLElement} output
 * @property {HTMLElement} text
 * @property {HTMLElement} interim
 * @property {HTMLElement} actions
 * @property {HTMLButtonElement} stop
 * @property {HTMLButtonElement} copy
 * @property {HTMLAnchorElement} download
 * @property {HTMLElement} timestampsOption
 * @property {HTMLInputElement} timestamps
 * @property {HTMLElement} message
 *
 * @typedef {object} TranscriptionHandlers
 * @property {() => void} onStart
 * @property {() => void} onStop
 * @property {() => void} onCopy
 * @property {() => void} onTimestamps
 */

/** Tiempo que se muestra un aviso breve como «Texto copiado». */
const FLASH_MS = 2500;

/**
 * Sección de transcripción del panel de resultado (solo DOM).
 */
export class TranscriptionPanel {
  /**
   * @param {TranscriptionElements} elements
   * @param {TranscriptionHandlers} handlers
   */
  constructor(elements, handlers) {
    /** @private */
    this.el = elements;
    /** @private @type {ReturnType<typeof setTimeout> | undefined} */
    this.flashTimer = undefined;
    elements.start.addEventListener('click', handlers.onStart);
    elements.stop.addEventListener('click', handlers.onStop);
    elements.copy.addEventListener('click', handlers.onCopy);
    elements.timestamps.addEventListener('change', handlers.onTimestamps);
  }

  get languageId() {
    return this.el.language.value;
  }

  get audible() {
    return this.el.audible.checked;
  }

  get timestamps() {
    return this.el.timestamps.checked;
  }

  /** @param {ReadonlyArray<TranscriptionLanguage>} languages */
  setLanguages(languages) {
    this.el.language.replaceChildren(...languages.map((language) => new Option(language.label, language.id)));
  }

  /** Listo para empezar. */
  showIdle() {
    this.el.section.hidden = false;
    this.el.controls.hidden = false;
    this.el.note.hidden = false;
    this.setControlsDisabled(false);
    this.el.meter.hidden = true;
    this.el.output.hidden = true;
    this.el.actions.hidden = true;
    this.hideMessage();
  }

  /** @param {string} message */
  showUnsupported(message) {
    this.el.section.hidden = false;
    this.el.controls.hidden = true;
    this.el.note.hidden = true;
    this.el.meter.hidden = true;
    this.el.output.hidden = true;
    this.el.actions.hidden = true;
    this.showMessage(message, false);
  }

  /** En curso: medidor, texto en vivo y botón para detener. */
  showWorking() {
    this.setControlsDisabled(true);
    this.el.meter.hidden = false;
    this.el.bar.removeAttribute('value');
    this.el.time.textContent = '';
    this.el.output.hidden = false;
    this.el.text.textContent = '';
    this.el.interim.textContent = '';
    this.el.actions.hidden = false;
    this.el.stop.hidden = false;
    this.el.copy.hidden = true;
    this.el.download.hidden = true;
    this.el.timestampsOption.hidden = true;
    this.hideMessage();
  }

  /** @param {string} text */
  setPhase(text) {
    this.el.phase.textContent = text;
  }

  /**
   * @param {number} fraction
   * @param {string} time
   */
  setProgress(fraction, time) {
    this.el.bar.value = fraction;
    this.el.time.textContent = time;
  }

  /**
   * @param {string} text  Texto definitivo hasta ahora.
   * @param {string} interim  Texto provisional de la frase en curso.
   */
  setLiveText(text, interim) {
    this.el.text.textContent = text;
    this.el.interim.textContent = interim;
    this.el.output.scrollTop = this.el.output.scrollHeight;
  }

  /**
   * Resultado final con sus acciones.
   * @param {string} text
   * @param {string} downloadUrl
   * @param {string} downloadName
   */
  showResult(text, downloadUrl, downloadName) {
    this.setControlsDisabled(false);
    this.el.meter.hidden = true;
    this.el.output.hidden = false;
    this.el.text.textContent = text;
    this.el.interim.textContent = '';
    this.el.actions.hidden = false;
    this.el.stop.hidden = true;
    this.el.copy.hidden = false;
    this.el.download.hidden = false;
    this.el.download.href = downloadUrl;
    this.el.download.download = downloadName;
    this.el.timestampsOption.hidden = false;
  }

  /**
   * Fin sin texto o con error: se conservan los controles para reintentar.
   * @param {string} message
   * @param {boolean} isError
   */
  showOutcome(message, isError) {
    this.setControlsDisabled(false);
    this.el.meter.hidden = true;
    this.el.interim.textContent = '';
    if (this.el.text.textContent === '') this.el.output.hidden = true;
    this.el.stop.hidden = true;
    if (this.el.copy.hidden) this.el.actions.hidden = true;
    this.showMessage(message, isError);
  }

  /** @param {string} message */
  flash(message) {
    this.showMessage(message, false);
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => this.hideMessage(), FLASH_MS);
  }

  /** Oculta la sección (no hay audio que transcribir). */
  hide() {
    this.el.section.hidden = true;
  }

  /**
   * @private
   * @param {boolean} disabled
   */
  setControlsDisabled(disabled) {
    this.el.language.disabled = disabled;
    this.el.audible.disabled = disabled;
    this.el.start.disabled = disabled;
  }

  /**
   * @private
   * @param {string} message
   * @param {boolean} isError
   */
  showMessage(message, isError) {
    this.el.message.hidden = false;
    this.el.message.textContent = message;
    this.el.message.dataset.tone = isError ? 'error' : 'info';
  }

  /** @private */
  hideMessage() {
    this.el.message.hidden = true;
    this.el.message.textContent = '';
  }
}
