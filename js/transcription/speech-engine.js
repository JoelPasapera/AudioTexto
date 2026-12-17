// @ts-check
/** @import { SpeechAvailability, SpeechRecognitionConstructor, SpeechRecognitionLike } from './speech-types.js' */

/** Algunas implementaciones tardan o no responden: pasado este plazo se da por no disponible. */
const AVAILABILITY_TIMEOUT_MS = 8000;
/** Descargar un paquete de idioma puede tardar; más allá de esto se considera fallido. */
const INSTALL_TIMEOUT_MS = 180000;

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {T} fallback
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, fallback) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return /** @type {Promise<T>} */ (Promise.race([promise.catch(() => fallback), timeout])).finally(() => clearTimeout(timer));
}

/**
 * Acceso al reconocimiento de voz local del navegador (Web Speech con processLocally).
 *
 * Solo admite implementaciones capaces de reconocer en el equipo; el reconocimiento en la
 * nube nunca se usa, porque enviaría el audio a un servidor externo.
 */
export class SpeechEngine {
  /** @param {SpeechRecognitionConstructor | null} recognition */
  constructor(recognition) {
    /** @private */
    this.Recognition = recognition;
  }

  /**
   * Busca en el entorno global una implementación con reconocimiento local.
   * @returns {SpeechEngine}
   */
  static fromGlobal() {
    const scope = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis));
    const candidate = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
    if (typeof candidate !== 'function') return new SpeechEngine(null);
    const recognition = /** @type {SpeechRecognitionConstructor} */ (candidate);
    const prototype = /** @type {{ prototype: object }} */ (/** @type {unknown} */ (candidate)).prototype;
    const local = 'processLocally' in prototype && typeof recognition.available === 'function' && typeof recognition.install === 'function';
    return new SpeechEngine(local ? recognition : null);
  }

  get supported() {
    return this.Recognition !== null;
  }

  /**
   * Primer locale de la lista con reconocimiento local posible (ya instalado o descargable).
   * @param {readonly string[]} locales
   * @returns {Promise<{ locale: string, availability: SpeechAvailability } | null>}
   */
  async resolve(locales) {
    const Recognition = this.Recognition;
    if (Recognition === null) return null;
    for (const locale of locales) {
      /** @type {SpeechAvailability} */
      const unavailable = 'unavailable';
      const availability = await withTimeout(Recognition.available({ langs: [locale], processLocally: true }), AVAILABILITY_TIMEOUT_MS, unavailable);
      if (availability !== 'unavailable') return { locale, availability };
    }
    return null;
  }

  /**
   * Pide al navegador el paquete de idioma (se descarga una sola vez).
   * @param {string} locale
   * @returns {Promise<boolean>}
   */
  install(locale) {
    const Recognition = this.Recognition;
    if (Recognition === null) return Promise.resolve(false);
    return withTimeout(Recognition.install({ langs: [locale], processLocally: true }), INSTALL_TIMEOUT_MS, false);
  }

  /** @returns {SpeechRecognitionLike} */
  createRecognition() {
    if (this.Recognition === null) throw new Error('El navegador no tiene reconocimiento de voz local.');
    return new this.Recognition();
  }
}
