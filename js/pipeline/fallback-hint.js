// @ts-check
/** @import { AudioTrackInfo } from '../media/audio-track.js' */
/** @import { DetectedContainer } from '../media/container-sniffer.js' */

/**
 * Cómo puede seguir el hilo principal con Web Audio cuando el worker no puede con un archivo.
 *
 * Web Audio (`decodeAudioData`) solo acepta el archivo entero en memoria. Para no cargar un
 * archivo de cientos de MiB solo para descubrir que el navegador tampoco lo entiende, antes
 * se prueba con su principio, salvo cuando eso no sirve o no hace falta:
 *
 * - `probe`: primero el principio del archivo; si el navegador lo decodifica, el archivo
 *   entero. Para formatos desconocidos o códecs raros en contenedores que se leen de
 *   principio a fin (WAV, Matroska, Ogg, AMR…).
 * - `whole`: el archivo entero directamente. En MP4/MOV el índice puede ir al final (el
 *   principio solo no se puede decodificar), y un códec corriente al que solo le falta
 *   WebCodecs (navegadores anteriores a él) casi seguro lo decodifica Web Audio.
 * - `none`: ningún navegador lo decodifica (Windows Media): error inmediato, sin leer nada.
 * @typedef {'probe' | 'whole' | 'none'} FallbackHint
 */

/**
 * @param {DetectedContainer} kind  Contenedor reconocido.
 * @param {AudioTrackInfo | null} track  La pista, si se llegó a leer.
 * @returns {FallbackHint}
 */
export function fallbackHint(kind, track) {
  // Los nombres de códec de WMA los pone el propio lector (ASF, WAVE o A_MS/ACM).
  if (kind === 'asf' || (track !== null && track.codecName.startsWith('WMA'))) return 'none';
  if (kind === 'mp4') return 'whole';
  if (track !== null && track.codec !== null) return 'whole';
  return 'probe';
}
