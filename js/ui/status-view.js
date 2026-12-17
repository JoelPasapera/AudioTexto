// @ts-check
/**
 * @typedef {'idle' | 'working' | 'done' | 'error'} PanelName
 */

/**
 * Muestra un único panel de estado a la vez y mueve el foco a su encabezado cuando el
 * cambio es importante para quien usa lector de pantalla o teclado.
 */
export class StatusView {
  /** @param {Readonly<Record<PanelName, HTMLElement>>} panels */
  constructor(panels) {
    /** @private */
    this.panels = panels;
  }

  /**
   * @param {PanelName} name
   * @param {HTMLElement | null} [focusTarget]
   */
  show(name, focusTarget = null) {
    for (const [key, panel] of Object.entries(this.panels)) panel.hidden = key !== name;
    focusTarget?.focus();
  }
}
