// @ts-check
/**
 * Panel de error: qué pasó y cómo seguir.
 */
export class ErrorPanel {
  /**
   * @param {object} elements
   * @param {HTMLElement} elements.title
   * @param {HTMLElement} elements.text
   * @param {HTMLButtonElement} elements.retry
   * @param {() => void} onRetry
   */
  constructor(elements, onRetry) {
    /** @private */
    this.el = elements;
    elements.retry.addEventListener('click', onRetry);
  }

  get heading() {
    return this.el.title;
  }

  /**
   * @param {string} title
   * @param {string} text
   */
  show(title, text) {
    this.el.title.textContent = title;
    this.el.text.textContent = text;
  }
}
