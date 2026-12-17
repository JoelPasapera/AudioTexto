// Utilidades compartidas por las pruebas (Node, sin dependencias).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const RATES = [44100, 48000, 32000];

class BitReader {
  /** @param {Uint8Array} bytes @param {number} start */
  constructor(bytes, start) { this.bytes = bytes; this.pos = start * 8; }
  /** @param {number} n */
  read(n) {
    let v = 0;
    for (let i = 0; i < n; i++, this.pos++) v = (v << 1) | ((this.bytes[this.pos >> 3] >> (7 - (this.pos & 7))) & 1);
    return v >>> 0;
  }
}

/**
 * Recorre un flujo MP3 (MPEG-1 Layer III) y devuelve cabecera e información lateral de cada frame.
 * @param {Uint8Array} bytes
 */
export function parseMp3Frames(bytes) {
  const frames = [];
  let p = 0;
  while (p + 4 <= bytes.length) {
    const h = ((bytes[p] << 24) | (bytes[p + 1] << 16) | (bytes[p + 2] << 8) | bytes[p + 3]) >>> 0;
    if (h >>> 21 !== 0x7ff) throw new Error(`Sin palabra de sincronía en el byte ${p}`);
    if (((h >>> 19) & 3) !== 3 || ((h >>> 17) & 3) !== 1) throw new Error(`El frame en ${p} no es MPEG-1 Layer III`);
    const kbps = BITRATES[(h >>> 12) & 15];
    const sampleRate = RATES[(h >>> 10) & 3];
    const padding = (h >>> 9) & 1;
    const mode = (h >>> 6) & 3;
    const channels = mode === 3 ? 1 : 2;
    const size = Math.floor((144000 * kbps) / sampleRate) + padding;
    const sideInfo = channels === 1 ? 17 : 32;
    const r = new BitReader(bytes, p + 4);
    const mainDataBegin = r.read(9);
    r.read(channels === 1 ? 5 : 3);
    r.read(4 * channels);
    let mainBits = 0;
    /** @type {number[]} Tipo de bloque por gránulo y canal, en orden [gr0ch0, gr0ch1, gr1ch0, gr1ch1]. */
    const blockTypes = [];
    for (let gr = 0; gr < 2; gr++) {
      for (let ch = 0; ch < channels; ch++) {
        mainBits += r.read(12);
        r.read(9 + 8 + 4); // big_values, global_gain, scalefac_compress
        if (r.read(1) === 1) {
          blockTypes.push(r.read(2));
          r.read(1 + 10 + 9); // mixed_block_flag, table_select ×2, subblock_gain ×3
        } else {
          blockTypes.push(0);
          r.read(15 + 4 + 3); // table_select ×3, region0_count, region1_count
        }
        r.read(3); // preflag, scalefac_scale, count1table_select
      }
    }
    frames.push({ offset: p, size, kbps, sampleRate, channels, mode, modeExtension: (h >>> 4) & 3, mainDataBegin, mainBits, slot: size - 4 - sideInfo, blockTypes });
    p += size;
  }
  if (p !== bytes.length) throw new Error(`Sobran ${bytes.length - p} bytes al final del flujo`);
  return frames;
}

export function hasFfmpeg() {
  return spawnSync('ffmpeg', ['-version']).status === 0;
}

/**
 * Decodifica un MP3 con ffmpeg a PCM float intercalado.
 * @param {Uint8Array} mp3
 * @param {number} channels
 * @returns {{ pcm: Float32Array, log: string }}
 */
export function decodeWithFfmpeg(mp3, channels) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 'f32le', '-ac', String(channels), 'pipe:1'], { input: mp3, maxBuffer: 1 << 28 });
  const out = r.stdout;
  return { pcm: new Float32Array(out.buffer, out.byteOffset, out.byteLength / 4), log: r.stderr.toString().trim() };
}

/**
 * SNR (dB) de `decoded` frente a `reference` (un canal), buscando el mejor retardo.
 * @param {Float32Array} reference
 * @param {Float32Array} decoded  Intercalado.
 * @param {number} channels
 * @param {number} maxLag
 */
export function snrWithAlignment(reference, decoded, channels, maxLag = 2400) {
  const frames = Math.floor(decoded.length / channels);
  let bestLag = 0;
  let bestCorrelation = -Infinity;
  const window = Math.min(reference.length, 20000);
  for (let lag = 0; lag <= maxLag; lag++) {
    let c = 0;
    for (let i = 0; i < window && i + lag < frames; i++) c += reference[i] * decoded[(i + lag) * channels];
    if (c > bestCorrelation) {
      bestCorrelation = c;
      bestLag = lag;
    }
  }
  let signal = 0;
  let noise = 0;
  for (let i = 0; i < reference.length && i + bestLag < frames; i++) {
    const d = reference[i] - decoded[(i + bestLag) * channels];
    signal += reference[i] * reference[i];
    noise += d * d;
  }
  return { snr: 10 * Math.log10(signal / noise), lag: bestLag };
}

/**
 * Secuencias de tipos de bloque por canal y número de transiciones inválidas
 * (corto sin inicio delante, parada sin corto delante, inicio sin corto detrás…).
 * @param {ReturnType<typeof parseMp3Frames>} frames
 */
export function windowSequences(frames) {
  const channels = frames[0]?.channels ?? 1;
  const sequences = Array.from({ length: channels }, () => /** @type {number[]} */ ([]));
  for (const f of frames) for (let gr = 0; gr < 2; gr++) for (let ch = 0; ch < channels; ch++) sequences[ch].push(f.blockTypes[gr * channels + ch]);
  let invalid = 0;
  for (const seq of sequences) {
    for (let i = 1; i < seq.length; i++) {
      const [a, b] = [seq[i - 1], seq[i]];
      if ((b === 2 && a !== 1 && a !== 2) || (b === 3 && a !== 2) || (a === 1 && b !== 2) || (a === 2 && b !== 2 && b !== 3)) invalid++;
    }
  }
  return { sequences, invalid };
}

/**
 * Fuente de bytes en memoria con la interfaz ByteSource de los demultiplexores.
 * @param {Uint8Array} bytes
 * @returns {{ size: number, read: (offset: number, length: number) => Promise<Uint8Array<ArrayBuffer>> }}
 */
export function memorySource(bytes) {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.slice(Math.max(0, offset), Math.max(0, Math.min(bytes.length, offset + length))),
  };
}

/** @type {string | null} */
let scratchDirectory = null;

/** @returns {string} Carpeta temporal de esta ejecución de las pruebas. */
function scratch() {
  if (scratchDirectory === null) scratchDirectory = mkdtempSync(join(tmpdir(), 'alambique-'));
  return scratchDirectory;
}

/**
 * Guarda unos bytes en la carpeta temporal (para dárselos a ffmpeg) y devuelve la ruta.
 * @param {string} name
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function scratchFile(name, bytes) {
  const path = join(scratch(), name);
  writeFileSync(path, bytes);
  return path;
}

/**
 * Genera un archivo con ffmpeg en una carpeta temporal y devuelve sus bytes.
 * @param {string} name  Nombre del archivo (su extensión elige el contenedor).
 * @param {string[]} args  Argumentos de entrada y códec, sin la salida.
 * @returns {{ path: string, bytes: Uint8Array }}
 */
export function ffmpegFile(name, args) {
  const path = join(scratch(), name);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, path]);
  if (r.status !== 0) throw new Error(`ffmpeg no pudo crear ${name}: ${r.stderr.toString()}`);
  return { path, bytes: new Uint8Array(readFileSync(path)) };
}

/**
 * Tamaño de cada paquete de la primera pista de audio, según ffprobe.
 * @param {string} path
 * @returns {number[]}
 */
export function ffprobePacketSizes(path) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=size', '-of', 'csv=p=0', path]);
  return r.stdout.toString().trim().split('\n').map((line) => parseInt(line, 10));
}

/**
 * Muestras decodificadas por ffmpeg, intercaladas en flotante.
 * @param {string} path
 * @returns {Float32Array}
 */
export function ffmpegSamples(path) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], { maxBuffer: 1 << 28 });
  return new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength / 4);
}
