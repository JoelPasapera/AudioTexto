// @ts-check
/**
 * Aviso asíncrono dentro de un mismo hilo: quien espera (`wait`) se despierta con el
 * siguiente `notify` o, como red de seguridad, al vencer un plazo.
 *
 * Sirve para la contrapresión: un bucle que no debe avanzar mientras otra parte está llena
 * espera aquí en lugar de sondear. Quien despierta debe volver a comprobar su condición:
 * puede despertar sin que haya cambiado nada (el plazo, u otro aviso).
 *
 * El plazo es un único temporizador compartido por todos los que esperan, que se arma con
 * el primero y no se cancela: crear y cancelar un temporizador por espera cuesta más que
 * la propia espera cuando se espera miles de veces por segundo. Si un aviso se perdiera,
 * el temporizador despierta a todos como mucho `timeoutMs` después.
 */
export class Pulse {
  constructor() {
    /** @private @type {Array<() => void>} */
    this.waiters = [];
    /** @private @type {ReturnType<typeof setTimeout> | null} */
    this.timer = null;
    /** @private @readonly */
    this.expire = () => {
      this.timer = null;
      this.notify();
    };
  }

  /**
   * Espera el siguiente aviso, como mucho unos `timeoutMs` milisegundos.
   * @param {number} [timeoutMs]
   * @returns {Promise<void>}
   */
  wait(timeoutMs = 100) {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      if (this.timer === null) this.timer = setTimeout(this.expire, timeoutMs);
    });
  }

  /** Despierta a todos los que esperan. */
  notify() {
    const waiters = this.waiters;
    if (waiters.length === 0) return;
    this.waiters = [];
    for (const wake of waiters) {
      wake();
    }
  }
}
