// @ts-check
/**
 * Contrato de mensajes entre el hilo principal y los workers (solo tipos).
 *
 * @import { ChannelPreference, OutputFormat, SampleRatePreference } from '../codec/mp3/output-format.js'
 * @import { EncoderSpeed } from '../codec/mp3/mp3-encoder.js'
 * @import { ContainerKind } from '../media/audio-track.js'
 * @import { FallbackHint } from '../pipeline/fallback-hint.js'
 */

/**
 * Datos de la pista de audio de origen.
 * @typedef {object} SourceTrack
 * @property {ContainerKind | 'otro'} container  `otro`: lo leyó Web Audio, sin saber cuál era.
 * @property {string} codecName
 * @property {number} sampleRate
 * @property {number} channels
 * @property {number | null} durationSeconds
 */

/**
 * Audio MP3 de origen que se copia sin recodificar.
 * @typedef {object} CopiedMp3
 * @property {number} sampleRate
 * @property {1 | 2} channels
 * @property {number} bitrateKbps  Bitrate de los frames (la media, si es variable) con el que se
 *   decidió copiar; si el flujo resulta variable sin haberlo dicho, el aviso `mp3-header` trae
 *   la media real.
 * @property {boolean} variableBitrate
 * @property {'joint' | 'stereo'} stereoMode
 * @property {number} samplesPerFrame
 * @property {number | null} exactSamples  Muestras reales según la cabecera de LAME copiada
 *   (sin el retardo del codificador ni el relleno final), si la hay.
 */

/**
 * Hilo principal → worker de decodificación (un mensaje por conversión).
 *
 * El worker decodifica, corta el PCM en segmentos y los reparte él mismo entre los workers
 * de codificación, a los que habla por los `encoders` (un MessagePort por worker): el PCM
 * no pasa por el hilo principal, que solo recibe los segmentos MP3 ya codificados.
 *
 * @typedef {object} DecodeStartMessage
 * @property {'start'} type
 * @property {File} file
 * @property {SampleRatePreference} ratePreference
 * @property {ChannelPreference} channelPreference
 * @property {number} bitrateKbps
 * @property {EncoderSpeed} speed
 * @property {MessagePort[]} encoders  Uno por worker de codificación prestado a esta conversión.
 * @property {number} cores  Núcleos lógicos del equipo (para decidir cuántos decodificadores usar).
 *
 * @typedef {DecodeStartMessage} DecodeRequest
 */

/**
 * Worker de decodificación → hilo principal.
 * @typedef {{ type: 'track', track: SourceTrack }} TrackEvent
 * @typedef {{ type: 'format', format: OutputFormat, sourceSampleRate: number, sourceChannels: number }} FormatEvent
 * @typedef {{ type: 'progress', bytesRead: number, totalBytes: number, outputSamples: number }} ReadProgressEvent
 * @typedef {{ type: 'part', segmentIndex: number, bytes: Uint8Array<ArrayBuffer>, frames: number, engine: EncoderEngine }} PartEvent  Un segmento MP3 codificado.
 * El worker no puede con el archivo: el hilo principal recurre a Web Audio según `fallback`,
 * a la frecuencia original si se conoce (así no se remuestrea ni ocupa de más).
 * @typedef {{ type: 'unsupported', codecName: string | null, sampleRate: number | null, fallback: FallbackHint }} UnsupportedEvent
 * Cómo se obtuvo el PCM en el worker: con los decodificadores de WebCodecs, convirtiendo
 * directamente un PCM sin comprimir o decodificando aquí mismo un ADPCM.
 * @typedef {'WebCodecs' | 'PCM' | 'ADPCM'} DecoderKind
 * @typedef {{ type: 'done', outputSamples: number, segments: number, decoders: number, decoder: DecoderKind | null }} DecodeDoneEvent  `decoder` es null en una copia.
 * @typedef {{ type: 'error', code: 'no-audio' | 'decode-failed' | 'encode-failed', detail: string }} DecodeErrorEvent
 * @typedef {{ type: 'copy', source: CopiedMp3 }} CopyEvent  El audio se copiará en lugar de decodificarse.
 * @typedef {{ type: 'mp3', bytes: Uint8Array<ArrayBuffer>, frames: number }} Mp3BytesEvent  Frames MP3 copiados.
 * Al terminar una copia que resultó de bitrate variable y no traía cabecera: la cabecera Xing
 * escrita para ella, que va delante de todo lo copiado, y la media real del flujo.
 * @typedef {{ type: 'mp3-header', bytes: Uint8Array<ArrayBuffer>, averageBitrateKbps: number }} Mp3HeaderEvent
 * @typedef {TrackEvent | FormatEvent | ReadProgressEvent | PartEvent | UnsupportedEvent | DecodeDoneEvent | DecodeErrorEvent | CopyEvent | Mp3BytesEvent | Mp3HeaderEvent} DecodeEvent
 */

/**
 * Trabajos de codificación. Llegan al worker de codificación por su MessagePort (desde el
 * worker de decodificación) o, en el camino de respaldo con Web Audio, desde el hilo principal.
 *
 * Sin remuestreo, `planes` lleva dos frames de contexto previo, `frameCount` frames a
 * codificar y un frame de anticipación (ver CONTEXT_BEFORE_FRAMES y CONTEXT_AFTER_FRAMES del
 * codificador). Con remuestreo, `planes` trae la entrada en su frecuencia original que usan
 * esas mismas salidas, y el worker la remuestrea antes de codificar.
 *
 * @typedef {object} EncodeResampling
 * @property {number} sourceRate  Frecuencia de `planes`.
 * @property {number} inputStart  Muestra absoluta de entrada en `planes[c][0]`.
 * @property {number} outputStart  Muestra absoluta de salida donde empieza el contexto previo.
 * @property {number} outputLength  Muestras de salida del flujo (Infinity si aún no se conoce).
 *
 * @typedef {object} EncodeJob
 * @property {'encode'} type
 * @property {number} segmentIndex
 * @property {number} startFrame
 * @property {number} frameCount
 * @property {Float32Array[]} planes
 * @property {number} sampleRate
 * @property {1 | 2} channels
 * @property {number} bitrateKbps
 * @property {'joint' | 'stereo'} stereoMode
 * @property {EncoderSpeed} speed
 * @property {EncodeResampling | null} resample
 *
 * Motor que codificó un segmento: WebAssembly con SIMD o, si el navegador no lo admite, JavaScript.
 * @typedef {'wasm' | 'js'} EncoderEngine
 *
 * @typedef {{ type: 'encoded', segmentIndex: number, bytes: Uint8Array<ArrayBuffer>, planes: Float32Array[], engine: EncoderEngine }} EncodedEvent
 * @typedef {{ type: 'failed', segmentIndex: number, detail: string, planes: Float32Array[] }} EncodeFailedEvent
 * @typedef {EncodedEvent | EncodeFailedEvent} EncodeEvent
 */

/**
 * Hilo principal → worker de codificación: le presta (o le retira) un canal directo con el
 * worker de decodificación de la conversión en curso.
 * @typedef {{ type: 'connect', port: MessagePort }} EncoderConnectMessage
 * @typedef {{ type: 'disconnect' }} EncoderDisconnectMessage
 * @typedef {EncodeJob | EncoderConnectMessage | EncoderDisconnectMessage} EncoderRequest
 */

export {};
