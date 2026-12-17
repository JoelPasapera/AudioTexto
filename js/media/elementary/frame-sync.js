// @ts-check
import { parseMp3FrameHeader } from '../codecs/mp3-header.js';
import { parseAdtsHeader } from './adts-header.js';

/**
 * Sincronía de los flujos de audio «elementales» (sin contenedor): MP3 y AAC en ADTS.
 *
 * Los dos empiezan cada frame con un patrón de 0xFF y unos bits fijos, y la cabecera dice
 * cuánto mide el frame. Un 0xFF suelto en los datos puede parecer una cabecera, así que una
 * posición solo se acepta si el frame siguiente también es válido y coherente (misma
 * versión y frecuencia), o si el frame termina justo donde termina el archivo.
 *
 * @typedef {'mp3' | 'adts'} FramedKind
 *
 * @typedef {object} FrameMatch
 * @property {FramedKind} kind
 * @property {number} offset  Posición del primer frame dentro de los bytes examinados.
 */

/**
 * ¿Hay en `at` un frame de `kind` seguido de otro coherente?
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {FramedKind} kind
 * @param {boolean} endsFile  Si `bytes` llega hasta el final del archivo.
 * @returns {boolean}
 */
export function isFrameRun(bytes, at, kind, endsFile) {
  if (kind === 'mp3') {
    const first = parseMp3FrameHeader(bytes, at);
    if (first === null || first.frameBytes === 0) return false;
    const nextAt = at + first.frameBytes;
    if (endsFile && nextAt === bytes.length) return true;
    const next = parseMp3FrameHeader(bytes, nextAt);
    return next !== null && next.version === first.version && next.sampleRate === first.sampleRate && next.channels === first.channels;
  }
  const first = parseAdtsHeader(bytes, at);
  if (first === null) return false;
  const nextAt = at + first.frameBytes;
  if (endsFile && nextAt === bytes.length) return true;
  const next = parseAdtsHeader(bytes, nextAt);
  return (
    next !== null &&
    next.objectType === first.objectType &&
    next.sampleRateIndex === first.sampleRateIndex &&
    next.channelConfiguration === first.channelConfiguration
  );
}

/**
 * Primera posición desde `from` donde empiezan frames de MP3 o de ADTS.
 * @param {Uint8Array} bytes
 * @param {number} from
 * @param {boolean} endsFile
 * @param {FramedKind | null} [only]  Buscar solo este tipo.
 * @returns {FrameMatch | null}
 */
export function findFrameRun(bytes, from, endsFile, only = null) {
  for (let at = from; at + 4 <= bytes.length; at++) {
    if (bytes[at] !== 0xff) continue;
    if (only !== 'adts' && isFrameRun(bytes, at, 'mp3', endsFile)) return { kind: 'mp3', offset: at };
    if (only !== 'mp3' && isFrameRun(bytes, at, 'adts', endsFile)) return { kind: 'adts', offset: at };
  }
  return null;
}
