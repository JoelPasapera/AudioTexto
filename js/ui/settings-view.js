// @ts-check
/**
 * Formulario de ajustes: lee los valores elegidos y se bloquea durante la conversión.
 */
export class SettingsView {
  /** @param {HTMLFormElement} form */
  constructor(form) {
    /** @private */
    this.form = form;
  }

  /**
   * Valores elegidos. Lee las opciones marcadas directamente (y no con FormData) para que
   * funcione también con el formulario deshabilitado.
   * @returns {{ bitrateKbps: unknown, channelPreference: unknown, ratePreference: unknown, speed: unknown }}
   */
  read() {
    return {
      bitrateKbps: this.checked('bitrateKbps'),
      channelPreference: this.checked('channelPreference'),
      ratePreference: this.checked('ratePreference'),
      speed: this.checked('speed'),
    };
  }

  /**
   * @private
   * @param {string} name
   * @returns {string | null}
   */
  checked(name) {
    const input = this.form.querySelector(`input[name="${name}"]:checked`);
    return input instanceof HTMLInputElement ? input.value : null;
  }

  /** @param {boolean} disabled */
  setDisabled(disabled) {
    for (const fieldset of this.form.querySelectorAll('fieldset')) fieldset.disabled = disabled;
  }
}
