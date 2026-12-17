// @ts-check
import { BinaryCursor } from '../binary-cursor.js';
import { findBox } from './boxes.js';
/** @import { Box } from './boxes.js' */
/** @import { TableHints } from './pcm-entry.js' */

/**
 * Tabla de muestras expandida de una pista (en orden de decodificación).
 * @typedef {object} SampleTable
 * @property {Float64Array} offsets  Posición absoluta de cada muestra en el archivo.
 * @property {Uint32Array} sizes
 * @property {Float64Array} times  Marca de tiempo en unidades de la escala de la pista.
 * @property {number} count
 *
 * @typedef {object} SampleSizes
 * @property {number} constant  Tamaño común de todas las muestras, o 0 si varía.
 * @property {number} count
 * @property {Uint32Array | null} list  Tamaño de cada muestra, si varía.
 */

/** Trozo máximo de una entrada de la tabla de PCM o ADPCM (los fragmentos mayores se parten). */
const PCM_PIECE_BYTES = 1 << 20;

/**
 * Expande stsz/stz2, stco/co64, stsc y stts a arreglos planos por muestra.
 * @param {Uint8Array} bytes
 * @param {Box} stbl
 * @returns {SampleTable}
 */
export function buildSampleTable(bytes, stbl) {
  const sizes = readSampleSizes(bytes, stbl);
  const chunkOffsets = readChunkOffsets(bytes, stbl);
  const count = sizes.length;
  const offsets = new Float64Array(count);

  const stsc = findBox(bytes, stbl.contentStart, stbl.end, 'stsc');
  let sample = 0;
  if (stsc !== null) {
    const c = new BinaryCursor(bytes, stsc.contentStart + 4);
    const entries = c.u32();
    const firstChunks = new Uint32Array(entries);
    const perChunk = new Uint32Array(entries);
    for (let e = 0; e < entries; e++) {
      firstChunks[e] = c.u32() - 1;
      perChunk[e] = c.u32();
      c.skip(4); // sample_description_index
    }
    for (let e = 0; e < entries && sample < count; e++) {
      const last = e + 1 < entries ? firstChunks[e + 1] : chunkOffsets.length;
      for (let chunk = firstChunks[e]; chunk < last && sample < count; chunk++) {
        let offset = chunkOffsets[chunk];
        for (let s = 0; s < perChunk[e] && sample < count; s++) {
          offsets[sample] = offset;
          offset += sizes[sample];
          sample++;
        }
      }
    }
  }

  const times = new Float64Array(count);
  const stts = findBox(bytes, stbl.contentStart, stbl.end, 'stts');
  if (stts !== null) {
    const c = new BinaryCursor(bytes, stts.contentStart + 4);
    const entries = c.u32();
    let t = 0;
    let i = 0;
    for (let e = 0; e < entries && i < count; e++) {
      const n = c.u32();
      const delta = c.u32();
      for (let k = 0; k < n && i < count; k++, i++) {
        times[i] = t;
        t += delta;
      }
    }
  }
  return { offsets, sizes, times, count: sample };
}

/**
 * Tamaños de muestra sin expandir: con un tamaño constante (lo habitual en PCM, donde hay
 * una muestra por frame y millones de ellas) no se crea un arreglo por muestra.
 * @param {Uint8Array} bytes
 * @param {Box} stbl
 * @returns {SampleSizes}
 */
function readSampleSizeInfo(bytes, stbl) {
  const stsz = findBox(bytes, stbl.contentStart, stbl.end, 'stsz');
  if (stsz !== null) {
    const c = new BinaryCursor(bytes, stsz.contentStart + 4);
    const constant = c.u32();
    const count = c.u32();
    if (constant !== 0) return { constant, count, list: null };
    const list = new Uint32Array(count);
    for (let i = 0; i < count; i++) list[i] = c.u32();
    return { constant: 0, count, list };
  }
  const stz2 = findBox(bytes, stbl.contentStart, stbl.end, 'stz2');
  if (stz2 !== null) {
    const c = new BinaryCursor(bytes, stz2.contentStart + 4);
    c.skip(3);
    const fieldSize = c.u8();
    const count = c.u32();
    const list = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      if (fieldSize === 16) list[i] = c.u16();
      else if (fieldSize === 8) list[i] = c.u8();
      else {
        const byte = bytes[c.position + (i >> 1)];
        list[i] = (i & 1) === 0 ? byte >> 4 : byte & 15;
      }
    }
    return { constant: 0, count, list };
  }
  return { constant: 0, count: 0, list: new Uint32Array(0) };
}

/**
 * @param {Uint8Array} bytes
 * @param {Box} stbl
 * @returns {Uint32Array}
 */
function readSampleSizes(bytes, stbl) {
  const info = readSampleSizeInfo(bytes, stbl);
  if (info.list !== null) return info.list;
  return new Uint32Array(info.count).fill(info.constant);
}

/**
 * Lo que la tabla de muestras dice de un frame de PCM y de la duración (ver pcm-entry.js).
 * @param {Uint8Array} bytes
 * @param {Box} stbl
 * @returns {TableHints}
 */
export function readTableHints(bytes, stbl) {
  const stsz = findBox(bytes, stbl.contentStart, stbl.end, 'stsz');
  const constantSampleSize = stsz === null ? 0 : new BinaryCursor(bytes, stsz.contentStart + 4).u32();
  const stts = findBox(bytes, stbl.contentStart, stbl.end, 'stts');
  let oneFramePerSample = false;
  let totalDuration = 0;
  if (stts !== null) {
    const c = new BinaryCursor(bytes, stts.contentStart + 4);
    const entries = c.u32();
    for (let e = 0; e < entries; e++) {
      const count = c.u32();
      const delta = c.u32();
      if (e === 0) oneFramePerSample = delta === 1;
      totalDuration += count * delta;
    }
  }
  return { constantSampleSize, oneFramePerSample, totalDuration };
}

/**
 * Tabla de una pista de audio por bloques (PCM o ADPCM) por trozos de bytes, no por muestra.
 *
 * En PCM cada muestra de la tabla suele ser un frame (una hora a 44,1 kHz son 159 millones):
 * expandirla como las demás pistas costaría gigas. Aquí cada entrada es un trozo contiguo de
 * bloques completos de un fragmento (chunk), y los fragmentos grandes se parten en trozos de
 * hasta PCM_PIECE_BYTES para que ninguna lectura retenga demasiado.
 *
 * Bytes de un fragmento: cada muestra de la tabla con tamaño de al menos un bloque es ese
 * tamaño (uno o varios bloques); con un tamaño menor (la convención antigua de QuickTime,
 * con tamaño 1, en la que una muestra es un frame de audio) cuenta como un frame, y cada
 * `framesPerBlock` frames son un bloque.
 * @param {Uint8Array} bytes
 * @param {Box} stbl
 * @param {number} blockAlign  Bytes de un bloque (en PCM, un frame).
 * @param {number} framesPerBlock  Frames de un bloque (1 en PCM).
 * @returns {SampleTable}  `times` cuenta frames desde el principio.
 */
export function buildBlockChunkTable(bytes, stbl, blockAlign, framesPerBlock) {
  const sizes = readSampleSizeInfo(bytes, stbl);
  const chunkOffsets = readChunkOffsets(bytes, stbl);
  const pieceBytes = Math.max(blockAlign, PCM_PIECE_BYTES - (PCM_PIECE_BYTES % blockAlign));
  /** @type {number[]} */
  const offsets = [];
  /** @type {number[]} */
  const lengths = [];
  /** @type {number[]} */
  const times = [];
  let sample = 0;
  let frame = 0;
  for (const run of readChunkRuns(bytes, stbl, chunkOffsets.length)) {
    for (let chunk = run.firstChunk; chunk < run.endChunk && sample < sizes.count; chunk++) {
      const samples = Math.min(run.samplesPerChunk, sizes.count - sample);
      let blockBytes = 0;
      let frameSamples = 0;
      if (sizes.list === null) {
        if (sizes.constant >= blockAlign) blockBytes = samples * sizes.constant;
        else frameSamples = samples;
      } else {
        for (let k = 0; k < samples; k++) {
          const size = sizes.list[sample + k];
          if (size >= blockAlign) blockBytes += size;
          else frameSamples++;
        }
      }
      let chunkBytes = blockBytes + Math.floor(frameSamples / framesPerBlock) * blockAlign;
      chunkBytes -= chunkBytes % blockAlign;
      for (let at = 0; at < chunkBytes; at += pieceBytes) {
        const length = Math.min(pieceBytes, chunkBytes - at);
        offsets.push(chunkOffsets[chunk] + at);
        lengths.push(length);
        times.push(frame);
        frame += (length / blockAlign) * framesPerBlock;
      }
      sample += samples;
    }
  }
  return { offsets: Float64Array.from(offsets), sizes: Uint32Array.from(lengths), times: Float64Array.from(times), count: offsets.length };
}

/**
 * Entradas de stsc como tramos de fragmentos [firstChunk, endChunk) con las mismas muestras.
 * @param {Uint8Array} bytes
 * @param {Box} stbl
 * @param {number} chunkCount
 * @returns {Array<{ firstChunk: number, endChunk: number, samplesPerChunk: number }>}
 */
function readChunkRuns(bytes, stbl, chunkCount) {
  const stsc = findBox(bytes, stbl.contentStart, stbl.end, 'stsc');
  if (stsc === null) return [];
  const c = new BinaryCursor(bytes, stsc.contentStart + 4);
  const entries = c.u32();
  /** @type {Array<{ firstChunk: number, endChunk: number, samplesPerChunk: number }>} */
  const runs = [];
  for (let e = 0; e < entries; e++) {
    const firstChunk = c.u32() - 1;
    const samplesPerChunk = c.u32();
    c.skip(4); // sample_description_index
    if (runs.length > 0) runs[runs.length - 1].endChunk = Math.min(firstChunk, chunkCount);
    runs.push({ firstChunk, endChunk: chunkCount, samplesPerChunk });
  }
  return runs;
}

/**
 * @param {Uint8Array} bytes
 * @param {Box} stbl
 * @returns {Float64Array}
 */
function readChunkOffsets(bytes, stbl) {
  const stco = findBox(bytes, stbl.contentStart, stbl.end, 'stco');
  const co64 = stco === null ? findBox(bytes, stbl.contentStart, stbl.end, 'co64') : null;
  const box = stco ?? co64;
  if (box === null) return new Float64Array(0);
  const c = new BinaryCursor(bytes, box.contentStart + 4);
  const count = c.u32();
  const offsets = new Float64Array(count);
  for (let i = 0; i < count; i++) offsets[i] = stco !== null ? c.u32() : c.u64();
  return offsets;
}
