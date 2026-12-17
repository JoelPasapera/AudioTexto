// @ts-check
import { CONTEXT_AFTER_FRAMES, CONTEXT_BEFORE_FRAMES, Mp3Encoder, SAMPLES_PER_FRAME } from '../codec/mp3/mp3-encoder.js';
import { WasmMp3Encoder, compileEncoderModule, segmentSamples } from '../codec/mp3/wasm/wasm-mp3-encoder.js';
import { ResamplingKernel } from '../dsp/resampling-kernel.js';
import { transferables } from '../shared/transfer.js';
/** @import { EncodeEvent, EncodeJob, EncoderEngine, EncoderRequest } from './protocol.js' */

/**
 * Worker de codificación: recibe un segmento de PCM con su contexto (dos frames antes y uno
 * después), lo remuestrea si viene en otra frecuencia y devuelve los frames MP3. Los planos
 * de PCM se devuelven transferidos para que quien los envió los reutilice.
 *
 * Codifica con el codificador compilado a WebAssembly con SIMD (unas 3.5 veces más rápido)
 * si el navegador lo admite, y si no con la versión JavaScript: mismas decisiones y flujos
 * que encajan entre sí. Al arrancar compila el módulo; los trabajos que lleguen antes esperan.
 *
 * Atiende dos orígenes: el hilo principal (camino de respaldo con Web Audio) y, durante una
 * conversión normal, el worker de decodificación por el MessagePort que le presta el hilo
 * principal (`connect`). Cada respuesta vuelve por el mismo canal que trajo el trabajo.
 */

const scope = /** @type {DedicatedWorkerGlobalScope} */ (/** @type {unknown} */ (self));

/** Codificador WebAssembly, o null si el navegador no puede compilarlo. */
const wasmEncoder = compileEncoderModule()
  .then((module) => WasmMp3Encoder.instantiate(module))
  .catch(() => null);

/** @type {Mp3Encoder | null} */
let jsEncoder = null;
let jsEncoderKey = '';

/**
 * Codificador JavaScript, conservado entre segmentos mientras no cambie la configuración.
 * @param {EncodeJob} job
 * @returns {Mp3Encoder}
 */
function jsEncoderFor(job) {
  const key = `${job.sampleRate}:${job.channels}:${job.bitrateKbps}:${job.stereoMode}:${job.speed}`;
  if (jsEncoder === null || key !== jsEncoderKey) {
    jsEncoder = new Mp3Encoder({
      sampleRate: job.sampleRate,
      channels: job.channels,
      bitrateKbps: job.bitrateKbps,
      stereoMode: job.stereoMode,
      speed: job.speed,
    });
    jsEncoderKey = key;
  }
  return jsEncoder;
}

/** @type {Map<string, ResamplingKernel>} Núcleos por par de frecuencias (se construyen una vez). */
const kernels = new Map();
/** @type {Float32Array[]} */
let resampled = [];

/**
 * @param {number} sourceRate
 * @param {number} targetRate
 * @returns {ResamplingKernel}
 */
function kernelFor(sourceRate, targetRate) {
  const key = `${sourceRate}:${targetRate}`;
  let kernel = kernels.get(key);
  if (kernel === undefined) {
    kernel = new ResamplingKernel(sourceRate, targetRate);
    kernels.set(key, kernel);
  }
  return kernel;
}

/**
 * Codifica con WebAssembly. Con remuestreo, el PCM se remuestrea directamente sobre los
 * planos de entrada del módulo, sin copias intermedias.
 * @param {WasmMp3Encoder} encoder
 * @param {EncodeJob} job
 * @returns {Uint8Array<ArrayBuffer>}
 */
function encodeWithWasm(encoder, job) {
  encoder.configure(job);
  const resample = job.resample;
  if (resample === null) return encoder.encodeSegment(job.planes, job.startFrame, job.frameCount);
  const count = segmentSamples(job.frameCount);
  const inputs = encoder.inputPlanes(count);
  kernelFor(resample.sourceRate, job.sampleRate).render(job.planes, resample.inputStart, resample.outputStart, count, resample.outputLength, inputs, 0);
  return encoder.encodeInput(job.startFrame, job.frameCount, count);
}

/**
 * Codifica con la versión JavaScript.
 * @param {EncodeJob} job
 * @returns {Uint8Array<ArrayBuffer>}
 */
function encodeWithJs(job) {
  let pcm = job.planes;
  const resample = job.resample;
  if (resample !== null) {
    const count = (CONTEXT_BEFORE_FRAMES + job.frameCount + CONTEXT_AFTER_FRAMES) * SAMPLES_PER_FRAME;
    if (resampled.length !== job.channels || resampled[0].length < count) {
      resampled = Array.from({ length: job.channels }, () => new Float32Array(count));
    }
    kernelFor(resample.sourceRate, job.sampleRate).render(job.planes, resample.inputStart, resample.outputStart, count, resample.outputLength, resampled, 0);
    pcm = resampled;
  }
  return jsEncoderFor(job).encodeSegment(pcm, job.startFrame, job.frameCount);
}

/**
 * Codifica un segmento y responde por `reply`.
 * @param {EncodeJob} job
 * @param {(message: EncodeEvent, transfer: Transferable[]) => void} reply
 */
async function encodeSegment(job, reply) {
  const transfer = transferables(job.planes);
  try {
    const encoder = await wasmEncoder;
    /** @type {EncoderEngine} */
    const engine = encoder === null ? 'js' : 'wasm';
    const bytes = encoder === null ? encodeWithJs(job) : encodeWithWasm(encoder, job);
    reply({ type: 'encoded', segmentIndex: job.segmentIndex, bytes, planes: job.planes, engine }, [...transferables([bytes]), ...transfer]);
  } catch (error) {
    const detail = String(error instanceof Error ? error.message : error);
    reply({ type: 'failed', segmentIndex: job.segmentIndex, detail, planes: job.planes }, transfer);
  }
}

/** @type {MessagePort | null} Canal con el worker de decodificación de la conversión en curso. */
let decoderPort = null;

/** @param {MessagePort} port */
function connect(port) {
  disconnect();
  decoderPort = port;
  port.onmessage = (/** @type {MessageEvent<EncodeJob>} */ event) => {
    void encodeSegment(event.data, (message, transfer) => port.postMessage(message, transfer));
  };
}

function disconnect() {
  if (decoderPort === null) return;
  decoderPort.onmessage = null;
  decoderPort.close();
  decoderPort = null;
}

/** @param {MessageEvent<EncoderRequest>} event */
scope.onmessage = (event) => {
  const message = event.data;
  if (message.type === 'connect') {
    connect(message.port);
  } else if (message.type === 'disconnect') {
    disconnect();
  } else {
    void encodeSegment(message, (reply, transfer) => scope.postMessage(reply, transfer));
  }
};
