// @ts-check
/**
 * Idiomas ofrecidos para transcribir y los locales que se prueban, en orden, al buscar un
 * paquete de reconocimiento local (cada navegador publica variantes distintas).
 * @typedef {{ id: string, label: string, locales: readonly string[] }} TranscriptionLanguage
 */

/** @type {ReadonlyArray<TranscriptionLanguage>} */
export const TRANSCRIPTION_LANGUAGES = Object.freeze([
  { id: 'es', label: 'Español', locales: ['es-ES', 'es-US', 'es-MX', 'es-419', 'es'] },
  { id: 'en', label: 'Inglés', locales: ['en-US', 'en-GB', 'en'] },
  { id: 'pt', label: 'Portugués', locales: ['pt-BR', 'pt-PT', 'pt'] },
  { id: 'fr', label: 'Francés', locales: ['fr-FR', 'fr'] },
  { id: 'it', label: 'Italiano', locales: ['it-IT', 'it'] },
  { id: 'de', label: 'Alemán', locales: ['de-DE', 'de'] },
]);

/**
 * @param {string} id
 * @returns {TranscriptionLanguage}
 */
export function languageById(id) {
  return TRANSCRIPTION_LANGUAGES.find((language) => language.id === id) ?? TRANSCRIPTION_LANGUAGES[0];
}
