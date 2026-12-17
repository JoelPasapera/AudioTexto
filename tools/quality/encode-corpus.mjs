// @ts-check
/**
 * Codifica archivos WAV con el codificador del proyecto, para medir su calidad con
 * `measure.py` (ver tools/quality/README.md).
 *
 * Uso:
 *   node tools/quality/encode-corpus.mjs --label actual --kbps 64,128,192 --out salida corpus/*.wav
 *
 * Opciones:
 *   --label <nombre>   Etiqueta de la versión del codificador (sin guiones); va en el nombre de salida.
 *   --kbps <lista>     Bitrates separados por comas (por omisión, 128).
 *   --out <carpeta>    Carpeta de salida (se crea si no existe).
 *   --engine <motor>   wasm (por omisión, el que usa la aplicación) o js.
 *   --speed <esfuerzo> standard (por omisión) o fast.
 *   --mono             Codifica en mono (mezcla de los dos canales).
 *
 * Cada archivo sale como `<carpeta>/<etiqueta>-<kbps>-<nombre>.mp3`, con la frecuencia del WAV
 * (32, 44.1 o 48 kHz). Lee WAV PCM de 16 bits o float de 32 bits, mono o estéreo.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Mp3Encoder } from '../../js/codec/mp3/mp3-encoder.js';
import { WasmMp3Encoder, segmentSamples } from '../../js/codec/mp3/wasm/wasm-mp3-encoder.js';

/** Muestras de contexto silencioso antes del primer frame en el modo WebAssembly (2 frames). */
const CONTEXT_SAMPLES = 2 * 1152;
const SAMPLES_PER_FRAME = 1152;

/**
 * @typedef {object} WavAudio
 * @property {number} sampleRate
 * @property {Float32Array[]} channels  Un plano por canal, en [−1, 1].
 *
 * @typedef {object} Options
 * @property {string} label
 * @property {number[]} kbps
 * @property {string} out
 * @property {'wasm' | 'js'} engine
 * @property {'standard' | 'fast'} speed
 * @property {boolean} mono
 * @property {string[]} files
 */

/**
 * Lee un WAV PCM de 16 bits o float de 32 bits (también WAVE_FORMAT_EXTENSIBLE).
 * @param {string} path
 * @returns {WavAudio}
 */
function readWav(path) {
  const bytes = readFileSync(path);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (/** @type {number} */ at) => bytes.toString('latin1', at, at + 4);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error(`${path}: no es un WAV.`);
  let format = 0;
  let channelCount = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === 'fmt ') {
      format = view.getUint16(body, true);
      channelCount = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
      // WAVE_FORMAT_EXTENSIBLE: el formato real va en los dos primeros bytes del subformato.
      if (format === 0xfffe && size >= 26) format = view.getUint16(body + 24, true);
    } else if (id === 'data') {
      const pcm = format === 1 && bitsPerSample === 16;
      const float = format === 3 && bitsPerSample === 32;
      if (!pcm && !float) throw new Error(`${path}: solo se admiten WAV PCM de 16 bits o float de 32 bits.`);
      if (channelCount < 1 || channelCount > 2) throw new Error(`${path}: solo mono o estéreo.`);
      const frameBytes = (bitsPerSample / 8) * channelCount;
      const frames = Math.floor(Math.min(size, bytes.length - body) / frameBytes);
      const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < channelCount; c++) {
          const offset = body + i * frameBytes + c * (bitsPerSample / 8);
          channels[c][i] = pcm ? view.getInt16(offset, true) / 32768 : view.getFloat32(offset, true);
        }
      }
      return { sampleRate, channels };
    }
    at = body + size + (size & 1);
  }
  throw new Error(`${path}: falta el bloque de datos.`);
}

/**
 * Mezcla a mono (media de los canales).
 * @param {Float32Array[]} channels
 * @returns {Float32Array[]}
 */
function downmix(channels) {
  if (channels.length === 1) return channels;
  const mono = new Float32Array(channels[0].length);
  for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * (channels[0][i] + channels[1][i]);
  return [mono];
}

/**
 * Codifica el audio entero como un único segmento.
 * @param {WavAudio} audio
 * @param {number} kbps
 * @param {Options} options
 * @param {WebAssembly.Module | null} module
 * @returns {Promise<Uint8Array>}
 */
async function encode(audio, kbps, options, module) {
  const channels = options.mono ? downmix(audio.channels) : audio.channels;
  const length = channels[0].length;
  const frames = Math.ceil(length / SAMPLES_PER_FRAME) + 1;
  /** @type {import('../../js/codec/mp3/mp3-encoder.js').Mp3EncoderOptions} */
  const config = {
    sampleRate: audio.sampleRate,
    channels: /** @type {1 | 2} */ (channels.length),
    bitrateKbps: kbps,
    stereoMode: 'joint',
    speed: options.speed,
  };
  if (module !== null) {
    const encoder = await WasmMp3Encoder.instantiate(module);
    encoder.configure(config);
    const planes = channels.map((plane) => {
      const padded = new Float32Array(segmentSamples(frames));
      padded.set(plane, CONTEXT_SAMPLES);
      return padded;
    });
    return encoder.encodeSegment(planes, 0, frames);
  }
  const encoder = new Mp3Encoder(config);
  const planes = channels.map((plane) => {
    const padded = new Float32Array(frames * SAMPLES_PER_FRAME);
    padded.set(plane);
    return padded;
  });
  encoder.begin(0);
  encoder.encode(planes, 0, frames);
  return encoder.end();
}

/**
 * @param {string[]} argv
 * @returns {Options}
 */
function parseOptions(argv) {
  /** @type {Options} */
  const options = { label: 'actual', kbps: [128], out: 'salida', engine: 'wasm', speed: 'standard', mono: false, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--label') options.label = argv[++i];
    else if (arg === '--kbps') options.kbps = argv[++i].split(',').map(Number);
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--engine') options.engine = argv[++i] === 'js' ? 'js' : 'wasm';
    else if (arg === '--speed') options.speed = argv[++i] === 'fast' ? 'fast' : 'standard';
    else if (arg === '--mono') options.mono = true;
    else options.files.push(arg);
  }
  if (options.label.includes('-')) throw new Error('La etiqueta no puede llevar guiones (separan etiqueta, bitrate y nombre).');
  if (options.files.length === 0) throw new Error('Indica al menos un archivo WAV.');
  return options;
}

const options = parseOptions(process.argv.slice(2));
const wasmPath = join(dirname(fileURLToPath(import.meta.url)), '../../js/codec/mp3/wasm/mp3-encoder.wasm');
const module = options.engine === 'wasm' ? new WebAssembly.Module(readFileSync(wasmPath)) : null;
mkdirSync(options.out, { recursive: true });
for (const file of options.files) {
  const audio = readWav(file);
  const name = basename(file).replace(/\.wav$/i, '');
  for (const kbps of options.kbps) {
    const mp3 = await encode(audio, kbps, options, module);
    writeFileSync(join(options.out, `${options.label}-${kbps}-${name}.mp3`), mp3);
  }
  console.log(`${name}: ${options.kbps.join(', ')} kbps`);
}
