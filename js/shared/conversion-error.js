// @ts-check
/**
 * Motivos de fallo de una conversión. La interfaz traduce cada código a un mensaje.
 * `unsupported-codec`: este navegador no decodifica el códec (quizá otro sí).
 * `no-browser-decoder`: ningún navegador lo decodifica (Windows Media).
 * @typedef {'cancelled' | 'no-audio' | 'unsupported-format' | 'unsupported-codec' | 'no-browser-decoder' | 'decode-failed' | 'encode-failed' | 'unsupported-browser'} ConversionErrorCode
 */

export class ConversionError extends Error {
  /**
   * @param {ConversionErrorCode} code
   * @param {string} [detail]  Información técnica para el registro o los detalles.
   * @param {string | null} [codecName]  Códec de origen, si se conoce.
   */
  constructor(code, detail = '', codecName = null) {
    super(detail || code);
    this.name = 'ConversionError';
    /** @readonly */
    this.code = code;
    /** @readonly */
    this.codecName = codecName;
  }
}
