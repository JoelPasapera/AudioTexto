// @ts-check
/**
 * Panel de avance: archivo, origen detectado y los dos medidores (lectura y escritura).
 */
export class ProgressPanel {
  /**
   * @param {object} elements
   * @param {HTMLElement} elements.file
   * @param {HTMLElement} elements.source
   * @param {HTMLProgressElement} elements.readBar
   * @param {HTMLElement} elements.readValue
   * @param {HTMLProgressElement} elements.encodeBar
   * @param {HTMLElement} elements.encodeValue
   * @param {HTMLButtonElement} elements.cancel
   * @param {() => void} onCancel
   */
  constructor(elements, onCancel) {
    /** @private */
    this.el = elements;
    elements.cancel.addEventListener('click', onCancel);
  }

  /** @param {string} fileName */
  start(fileName) {
    this.el.file.textContent = fileName;
    this.el.source.textContent = '';
    this.update(0, 0);
  }

  /** @param {string} description */
  showSource(description) {
    this.el.source.textContent = description;
  }

  /**
   * @param {number} readFraction
   * @param {number} encodeFraction
   */
  update(readFraction, encodeFraction) {
    this.el.readBar.value = readFraction;
    this.el.readValue.textContent = `${Math.floor(readFraction * 100)} %`;
    this.el.encodeBar.value = encodeFraction;
    this.el.encodeValue.textContent = `${Math.floor(encodeFraction * 100)} %`;
  }
}
