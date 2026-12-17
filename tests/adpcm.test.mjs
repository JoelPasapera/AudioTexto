// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { adpcmFramesIn, imaQtFormat, imaWavFormat, isSupportedAdpcm, msAdpcmFormat } from '../js/media/adpcm/adpcm-format.js';
import { blockCodecFor } from '../js/media/block-codec.js';
import { detectContainer, SNIFF_BYTES } from '../js/media/container-sniffer.js';
import { openDemuxer } from '../js/media/open-demuxer.js';
import { BlockDecoder } from '../js/pipeline/decoding/block-decoder.js';
import { TrimmingSink } from '../js/pipeline/decoding/trimming-sink.js';
import { Pulse } from '../js/shared/pulse.js';
import { ffmpegFile, ffmpegSamples, hasFfmpeg, memorySource, scratchFile } from './helpers.mjs';

/** @typedef {import('../js/media/audio-track.js').AudioTrackInfo} AudioTrackInfo */

const noFfmpeg = !hasFfmpeg() && 'ffmpeg no está instalado';

/** Generador pseudoaleatorio reproducible (xorshift32). */
class Random {
  /** @param {number} seed */
  constructor(seed) {
    this.state = seed >>> 0 || 1;
  }
  /** @returns {number} Entero de 32 bits sin signo. */
  next() {
    let x = this.state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state;
  }
  /** @param {number} n @returns {number} Entero en [0, n). */
  below(n) {
    return this.next() % n;
  }
  /** @param {number} length @returns {Uint8Array} */
  bytes(length) {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = this.next() & 0xff;
    return out;
  }
  /** @returns {number} Entero de 16 bits con signo, con más peso en los extremos y en lo pequeño. */
  int16() {
    const kind = this.below(4);
    if (kind === 0) return this.below(64) - 32;
    if (kind === 1) return this.below(2) === 0 ? 32767 - this.below(16) : -32768 + this.below(16);
    return ((this.next() & 0xffff) << 16) >> 16;
  }
}

/**
 * Decodifica un archivo como lo hace el worker: demultiplexor, códec por bloques y recorte.
 * @param {Uint8Array} bytes
 * @returns {Promise<{ track: AudioTrackInfo, planes: Float32Array[], frames: number }>}
 */
async function decode(bytes) {
  const source = memorySource(bytes);
  const demuxer = await openDemuxer(detectContainer(await source.read(0, SNIFF_BYTES)), source);
  const track = demuxer.audioTrack;
  assert.ok(track !== null);
  const codec = blockCodecFor(track);
  assert.ok(codec !== null, `${track.codecName} debería decodificarse aquí`);
  const collector = new Collector();
  const sink = track.trim === undefined ? collector : new TrimmingSink(collector, track.trim);
  const backpressure = { saturated: () => false, pulse: new Pulse() };
  await new BlockDecoder({ codec, sampleRate: track.sampleRate, channels: track.channels, sink, backpressure, onProgress: () => {} }).run(demuxer.samples());
  return { track, planes: collector.planes.map((plane) => plane.subarray(0, collector.frames)), frames: collector.frames };
}

/** Destino de PCM que lo guarda todo (la interfaz del camino de codificación). */
class Collector {
  constructor() {
    this.started = false;
    /** @type {Float32Array[]} */
    this.planes = [];
    this.frames = 0;
  }
  /** @param {number} _rate @param {number} channels */
  begin(_rate, channels) {
    this.started = true;
    this.planes = Array.from({ length: channels }, () => new Float32Array(4096));
  }
  /** @param {number} extra */
  grow(extra) {
    if (this.frames + extra <= this.planes[0].length) return;
    const size = Math.max(this.planes[0].length * 2, this.frames + extra);
    this.planes = this.planes.map((plane) => {
      const grown = new Float32Array(size);
      grown.set(plane.subarray(0, this.frames));
      return grown;
    });
  }
  /** @param {ReadonlyArray<Float32Array>} planes @param {number} frames */
  push(planes, frames) {
    this.grow(frames);
    planes.forEach((plane, c) => this.planes[c].set(plane.subarray(0, frames), this.frames));
    this.frames += frames;
  }
  /** @param {number} frames */
  writable(frames) {
    this.grow(frames);
    return this.planes.map((plane) => plane.subarray(this.frames, this.frames + frames));
  }
  /** @param {number} frames */
  commit(frames) {
    this.frames += frames;
  }
}

/**
 * Comprueba que las muestras coinciden bit a bit con las de FFmpeg (intercaladas), en los
 * `frames` primeros frames (ffmpeg no recorta el relleno del último bloque).
 * @param {Float32Array[]} planes
 * @param {Float32Array} reference
 * @param {number} frames
 * @param {string} label
 */
function assertSameSamples(planes, reference, frames, label) {
  const channels = planes.length;
  assert.ok(reference.length >= frames * channels, `${label}: FFmpeg dio ${reference.length / channels} frames, se esperaban al menos ${frames}`);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      if (planes[c][i] !== reference[i * channels + c]) {
        assert.fail(`${label}: el frame ${i} del canal ${c} vale ${planes[c][i] * 32768} y en FFmpeg ${reference[i * channels + c] * 32768}`);
      }
    }
  }
}

/**
 * WAV con un formato comprimido.
 * @param {object} o
 * @param {number} o.tag
 * @param {number} o.channels
 * @param {number} o.blockAlign
 * @param {number} o.bits
 * @param {Uint8Array} o.extra  Lo que sigue a cbSize.
 * @param {Uint8Array} o.data
 * @param {number} [o.rate]
 * @param {number} [o.fact]
 * @param {Uint8Array} [o.trailing]  Un fragmento detrás de `data`.
 * @returns {Uint8Array}
 */
function compressedWav(o) {
  const rate = o.rate ?? 22050;
  const fmt = new Uint8Array(18 + o.extra.length);
  const f = new DataView(fmt.buffer);
  f.setUint16(0, o.tag, true);
  f.setUint16(2, o.channels, true);
  f.setUint32(4, rate, true);
  f.setUint32(8, rate * 4, true);
  f.setUint16(12, o.blockAlign, true);
  f.setUint16(14, o.bits, true);
  f.setUint16(16, o.extra.length, true);
  fmt.set(o.extra, 18);
  /** @type {Uint8Array[]} */
  const chunks = [chunk('fmt ', fmt)];
  if (o.fact !== undefined) {
    const fact = new Uint8Array(4);
    new DataView(fact.buffer).setUint32(0, o.fact, true);
    chunks.push(chunk('fact', fact));
  }
  chunks.push(chunk('data', o.data));
  if (o.trailing !== undefined) chunks.push(chunk('LIST', o.trailing));
  const total = 12 + chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  out.set(ascii('RIFF'), 0);
  new DataView(out.buffer).setUint32(4, total - 8, true);
  out.set(ascii('WAVE'), 8);
  let at = 12;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** @param {string} text @returns {Uint8Array} */
function ascii(text) {
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

/**
 * @param {string} id
 * @param {Uint8Array} body
 * @returns {Uint8Array}
 */
function chunk(id, body) {
  const out = new Uint8Array(8 + body.length + (body.length & 1));
  out.set(ascii(id), 0);
  new DataView(out.buffer).setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}

/**
 * Lo que sigue a cbSize en un ADPCM de Microsoft: muestras por bloque y coeficientes.
 * @param {number} samplesPerBlock
 * @param {number[]} pairs  [c1, c2, c1, c2…]
 * @returns {Uint8Array}
 */
function msExtra(samplesPerBlock, pairs) {
  const out = new Uint8Array(4 + pairs.length * 2);
  const v = new DataView(out.buffer);
  v.setUint16(0, samplesPerBlock, true);
  v.setUint16(2, pairs.length / 2, true);
  pairs.forEach((value, i) => v.setInt16(4 + i * 2, value, true));
  return out;
}

const STANDARD_PAIRS = [256, 0, 512, -256, 0, 0, 192, 64, 240, 0, 460, -208, 392, -232];

/**
 * Bloques de ADPCM de Microsoft con cabeceras válidas y códigos al azar (recorren saturación,
 * pasos mínimos y máximos).
 * @param {Random} random
 * @param {number} channels
 * @param {number} blockAlign
 * @param {number} blocks
 * @param {number} [predictors]  Índices de predicción posibles.
 * @returns {Uint8Array}
 */
function randomMsBlocks(random, channels, blockAlign, blocks, predictors = 7) {
  const data = random.bytes(blockAlign * blocks);
  const view = new DataView(data.buffer);
  for (let b = 0; b < blocks; b++) {
    const at = b * blockAlign;
    if (channels <= 2) {
      for (let c = 0; c < channels; c++) {
        data[at + c] = random.below(predictors);
        view.setInt16(at + channels + 2 * c, random.int16(), true);
        view.setInt16(at + 3 * channels + 2 * c, random.int16(), true);
        view.setInt16(at + 5 * channels + 2 * c, random.int16(), true);
      }
    } else {
      const perChannel = blockAlign / channels;
      for (let c = 0; c < channels; c++) {
        const start = at + c * perChannel;
        data[start] = random.below(predictors);
        view.setInt16(start + 1, random.int16(), true);
        view.setInt16(start + 3, random.int16(), true);
        view.setInt16(start + 5, random.int16(), true);
      }
    }
  }
  return data;
}

/**
 * Bloques de IMA de WAV con cabeceras válidas y códigos al azar.
 * @param {Random} random
 * @param {number} channels
 * @param {number} blockAlign
 * @param {number} blocks
 * @returns {Uint8Array}
 */
function randomImaBlocks(random, channels, blockAlign, blocks) {
  const data = random.bytes(blockAlign * blocks);
  const view = new DataView(data.buffer);
  for (let b = 0; b < blocks; b++) {
    for (let c = 0; c < channels; c++) {
      const at = b * blockAlign + 4 * c;
      view.setInt16(at, random.int16(), true);
      data[at + 2] = random.below(89);
      data[at + 3] = 0;
    }
  }
  return data;
}

/**
 * Paquetes «ima4» con cabeceras válidas y códigos al azar.
 * @param {Random} random
 * @param {number} channels
 * @param {number} packets
 * @returns {Uint8Array}
 */
function randomIma4Packets(random, channels, packets) {
  const data = random.bytes(34 * channels * packets);
  for (let p = 0; p < packets * channels; p++) {
    const header = (random.int16() & ~0x7f) | random.below(89);
    data[p * 34] = (header >> 8) & 0xff;
    data[p * 34 + 1] = header & 0xff;
  }
  return data;
}

/**
 * AIFF-C con «ima4».
 * @param {number} channels
 * @param {Uint8Array} packets
 * @param {number} [rate]  22050 o 44100.
 * @returns {Uint8Array}
 */
function ima4Aiff(channels, packets, rate = 22050) {
  const count = packets.length / (34 * channels);
  const comm = new Uint8Array(24);
  const v = new DataView(comm.buffer);
  v.setInt16(0, channels, false);
  v.setUint32(2, count, false);
  v.setInt16(6, 16, false);
  // 22050 y 44100 en flotante extendido de 80 bits.
  comm.set(rate === 44100 ? [0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0] : [0x40, 0x0d, 0xac, 0x44, 0, 0, 0, 0, 0, 0], 8);
  comm.set(ascii('ima4'), 18);
  const ssnd = new Uint8Array(8 + packets.length);
  ssnd.set(packets, 8);
  const parts = [bigChunk('COMM', comm), bigChunk('SSND', ssnd)];
  const total = 12 + parts.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  out.set(ascii('FORM'), 0);
  new DataView(out.buffer).setUint32(4, total - 8, false);
  out.set(ascii('AIFC'), 8);
  let at = 12;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * @param {string} id
 * @param {Uint8Array} body
 * @returns {Uint8Array}
 */
function bigChunk(id, body) {
  const out = new Uint8Array(8 + body.length + (body.length & 1));
  out.set(ascii(id), 0);
  new DataView(out.buffer).setUint32(4, body.length, false);
  out.set(body, 8);
  return out;
}

test('geometría de los bloques: la misma cuenta de frames que FFmpeg', () => {
  const ms = msAdpcmFormat(2, 44100, 1024, null);
  assert.equal(ms.framesPerBlock, 1012);
  assert.equal(adpcmFramesIn(ms, 101), 89, 'bloque truncado en estéreo: una muestra por byte');
  assert.equal(adpcmFramesIn(ms, 13), 0, 'sin cabecera completa no hay muestras');
  assert.equal(msAdpcmFormat(1, 22050, 512, null).framesPerBlock, 1012);
  const msPlanar = msAdpcmFormat(4, 22050, 1024, null);
  assert.equal(adpcmFramesIn(msPlanar, 1000), 0, 'con más de dos canales, un bloque truncado no sirve');

  const ima = imaWavFormat(2, 44100, 1024, 4);
  assert.equal(ima.framesPerBlock, 1017);
  assert.equal(adpcmFramesIn(ima, 8 + 16 + 3), 1 + 16, 'solo grupos completos');
  assert.equal(imaWavFormat(1, 8000, 256, 3).framesPerBlock, 1 + Math.floor(252 / 12) * 32);
  assert.equal(imaQtFormat(2, 44100).blockAlign, 68);
  assert.equal(adpcmFramesIn(imaQtFormat(2, 44100), 67), 0);

  assert.ok(isSupportedAdpcm(ms));
  assert.ok(!isSupportedAdpcm(msAdpcmFormat(2, 44100, 13, null)), 'bloque menor que la cabecera');
  assert.ok(!isSupportedAdpcm(msAdpcmFormat(3, 44100, 1024, null)), 'bloque que no se reparte entre canales');
  assert.ok(!isSupportedAdpcm(imaWavFormat(2, 44100, 1024, 6)), 'IMA de 6 bits no existe');
  assert.ok(!isSupportedAdpcm(imaWavFormat(9, 44100, 4096, 4)), 'demasiados canales');
});

test('ADPCM de FFmpeg (WAV, AIFF-C, MOV, Matroska) decodificado bit a bit como FFmpeg', { skip: noFfmpeg }, async () => {
  const source = ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=22050:duration=2.3', '-f', 'lavfi', '-i', 'anoisesrc=r=22050:d=2.3:a=0.25'];
  const mix = ['-filter_complex', '[0][1]amix=inputs=2:normalize=0'];
  /** @type {Array<[string, string[], string, number | null]>} */
  const cases = [
    // archivo, argumentos, variante, frames esperados (null: los que dé el archivo)
    ['ms-mono.wav', ['-ac', '1', '-c:a', 'adpcm_ms'], 'ms', 50715],
    ['ms-stereo-256.wav', ['-ac', '2', '-c:a', 'adpcm_ms', '-block_size', '256'], 'ms', 50715],
    ['ima-mono.wav', ['-ac', '1', '-c:a', 'adpcm_ima_wav'], 'ima', 50715],
    ['ima-stereo.wav', ['-ac', '2', '-c:a', 'adpcm_ima_wav', '-block_size', '512'], 'ima', 50715],
    ['ima4-mono.aiff', ['-ac', '1', '-c:a', 'adpcm_ima_qt'], 'ima-qt', null],
    ['ima4-stereo.aiff', ['-ac', '2', '-c:a', 'adpcm_ima_qt'], 'ima-qt', null],
    ['ima4-stereo.mov', ['-ac', '2', '-c:a', 'adpcm_ima_qt'], 'ima-qt', 50715],
    ['ms-stereo.mov', ['-ac', '2', '-c:a', 'adpcm_ms'], 'ms', null],
    ['ima-stereo.mov', ['-ac', '2', '-c:a', 'adpcm_ima_wav'], 'ima', null],
    ['ms-stereo.mkv', ['-ac', '2', '-c:a', 'adpcm_ms'], 'ms', null],
    ['ima-mono.mkv', ['-ac', '1', '-c:a', 'adpcm_ima_wav'], 'ima', null],
  ];
  for (const [name, args, variant, expectedFrames] of cases) {
    const file = ffmpegFile(name, [...source, ...mix, ...args]);
    const { track, planes, frames } = await decode(file.bytes);
    assert.equal(track.adpcm?.variant, variant, name);
    const reference = ffmpegSamples(file.path);
    const available = reference.length / track.channels;
    // Donde el contenedor dice cuántas muestras valen (fact, stts), se recorta el relleno.
    assert.equal(frames, expectedFrames ?? available, `${name}: frames`);
    assertSameSamples(planes, reference, frames, name);
  }
});

test('ADPCM con códigos al azar (saturación, pasos extremos, 2 a 5 bits) idéntico a FFmpeg', { skip: noFfmpeg }, async () => {
  const random = new Random(0xadc0);
  // Microsoft: mono, estéreo y la disposición de FFmpeg para 3 a 6 canales.
  for (const channels of [1, 2, 3, 4, 6]) {
    const blockAlign = 96 * channels;
    const format = msAdpcmFormat(channels, 22050, blockAlign, null);
    const data = randomMsBlocks(random, channels, blockAlign, 40);
    // Con más de dos canales, el WAV declara el bloque de un canal (como lo lee FFmpeg).
    const declaredAlign = channels > 2 ? blockAlign / channels : blockAlign;
    const bytes = compressedWav({ tag: 2, channels, blockAlign: declaredAlign, bits: 4, extra: msExtra(format.framesPerBlock, STANDARD_PAIRS), data });
    const path = scratchFile(`ms-random-${channels}.wav`, bytes);
    const { planes, frames } = await decode(bytes);
    assert.equal(frames, 40 * format.framesPerBlock);
    assertSameSamples(planes, ffmpegSamples(path), frames, `ADPCM de Microsoft, ${channels} canales`);
  }
  // IMA de WAV con códigos de 2, 3, 4 y 5 bits.
  for (const [bits, channels, groups] of [[4, 1, 30], [4, 2, 25], [2, 2, 9], [3, 1, 7], [3, 2, 6], [5, 2, 5]]) {
    const groupBytes = { 2: 4, 3: 12, 4: 4, 5: 20 }[bits] ?? 0;
    const blockAlign = 4 * channels + groups * groupBytes * channels;
    const format = imaWavFormat(channels, 22050, blockAlign, bits);
    const data = randomImaBlocks(random, channels, blockAlign, 30);
    const extra = new Uint8Array(2);
    new DataView(extra.buffer).setUint16(0, format.framesPerBlock, true);
    const bytes = compressedWav({ tag: 0x11, channels, blockAlign, bits, extra, data });
    const path = scratchFile(`ima-random-${bits}-${channels}.wav`, bytes);
    const { planes, frames } = await decode(bytes);
    assert.equal(frames, 30 * format.framesPerBlock);
    assertSameSamples(planes, ffmpegSamples(path), frames, `IMA de ${bits} bits, ${channels} canales`);
  }
  // «ima4»: el estado pasa de un bloque al siguiente.
  for (const channels of [1, 2]) {
    const bytes = ima4Aiff(channels, randomIma4Packets(random, channels, 200));
    const path = scratchFile(`ima4-random-${channels}.aiff`, bytes);
    const { planes, frames } = await decode(bytes);
    assert.equal(frames, 200 * 64);
    assertSameSamples(planes, ffmpegSamples(path), frames, `ima4, ${channels} canales`);
  }
});

test('IMA con más de dos canales: cada canal sale como su par estéreo o mono', { skip: noFfmpeg }, async () => {
  const random = new Random(0x1a4a4);
  // WAV de 4 canales con las palabras de dos estéreo entrelazadas.
  const stereoAlign = 4 * 2 + 10 * 4 * 2;
  const blocks = 20;
  const a = randomImaBlocks(random, 2, stereoAlign, blocks);
  const b = randomImaBlocks(random, 2, stereoAlign, blocks);
  const quadAlign = stereoAlign * 2;
  const quad = new Uint8Array(quadAlign * blocks);
  for (let block = 0; block < blocks; block++) {
    const words = stereoAlign / 4;
    for (let w = 0; w < words; w++) {
      // Cabeceras (las dos primeras palabras de cada estéreo) y datos, palabra a palabra.
      const target = block * quadAlign + (Math.floor(w / 2) * 4 + (w % 2)) * 4;
      quad.set(a.subarray(block * stereoAlign + w * 4, block * stereoAlign + w * 4 + 4), target);
      quad.set(b.subarray(block * stereoAlign + w * 4, block * stereoAlign + w * 4 + 4), target + 8);
    }
  }
  const extra = new Uint8Array(2);
  const quadFile = compressedWav({ tag: 0x11, channels: 4, blockAlign: quadAlign, bits: 4, extra, data: quad });
  const decoded = await decode(quadFile);
  const refA = ffmpegSamples(scratchFile('ima-a.wav', compressedWav({ tag: 0x11, channels: 2, blockAlign: stereoAlign, bits: 4, extra, data: a })));
  const refB = ffmpegSamples(scratchFile('ima-b.wav', compressedWav({ tag: 0x11, channels: 2, blockAlign: stereoAlign, bits: 4, extra, data: b })));
  assertSameSamples(decoded.planes.slice(0, 2), refA, decoded.frames, 'canales 1-2');
  assertSameSamples(decoded.planes.slice(2, 4), refB, decoded.frames, 'canales 3-4');

  // «ima4» de 4 canales con los paquetes de cuatro monos.
  const monos = [0, 1, 2, 3].map(() => randomIma4Packets(random, 1, 50));
  const packets = new Uint8Array(4 * 34 * 50);
  for (let p = 0; p < 50; p++) {
    monos.forEach((mono, c) => packets.set(mono.subarray(p * 34, p * 34 + 34), (p * 4 + c) * 34));
  }
  const quad4 = await decode(ima4Aiff(4, packets));
  monos.forEach((mono, c) => {
    const reference = ffmpegSamples(scratchFile(`ima4-mono-${c}.aiff`, ima4Aiff(1, mono)));
    assertSameSamples([quad4.planes[c]], reference, quad4.frames, `ima4, canal ${c + 1}`);
  });
});

test('ADPCM de Microsoft: coeficientes propios de la cabecera y bloques dañados', { skip: noFfmpeg }, async () => {
  const random = new Random(77);
  const blockAlign = 256;
  const format = msAdpcmFormat(1, 22050, blockAlign, null);
  const data = randomMsBlocks(random, 1, blockAlign, 12);
  // Un octavo par igual al primero: los bloques que lo usan deben dar lo mismo.
  const custom = Uint8Array.from(data);
  for (let b = 0; b < 12; b += 2) if (custom[b * blockAlign] === 0) custom[b * blockAlign] = 7;
  const withCustom = await decode(compressedWav({ tag: 2, channels: 1, blockAlign, bits: 4, extra: msExtra(format.framesPerBlock, [...STANDARD_PAIRS, 256, 0]), data: custom }));
  const reference = ffmpegSamples(scratchFile('ms-standard.wav', compressedWav({ tag: 2, channels: 1, blockAlign, bits: 4, extra: msExtra(format.framesPerBlock, STANDARD_PAIRS), data })));
  assertSameSamples(withCustom.planes, reference, withCustom.frames, 'par propio igual al estándar');

  // Un índice de predicción que no existe: ese bloque sale en silencio y los demás siguen en su sitio.
  const damaged = Uint8Array.from(data);
  damaged[3 * blockAlign] = 9;
  const result = await decode(compressedWav({ tag: 2, channels: 1, blockAlign, bits: 4, extra: msExtra(format.framesPerBlock, STANDARD_PAIRS), data: damaged }));
  const fpb = format.framesPerBlock;
  assert.equal(result.frames, 12 * fpb);
  assert.ok(result.planes[0].subarray(3 * fpb, 4 * fpb).every((value) => value === 0));
  assertSameSamples([result.planes[0].subarray(0, 3 * fpb)], reference, 3 * fpb, 'antes del bloque dañado');
  assertSameSamples([result.planes[0].subarray(4 * fpb)], reference.subarray(4 * fpb), 8 * fpb, 'después del bloque dañado');
});

test('ADPCM truncado: el último bloque incompleto da sus muestras, como en FFmpeg', { skip: noFfmpeg }, async () => {
  const source = ['-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=16000:duration=1'];
  for (const [name, codec] of [['cut-ms.wav', 'adpcm_ms'], ['cut-ima.wav', 'adpcm_ima_wav']]) {
    const whole = ffmpegFile(name, [...source, '-ac', '2', '-c:a', codec]).bytes;
    // Se corta a mitad del penúltimo bloque: el `fact` deja de cuadrar y se ignora.
    const cut = whole.subarray(0, whole.length - 1024 - 301);
    const path = scratchFile(`truncated-${name}`, cut);
    const { track, planes, frames } = await decode(cut);
    assert.equal(track.trim, undefined, `${name}: sin recorte`);
    const reference = ffmpegSamples(path);
    assert.equal(frames, reference.length / 2, `${name}: los mismos frames que FFmpeg`);
    assertSameSamples(planes, reference, frames, name);
  }
});

test('MP3 dentro de WAV: los frames del fragmento data, sin asomarse a lo que va detrás', { skip: noFfmpeg }, async () => {
  const mp3 = ffmpegFile('in-wav.mp3', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1', '-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '0', '-id3v2_version', '0']).bytes;
  const extra = new Uint8Array(12);
  // Un fragmento detrás de los datos que empieza como un frame MP3 válido.
  const trailing = Uint8Array.from(mp3.subarray(0, 900));
  const bytes = compressedWav({ tag: 0x55, channels: 1, blockAlign: 1, bits: 0, extra, data: mp3, trailing, rate: 44100 });
  const source = memorySource(bytes);
  const demuxer = await openDemuxer(detectContainer(await source.read(0, SNIFF_BYTES)), source);
  const track = demuxer.audioTrack;
  assert.equal(track?.container, 'wav');
  assert.equal(track?.codec, 'mp3');
  let frames = 0;
  let size = 0;
  for await (const batch of demuxer.samples()) {
    frames += batch.sizes.length;
    for (const s of batch.sizes) size += s;
  }
  assert.equal(size, mp3.length, 'exactamente los bytes del fragmento data');
  assert.equal(frames, Math.round(size / 417.96), 'frames de 128 kbps a 44,1 kHz');
});

test('el recorte de muestras respeta los bordes con push y con escrituras directas', () => {
  const collector = new Collector();
  const sink = new TrimmingSink(collector, { skipFrames: 5, totalFrames: 20 });
  sink.begin(8000, 1);
  /** @param {number} start @param {number} count */
  const ramp = (start, count) => [Float32Array.from({ length: count }, (_, i) => start + i)];
  sink.push(ramp(0, 3), 3); // todo descartado
  let view = sink.writable(4); // cruza el principio: 3..6
  view[0].set([3, 4, 5, 6]);
  sink.commit(4);
  view = sink.writable(10); // dentro: 7..16, directa
  assert.equal(view[0].buffer, collector.planes[0].buffer, 'la escritura que cabe entera va directa');
  view[0].set(ramp(7, 10)[0]);
  sink.commit(10);
  sink.push(ramp(17, 20), 20); // cruza el final: 17..24 válidos
  view = sink.writable(8); // ya fuera
  view[0].fill(99);
  sink.commit(8);
  assert.equal(collector.frames, 20);
  assert.deepEqual(Array.from(collector.planes[0].subarray(0, 20)), Array.from({ length: 20 }, (_, i) => i + 5));
});
