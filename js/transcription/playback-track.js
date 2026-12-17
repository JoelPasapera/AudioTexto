// @ts-check
/** Margen entre abrir el reconocimiento y empezar a sonar, para no perder las primeras palabras. */
const LEAD_IN_MS = 250;

/** `HTMLMediaElement.HAVE_METADATA`: el elemento ya conoce la duración. */
const HAVE_METADATA = 1;

/**
 * Convierte un audio en una pista en vivo: un elemento multimedia lo reproduce en tiempo
 * real y Web Audio lleva su salida a un MediaStreamAudioDestinationNode (y, si se pide,
 * también a los altavoces). El reconocimiento de voz del navegador solo acepta pistas en
 * vivo, no archivos.
 *
 * El elemento decodifica sobre la marcha, a trozos, así que la memoria no depende de la
 * duración. Decodificar el MP3 entero a un AudioBuffer, en cambio, costaría 1.3 GB por hora
 * de estéreo a 44.1 kHz (más la copia del MP3), y en móviles bastaría para tumbar la pestaña.
 */
export class PlaybackTrack {
  /**
   * @param {AudioContext} context
   * @param {HTMLMediaElement} media  Elemento sin fuente; la pista lo gobierna hasta `close`.
   * @param {Blob} audio
   * @param {boolean} audible  Si además se oye mientras se transcribe.
   */
  constructor(context, media, audio, audible) {
    /** @private @readonly */
    this.media = media;
    /** @private @readonly Una vez conectado a Web Audio, el elemento solo suena por el grafo. */
    this.source = context.createMediaElementSource(media);
    /** @private @readonly */
    this.destination = context.createMediaStreamDestination();
    this.source.connect(this.destination);
    if (audible) this.source.connect(context.destination);
    /** @readonly */
    this.track = this.destination.stream.getAudioTracks()[0];
    /** @type {Error | null} Por qué no se pudo leer o reproducir el audio, si falló. */
    this.failure = null;
    /** @private @type {ReturnType<typeof setTimeout> | null} Arranque diferido de `play`. */
    this.leadIn = null;
    /** @private Detenida a propósito: lo que falle después ya no es un fallo. */
    this.stopped = false;
    /** @private */
    this.closed = false;
    /** @private @type {() => void} */
    this.finish = () => {};
    /** Se resuelve cuando el audio termina, se detiene o falla. */
    this.ended = new Promise((resolve) => {
      this.finish = () => resolve(undefined);
    });
    media.onended = () => this.finish();
    media.onerror = () => this.fail(describeMediaError(media));
    /** @private @readonly La URL se crea al final: si algo de arriba falla, no queda colgada. */
    this.url = URL.createObjectURL(audio);
    media.preload = 'auto';
    media.src = this.url;
  }

  /**
   * Espera a que el elemento conozca el audio (y su duración).
   * @returns {Promise<void>} Rechaza con el motivo si no lo puede leer.
   */
  ready() {
    const media = this.media;
    if (media.readyState >= HAVE_METADATA) return Promise.resolve();
    return new Promise((resolve, reject) => {
      media.addEventListener('loadedmetadata', () => resolve(), { once: true });
      void this.ended.then(() => reject(this.failure ?? new Error('Se detuvo antes de cargar el audio.')));
    });
  }

  /** Duración en segundos (0 mientras no se conozca). */
  get duration() {
    const duration = this.media.duration;
    return Number.isFinite(duration) ? duration : 0;
  }

  /** Posición de reproducción en segundos. */
  get position() {
    return Math.max(0, Math.min(this.duration, this.media.currentTime));
  }

  /** Empieza a sonar tras un margen, para que el reconocimiento ya esté escuchando. */
  play() {
    if (this.stopped || this.leadIn !== null) return;
    this.leadIn = setTimeout(() => {
      this.media.play().catch((error) => this.fail(error instanceof Error ? error.message : String(error)));
    }, LEAD_IN_MS);
  }

  /** Corta la reproducción; la pista sigue viva (en silencio) hasta `close`. */
  stop() {
    this.stopped = true;
    if (this.leadIn !== null) clearTimeout(this.leadIn);
    this.media.pause();
    this.finish();
  }

  /** Libera la pista, el elemento y la URL del audio. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.stop();
    this.track.stop();
    this.source.disconnect();
    const media = this.media;
    media.onended = null;
    media.onerror = null;
    // Sin fuente, `load` vacía el elemento y suelta el decodificador y lo que tuviera en búfer.
    media.removeAttribute('src');
    media.load();
    URL.revokeObjectURL(this.url);
  }

  /**
   * @private
   * @param {string} detail
   */
  fail(detail) {
    if (this.stopped) return;
    this.failure = new Error(detail);
    this.finish();
  }
}

/**
 * @param {HTMLMediaElement} media
 * @returns {string}
 */
function describeMediaError(media) {
  const error = media.error;
  if (error === null) return 'El elemento de audio falló sin detalle.';
  return error.message !== '' ? `${error.message} (código ${error.code})` : `Código de error ${error.code}`;
}
