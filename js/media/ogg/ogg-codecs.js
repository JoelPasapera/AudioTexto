// @ts-check
/**
 * Lo que hace falta de cada códec dentro de Ogg: reconocerlo por su primer paquete, cuántos
 * paquetes de cabecera lleva y la `description` que espera WebCodecs (la duración de cada
 * paquete Opus está en codecs/opus-packet.js). Los demás códecs de audio de Ogg se reconocen
 * solo para avisar de que no se leen.
 *
 * @typedef {object} OggStreamInfo
 * @property {'opus' | 'vorbis'} codec
 * @property {string} codecName
 * @property {number} headerPackets  Paquetes de cabecera antes del audio.
 * @property {number} sampleRate  Frecuencia del audio decodificado.
 * @property {number} channels
 * @property {number} preSkip  Muestras iniciales que el decodificador descarta (Opus).
 */

/** Opus decodifica siempre a 48 kHz. */
const OPUS_RATE = 48000;

/**
 * Identifica el códec por el primer paquete de un flujo lógico.
 * @param {Uint8Array} packet
 * @returns {OggStreamInfo | null}  null si no es Opus ni Vorbis.
 */
export function identifyStream(packet) {
  if (startsWith(packet, 'OpusHead') && packet.length >= 19) {
    return {
      codec: 'opus',
      codecName: 'Opus',
      headerPackets: 2, // OpusHead y OpusTags
      sampleRate: OPUS_RATE,
      channels: packet[9],
      preSkip: packet[10] | (packet[11] << 8),
    };
  }
  if (packet.length >= 30 && packet[0] === 1 && startsWith(packet.subarray(1), 'vorbis')) {
    return {
      codec: 'vorbis',
      codecName: 'Vorbis',
      headerPackets: 3, // identificación, comentarios y configuración
      sampleRate: (packet[12] | (packet[13] << 8) | (packet[14] << 16) | (packet[15] << 24)) >>> 0,
      channels: packet[11],
      preSkip: 0,
    };
  }
  return null;
}

/**
 * Códecs de audio que pueden ir en Ogg pero que aquí no se leen, por la firma de su primer
 * paquete (para avisar en lugar de saltarse su audio sin decir nada).
 * @type {ReadonlyArray<readonly [string, string]>}
 */
const OTHER_AUDIO = [
  ['Speex   ', 'Speex'],
  ['\x7fFLAC', 'FLAC en Ogg'],
  ['PCM     ', 'PCM en Ogg'],
  ['CELT    ', 'CELT'],
];

/**
 * Nombre del códec de audio de un flujo que no es Opus ni Vorbis, o null si no es audio
 * conocido (video, esqueleto, subtítulos…).
 * @param {Uint8Array} packet  Primer paquete del flujo.
 * @returns {string | null}
 */
export function otherAudioCodec(packet) {
  for (const [signature, name] of OTHER_AUDIO) {
    if (startsWith(packet, signature)) return name;
  }
  return null;
}

/**
 * `description` de WebCodecs a partir de los paquetes de cabecera: OpusHead tal cual para
 * Opus; para Vorbis, los tres paquetes con el empaquetado de Xiph (como el CodecPrivate de
 * Matroska): número de paquetes − 1, los tamaños de los dos primeros y los tres seguidos.
 * @param {OggStreamInfo} info
 * @param {ReadonlyArray<Uint8Array>} headers
 * @returns {Uint8Array}
 */
export function descriptionFor(info, headers) {
  if (info.codec === 'opus') return headers[0];
  /** @type {number[]} */
  const lacing = [2];
  for (const packet of headers.slice(0, 2)) {
    let size = packet.length;
    while (size >= 255) {
      lacing.push(255);
      size -= 255;
    }
    lacing.push(size);
  }
  const total = lacing.length + headers.reduce((sum, packet) => sum + packet.length, 0);
  const description = new Uint8Array(total);
  description.set(lacing, 0);
  let at = lacing.length;
  for (const packet of headers) {
    description.set(packet, at);
    at += packet.length;
  }
  return description;
}

/**
 * @param {Uint8Array} bytes
 * @param {string} text  ASCII.
 * @returns {boolean}
 */
function startsWith(bytes, text) {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}
