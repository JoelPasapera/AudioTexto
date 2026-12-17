// @ts-check
/**
 * Tipos compartidos por los decodificadores (solo tipos).
 *
 * @import { Pulse } from '../../shared/pulse.js'
 */

/**
 * Destino del PCM decodificado, que recibe las muestras en orden y sin huecos, de una de
 * dos formas: copiándolas (`push`) o escribiéndolas el decodificador directamente en los
 * planos que le da el destino (`writable`, y `commit` al terminar de escribirlas).
 * @typedef {object} PcmSink
 * @property {boolean} started  Si ya se llamó a `begin`.
 * @property {(sampleRate: number, channels: number) => void} begin  Una vez, antes de entregar PCM.
 * @property {(planes: ReadonlyArray<Float32Array>, frames: number) => void} push  Un plano por canal.
 * @property {(frames: number) => Float32Array[]} writable  Planos (uno por canal, de `frames`
 *   muestras) donde escribir las siguientes; valen hasta el próximo `commit` o `push`.
 * @property {(frames: number) => void} commit  Confirma las muestras escritas en `writable`.
 */

/**
 * Contrapresión: cuándo conviene dejar de entregar PCM y con qué esperar.
 * @typedef {object} Backpressure
 * @property {() => boolean} saturated  Si los codificadores van atrasados.
 * @property {Pulse} pulse  Avisa de cualquier cambio (hay hueco, salió audio, terminó un tramo…).
 */

/**
 * Lo que los decodificadores usan de AudioDecoder (el real o un sustituto en las pruebas).
 * @typedef {object} AudioDecoderLike
 * @property {(config: AudioDecoderConfig) => void} configure
 * @property {(chunk: EncodedAudioChunk) => void} decode
 * @property {() => Promise<void>} flush
 * @property {() => void} close
 * @property {number} decodeQueueSize
 * @property {string} state
 * @property {((event: Event) => void) | null} ondequeue
 */

/**
 * Lo que los decodificadores usan de AudioData.
 * @typedef {object} AudioDataLike
 * @property {number} sampleRate
 * @property {number} numberOfChannels
 * @property {number} numberOfFrames
 * @property {(destination: Float32Array, options: { planeIndex: number, format: 'f32-planar' }) => void} copyTo
 * @property {() => void} close
 */

/**
 * @typedef {object} DecoderCallbacks
 * @property {(data: AudioDataLike) => void} output
 * @property {(error: unknown) => void} error
 *
 * Crea un decodificador ya enlazado a sus funciones de salida y de error.
 * @typedef {(callbacks: DecoderCallbacks) => AudioDecoderLike} DecoderFactory
 */

/**
 * Crea un paquete codificado (EncodedAudioChunk en el navegador).
 * @typedef {(timestamp: number, data: Uint8Array) => EncodedAudioChunk} ChunkFactory
 */

export {};
