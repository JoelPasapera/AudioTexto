// @ts-check
import { ConversionError } from '../shared/conversion-error.js';
import { TranscriptionError } from '../shared/transcription-error.js';

/**
 * Texto para la interfaz a partir de un error: qué pasó y cómo seguir.
 * @param {unknown} error
 * @returns {{ title: string, text: string }}
 */
export function describeError(error) {
  if (!(error instanceof ConversionError)) {
    return {
      title: 'La conversión se interrumpió',
      text: `Detalle técnico: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  switch (error.code) {
    case 'no-audio':
      return { title: 'Este archivo no tiene audio', text: 'No contiene ninguna pista de sonido. Prueba con otro video.' };
    case 'unsupported-codec':
      return {
        title: 'Tu navegador no puede leer este audio',
        text: `El sonido está en ${error.codecName ?? 'un formato'} y este navegador no trae un decodificador para él. Prueba en otro navegador o con otro archivo.`,
      };
    case 'no-browser-decoder':
      return {
        title: 'Ningún navegador lee este audio',
        text: `El sonido está en ${error.codecName ?? 'un formato'}, que los navegadores no traen, así que no se puede convertir aquí. Conviértelo antes con otro programa (por ejemplo, a MP3 o WAV) o prueba con otro archivo.`,
      };
    case 'unsupported-format':
      return {
        title: 'No se reconoce el formato',
        text: 'Ni el lector propio ni el navegador pudieron abrir el archivo. Prueba con un video MP4, MOV, WebM o MKV, o con un audio MP3, M4A, WAV, FLAC u OGG.',
      };
    case 'decode-failed':
      return { title: 'El audio no se pudo decodificar', text: `El archivo puede estar dañado o incompleto. Detalle técnico: ${error.message}` };
    case 'encode-failed':
      return { title: 'Falló la escritura del MP3', text: `Detalle técnico: ${error.message}` };
    case 'unsupported-browser':
      return { title: 'Este navegador no puede convertir', text: 'Hacen falta Web Workers de módulo. Usa una versión reciente de Chrome, Edge, Firefox o Safari.' };
    case 'cancelled':
      return { title: 'Conversión cancelada', text: 'Suelta otro archivo cuando quieras.' };
  }
}

/**
 * Texto para el panel de transcripción a partir de un error.
 * @param {unknown} error
 * @returns {string}
 */
export function describeTranscriptionError(error) {
  if (!(error instanceof TranscriptionError)) {
    return `La transcripción se interrumpió. Detalle técnico: ${error instanceof Error ? error.message : String(error)}`;
  }
  const language = error.detail ? error.detail.toLocaleLowerCase() : 'este idioma';
  switch (error.code) {
    case 'unsupported-browser':
      return 'Este navegador no puede reconocer voz dentro del equipo. Funciona en versiones recientes de Chrome y Edge.';
    case 'language-unavailable':
      return `Tu navegador no tiene reconocimiento local para ${language}. Prueba con otro idioma o en otro navegador.`;
    case 'install-failed':
      return `No se pudo descargar el paquete de ${language}. Revisa la conexión y vuelve a intentarlo.`;
    case 'decode-failed':
      return 'No se pudo preparar el audio para transcribirlo.';
    case 'not-allowed':
      return 'El navegador no permitió usar el reconocimiento de voz en esta página.';
    case 'recognition-failed':
      return `El reconocimiento de voz se detuvo con un error (${error.detail || 'sin detalle'}). Lo transcrito hasta ese punto se conserva.`;
  }
}
