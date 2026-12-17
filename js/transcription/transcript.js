// @ts-check
import { formatDuration } from '../shared/format.js';

/**
 * Fragmento reconocido. Las marcas de tiempo son aproximadas: salen de la posición de
 * reproducción cuando el motor entrega el texto.
 * @typedef {object} TranscriptSegment
 * @property {number} start  Segundos.
 * @property {number} end  Segundos.
 * @property {string} text
 */

/** Una pausa así de larga entre fragmentos abre un párrafo nuevo. */
const PARAGRAPH_GAP_SECONDS = 2.5;

/**
 * @param {string} text
 * @returns {string}
 */
function capitalize(text) {
  return text.length === 0 ? text : text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/** Transcripción acumulada y sus formatos de salida. */
export class Transcript {
  constructor() {
    /** @type {TranscriptSegment[]} */
    this.segments = [];
  }

  /** @param {TranscriptSegment} segment */
  add(segment) {
    this.segments.push(segment);
  }

  get isEmpty() {
    return this.segments.length === 0;
  }

  /**
   * Texto corrido, con un párrafo nuevo tras cada pausa larga.
   * @returns {string}
   */
  toText() {
    /** @type {string[]} */
    const paragraphs = [];
    /** @type {string[]} */
    let current = [];
    this.segments.forEach((segment, i) => {
      if (i > 0 && segment.start - this.segments[i - 1].end >= PARAGRAPH_GAP_SECONDS) {
        paragraphs.push(current.join(' '));
        current = [];
      }
      current.push(segment.text);
    });
    if (current.length > 0) paragraphs.push(current.join(' '));
    return paragraphs.map(capitalize).join('\n\n');
  }

  /**
   * Una línea por fragmento con su marca de tiempo aproximada.
   * @returns {string}
   */
  toTimestampedText() {
    return this.segments.map((segment) => `[${formatDuration(segment.start)}] ${capitalize(segment.text)}`).join('\n');
  }
}
