// @ts-check
/**
 * Subconjunto de la API Web Speech que usa la transcripción. Los tipos de TypeScript aún no
 * describen el reconocimiento local (processLocally, available, install) ni start(pista).
 *
 * @typedef {'available' | 'downloadable' | 'downloading' | 'unavailable'} SpeechAvailability
 *
 * @typedef {ArrayLike<{ transcript: string }> & { isFinal: boolean }} SpeechResultLike
 *
 * @typedef {object} SpeechResultEventLike
 * @property {number} resultIndex
 * @property {ArrayLike<SpeechResultLike>} results
 *
 * @typedef {object} SpeechErrorEventLike
 * @property {string} error
 * @property {string} [message]
 *
 * @typedef {object} SpeechRecognitionLike
 * @property {string} lang
 * @property {boolean} continuous
 * @property {boolean} interimResults
 * @property {number} maxAlternatives
 * @property {boolean} processLocally
 * @property {(track?: MediaStreamTrack) => void} start
 * @property {() => void} stop
 * @property {() => void} abort
 * @property {((event: SpeechResultEventLike) => void) | null} onresult
 * @property {((event: SpeechErrorEventLike) => void) | null} onerror
 * @property {(() => void) | null} onend
 *
 * @typedef {{ langs: string[], processLocally: boolean }} SpeechLanguageOptions
 *
 * @typedef {object} SpeechRecognitionStatics
 * @property {(options: SpeechLanguageOptions) => Promise<SpeechAvailability>} available
 * @property {(options: SpeechLanguageOptions) => Promise<boolean>} install
 *
 * @typedef {(new () => SpeechRecognitionLike) & SpeechRecognitionStatics} SpeechRecognitionConstructor
 */

export {};
