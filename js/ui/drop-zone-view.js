// @ts-check
/**
 * @typedef {'idle' | 'working' | 'done' | 'error'} StillState
 */

/** Posición vertical de la superficie del líquido para 0 % y 100 % (unidades del SVG). */
const EMPTY_Y = 214;
const FULL_Y = 76;

/** @type {Readonly<Record<StillState, readonly [string, string]>>} */
const PROMPTS = Object.freeze({
  idle: ['Suelta aquí un video', 'o haz clic para elegirlo'],
  working: ['Convirtiendo a MP3', 'Puedes cancelar cuando quieras'],
  done: ['MP3 listo', 'Suelta otro archivo para convertirlo'],
  error: ['No se pudo convertir', 'Suelta otro archivo para intentarlo'],
});

/**
 * El matraz: recibe archivos (clic, teclado o arrastre) y muestra el avance como el
 * nivel del líquido.
 */
export class DropZoneView {
  /**
   * @param {object} elements
   * @param {HTMLLabelElement} elements.zone
   * @param {HTMLInputElement} elements.input
   * @param {SVGGElement} elements.liquid
   * @param {HTMLElement} elements.reading
   * @param {HTMLElement} elements.title
   * @param {HTMLElement} elements.hint
   * @param {(file: File) => void} onFile
   */
  constructor(elements, onFile) {
    /** @private */
    this.el = elements;
    /** @private */
    this.onFile = onFile;
    /** @private */
    this.dragDepth = 0;

    elements.input.addEventListener('change', () => {
      const file = elements.input.files?.[0];
      elements.input.value = '';
      if (file !== undefined) this.onFile(file);
    });
    // Se acepta soltar en toda la página: así un archivo soltado fuera del matraz no
    // hace que el navegador lo abra y abandone la aplicación.
    window.addEventListener('dragenter', (event) => this.onDragEnter(event));
    window.addEventListener('dragover', (event) => event.preventDefault());
    window.addEventListener('dragleave', () => this.onDragLeave());
    window.addEventListener('drop', (event) => this.onDrop(event));
  }

  /** @param {StillState} state */
  setState(state) {
    this.el.zone.dataset.state = state;
    const [title, hint] = PROMPTS[state];
    this.el.title.textContent = title;
    this.el.hint.textContent = hint;
  }

  /** @param {number} fraction  0..1 */
  setLevel(fraction) {
    const level = Math.min(1, Math.max(0, fraction));
    this.el.liquid.style.transform = `translateY(${EMPTY_Y - level * (EMPTY_Y - FULL_Y)}px)`;
  }

  /** @param {string | null} text */
  setReading(text) {
    this.el.reading.hidden = text === null;
    this.el.reading.textContent = text ?? '';
  }

  /** @param {boolean} busy */
  setBusy(busy) {
    this.el.input.disabled = busy;
  }

  /**
   * @private
   * @param {DragEvent} event
   */
  onDragEnter(event) {
    event.preventDefault();
    this.dragDepth++;
    if (!this.el.input.disabled) this.el.zone.dataset.dragging = '';
  }

  /** @private */
  onDragLeave() {
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) delete this.el.zone.dataset.dragging;
  }

  /**
   * @private
   * @param {DragEvent} event
   */
  onDrop(event) {
    event.preventDefault();
    this.dragDepth = 0;
    delete this.el.zone.dataset.dragging;
    if (this.el.input.disabled) return;
    const file = event.dataTransfer?.files[0];
    if (file !== undefined) this.onFile(file);
  }
}
