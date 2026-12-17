// @ts-check
/**
 * Motivos de fallo de una transcripción. La interfaz traduce cada código a un mensaje.
 * @typedef {'unsupported-browser' | 'language-unavailable' | 'install-failed' | 'decode-failed' | 'not-allowed' | 'recognition-failed'} TranscriptionErrorCode
 */

export class TranscriptionError extends Error {
  /**
   * @param {TranscriptionErrorCode} code
   * @param {string} [detail]  Dato para el mensaje (p. ej. el idioma) o información técnica.
   */
  constructor(code, detail = '') {
    super(detail || code);
    this.name = 'TranscriptionError';
    /** @readonly */
    this.code = code;
    /** @readonly */
    this.detail = detail;
  }
}
