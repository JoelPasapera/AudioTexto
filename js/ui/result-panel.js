// @ts-check
import { renderFacts } from './dom.js';

/**
 * @typedef {object} ResultViewModel
 * @property {string} fileName
 * @property {string} url  URL de objeto del MP3.
 * @property {ReadonlyArray<readonly [string, string]>} facts
 * @property {ReadonlyArray<readonly [string, string]>} technical
 */

/**
 * Panel del resultado: escucha previa, descarga y detalles técnicos.
 */
export class ResultPanel {
  /**
   * @param {object} elements
   * @param {HTMLElement} elements.heading
   * @param {HTMLElement} elements.facts
   * @param {HTMLAudioElement} elements.audio
   * @param {HTMLAnchorElement} elements.download
   * @param {HTMLButtonElement} elements.again
   * @param {HTMLElement} elements.technical
   * @param {() => void} onAgain
   */
  constructor(elements, onAgain) {
    /** @private */
    this.el = elements;
    elements.again.addEventListener('click', onAgain);
  }

  get heading() {
    return this.el.heading;
  }

  /** @param {ResultViewModel} model */
  show(model) {
    this.el.heading.textContent = model.fileName;
    renderFacts(this.el.facts, model.facts);
    renderFacts(this.el.technical, model.technical);
    this.el.audio.src = model.url;
    this.el.download.href = model.url;
    this.el.download.download = model.fileName;
  }

  /** Suelta la referencia al MP3 anterior. */
  clear() {
    this.el.audio.pause();
    this.el.audio.removeAttribute('src');
    this.el.audio.load();
    this.el.download.removeAttribute('href');
  }
}
