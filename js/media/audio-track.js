// @ts-check
/**
 * Tipos compartidos por los demultiplexores.
 *
 * @import { AdpcmFormat } from './adpcm/adpcm-format.js'
 * @import { PcmFormat } from './pcm/pcm-format.js'
 */

/**
 * Contenedores y flujos que se leen en el worker. `mp3`, `adts` y `flac` son flujos sin
 * contenedor (archivos .mp3, .aac y .flac).
 * @typedef {'mp4' | 'webm' | 'wav' | 'aiff' | 'ogg' | 'mp3' | 'adts' | 'flac'} ContainerKind
 *
 * Recorte exacto del audio decodificado (reproducción sin huecos): lo que el códec añade
 * al principio (retardo del codificador) y al final (relleno del último paquete o bloque)
 * y que el contenedor dice cómo quitar.
 * @typedef {object} FrameTrim
 * @property {number} skipFrames  Frames que se descartan al principio.
 * @property {number | null} totalFrames  Frames válidos tras el descarte (null: hasta el final).
 *
 * @typedef {object} AudioTrackInfo
 * @property {ContainerKind} container
 * @property {string} codecName  Nombre legible del códec (p. ej. "AAC-LC", "Opus", "PCM 16 bits").
 * @property {string | null} codec  Cadena de códec de WebCodecs, o null si no hay correspondencia.
 * @property {Uint8Array | undefined} description  Configuración específica del códec para WebCodecs.
 * @property {PcmFormat} [pcm]  Si el audio es PCM sin comprimir: se convierte sin decodificador
 *   y los lotes de `samples` son bytes de frames completos.
 * @property {AdpcmFormat} [adpcm]  Si el audio es ADPCM (de Microsoft o IMA): se decodifica aquí
 *   mismo y los lotes son bytes de bloques completos (salvo quizá el último del archivo).
 * @property {number[]} [channelPositions]  Altavoz de cada canal, como el bit SPEAKER_* de WAVE
 *   (0x1 delantero izquierdo, 0x2 derecho, 0x4 central, 0x8 LFE…; 0 si no se sabe), si el
 *   contenedor lo declara. Sin él, se supone el orden habitual de WAVE para ese número de canales.
 * @property {FrameTrim} [trim]  Recorte exacto, si el contenedor lo declara.
 * @property {boolean} [variableBitrate]  MP3 de bitrate variable (cabecera Xing o VBRI).
 * @property {number} [averageBitrateKbps]  MP3 de bitrate variable: la media que declara su cabecera.
 * @property {Uint8Array} [leadingFrame]  MP3: el frame de cabecera Xing/Info/VBRI del original,
 *   sin audio, que se antepone si el MP3 se copia tal cual (conserva la duración exacta y los
 *   datos de LAME para reproducir sin huecos).
 * @property {number} sampleRate
 * @property {number} channels
 * @property {number | null} durationSeconds
 *
 * @typedef {object} SampleBatch
 * @property {Uint8Array<ArrayBuffer>} data  Bytes de las muestras del lote.
 * @property {number[]} offsets  Inicio de cada muestra dentro de `data`.
 * @property {number[]} sizes
 * @property {number[]} timestamps  Marca de tiempo de cada muestra en microsegundos.
 * @property {number} bytePosition  Posición alcanzada en el archivo (para el progreso).
 * @property {number} [streamFrames]  En el último lote de una pista cuyo contenedor solo dice
 *   al final cuánto audio vale (la posición de gránulo de Ogg): los frames válidos, sin el
 *   relleno del último paquete.
 *
 * Pista encadenada tras otra en el mismo archivo (los flujos encadenados de Ogg): puede
 * cambiar de códec, de frecuencia o de canales.
 * @typedef {object} AudioLink
 * @property {AudioTrackInfo} track
 * @property {() => AsyncGenerator<SampleBatch, void, void>} samples  Se puede recorrer más de una vez.
 *
 * @typedef {object} AudioDemuxer
 * @property {AudioTrackInfo | null} audioTrack
 * @property {() => AsyncGenerator<SampleBatch, void, void>} samples
 * @property {() => Promise<AudioLink | null>} [nextLink]  La pista encadenada tras la última
 *   recorrida entera (con `samples` o la de otro `nextLink`), o null si no hay más.
 */

export {};
