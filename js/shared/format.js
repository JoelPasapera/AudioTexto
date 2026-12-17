// @ts-check
/**
 * Formato legible de magnitudes para la interfaz (funciones puras).
 */

/** Español latinoamericano: punto decimal, igual que las etiquetas de la página (44.1 kHz). */
const NUMBER = new Intl.NumberFormat('es-419', { maximumFractionDigits: 1 });

/**
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${NUMBER.format(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${NUMBER.format(bytes / 1024 ** 2)} MB`;
  return `${NUMBER.format(bytes / 1024 ** 3)} GB`;
}

/**
 * Duración como m:ss o h:mm:ss.
 * @param {number} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * @param {number} hertz
 * @returns {string}
 */
export function formatSampleRate(hertz) {
  return `${NUMBER.format(hertz / 1000)} kHz`;
}

/**
 * @param {number} channels
 * @returns {string}
 */
export function formatChannels(channels) {
  if (channels === 1) return 'mono';
  if (channels === 2) return 'estéreo';
  if (channels === 6) return '5.1';
  if (channels === 8) return '7.1';
  return `${channels} canales`;
}

/**
 * @param {number} ratio  Segundos de audio por segundo de proceso.
 * @returns {string}
 */
export function formatSpeed(ratio) {
  return `${NUMBER.format(ratio)}×`;
}

/**
 * Nombre del MP3 a partir del archivo de origen.
 * @param {string} sourceName
 * @returns {string}
 */
export function mp3FileName(sourceName) {
  const dot = sourceName.lastIndexOf('.');
  const base = dot > 0 ? sourceName.slice(0, dot) : sourceName;
  return `${base || 'audio'}.mp3`;
}

/**
 * @param {number} seconds
 * @returns {string}
 */
export function formatSeconds(seconds) {
  return `${NUMBER.format(seconds)} s`;
}
