// @ts-check
/** @import { ByteSource } from '../byte-source.js' */

/** Etiquetas seguidas que se saltan como mucho (algunos programas apilan varias). */
const MAX_TAGS = 16;

/**
 * Salta las etiquetas ID3v2 que haya en `position` (lo normal en MP3, y a veces en AAC ADTS
 * y FLAC). Cabecera de 10 bytes: «ID3», versión, banderas y tamaño en 4 bytes de 7 bits
 * («syncsafe»); con la bandera 0x10 hay además un pie de 10 bytes.
 * @param {ByteSource} reader
 * @param {number} position
 * @returns {Promise<number>} Posición tras la última etiqueta (la misma si no había ninguna).
 */
export async function skipId3v2(reader, position) {
  let at = position;
  for (let n = 0; n < MAX_TAGS; n++) {
    const head = await reader.read(at, 10);
    if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return at;
    const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    const footer = (head[5] & 0x10) !== 0 ? 10 : 0;
    at += 10 + size + footer;
  }
  return at;
}
