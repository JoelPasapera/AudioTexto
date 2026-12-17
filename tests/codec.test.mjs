import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { BitAllocator } from '../js/codec/mp3/bit-allocator.js';
import { BitWriter } from '../js/codec/mp3/bit-writer.js';
import { SCALEFACTOR_BANDS_LONG, SCALEFACTOR_BANDS_SHORT } from '../js/codec/mp3/constants.js';
import { dct32 } from '../js/codec/mp3/dct32.generated.js';
import { FastDct3 } from '../js/codec/mp3/fast-dct.js';
import { GranuleInfo } from '../js/codec/mp3/granule-info.js';
import { HuffmanCoder } from '../js/codec/mp3/huffman-coder.js';
import { dct4Length18 } from '../js/codec/mp3/mdct.js';
import { canCopyMp3 } from '../js/codec/mp3/output-format.js';
import { PAIR_TABLES, QUAD_TABLES } from '../js/codec/mp3/huffman-tables.js';
import { lowpassCutoff } from '../js/codec/mp3/lowpass.js';
import { Mp3Encoder } from '../js/codec/mp3/mp3-encoder.js';
import { NoiseAllocator } from '../js/codec/mp3/noise-allocator.js';
import { SAMPLE_LIMIT, sanitizeSamples } from '../js/codec/mp3/pcm-guard.js';
import { PsychoacousticModel } from '../js/codec/mp3/psychoacoustic-model.js';
import { ROUNDING, SCALEFACTOR_GAIN34, stepScale } from '../js/codec/mp3/quantizer.js';
import { selectScalefacCompress } from '../js/codec/mp3/scalefactors.js';
import { decodeWithFfmpeg, hasFfmpeg, parseMp3Frames, snrWithAlignment, windowSequences } from './helpers.mjs';

const FRAME = 1152;

/** @param {number} frames @param {(t: number, i: number) => [number, number]} fn @param {number} rate */
function stereo(frames, fn, rate) {
  const n = frames * FRAME;
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  for (let i = 0; i < n - FRAME; i++) [l[i], r[i]] = fn(i / rate, i);
  return [l, r];
}

/** Ruido determinista en [-1, 1). */
function noise(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
}

/** Tono suave con chasquidos de banda ancha cada 0.3 s. */
function clicks(frames, rate) {
  const rand = noise(3);
  return stereo(frames, (t) => {
    const phase = t % 0.3;
    const click = phase < 0.02 ? rand() * Math.exp(-phase / 0.003) * 0.6 : 0;
    const bed = 0.02 * Math.sin(2 * Math.PI * 330 * t);
    return [bed + click, bed + 0.8 * click];
  }, rate);
}

/** @param {ReturnType<typeof stereo>} pcm @param {number} rate @param {number} kbps @param {number} frames */
function encodeAll(pcm, rate, kbps, frames, channels = 2) {
  const encoder = new Mp3Encoder({ sampleRate: rate, channels: /** @type {1|2} */ (channels), bitrateKbps: kbps });
  encoder.begin(0);
  encoder.encode(pcm.slice(0, channels), 0, frames);
  return encoder.end();
}

test('la DCT-III rápida coincide con la definición directa', () => {
  for (const size of [2, 4, 8, 16, 32]) {
    const dct = new FastDct3(size);
    const x = Float64Array.from({ length: size }, (_, i) => Math.sin(i * 1.7) + 0.3 * Math.cos(i * 0.4));
    const y = new Float64Array(size);
    dct.transform(x, 0, y, 0);
    for (let n = 0; n < size; n++) {
      let ref = 0;
      for (let k = 0; k < size; k++) ref += x[k] * Math.cos((Math.PI * (2 * n + 1) * k) / (2 * size));
      assert.ok(Math.abs(ref - y[n]) < 1e-9, `N=${size}, n=${n}: ${y[n]} ≠ ${ref}`);
    }
  }
});

test('las tablas Huffman son códigos de prefijo completos', () => {
  const tables = [...new Set([...PAIR_TABLES, ...QUAD_TABLES])].filter((t) => t.xlen > 0);
  for (const table of tables) {
    const words = Array.from(table.codes, (c, i) => c.toString(2).padStart(table.lengths[i], '0'));
    const kraft = Array.from(table.lengths).reduce((sum, len) => sum + 2 ** -len, 0);
    assert.ok(Math.abs(kraft - 1) < 1e-12, `suma de Kraft ${kraft}`);
    for (const a of words) for (const b of words) if (a !== b) assert.ok(!b.startsWith(a), `${a} es prefijo de ${b}`);
  }
});

test('el escritor de bits respeta el orden MSB primero y la alineación', () => {
  const w = new BitWriter(16);
  w.write(0b101, 3);
  w.write(0x1ff, 9);
  w.write(0xabcdef, 24);
  w.alignToByte();
  assert.deepEqual(Array.from(w.bytes.subarray(0, w.bytePos)), [0xbf, 0xfa, 0xbc, 0xde, 0xf0]);
});

test('el paso bajo crece con el bitrate y respeta la Nyquist', () => {
  assert.equal(lowpassCutoff(128, 2, 44100), 17000);
  assert.equal(lowpassCutoff(64, 2, 44100), 11000);
  assert.ok(lowpassCutoff(96, 1, 44100) > lowpassCutoff(96, 2, 44100), 'en mono el corte es mayor');
  assert.ok(lowpassCutoff(320, 2, 32000) <= 16000 * 0.95);
  let previous = 0;
  for (const kbps of [32, 48, 64, 96, 128, 192, 256, 320]) {
    const cutoff = lowpassCutoff(kbps, 2, 48000);
    assert.ok(cutoff >= previous);
    previous = cutoff;
  }
});

test('el modelo psicoacústico enmascara más cerca de un tono fuerte', () => {
  const model = new PsychoacousticModel(44100, /** @type {Uint16Array} */ (SCALEFACTOR_BANDS_LONG.get(44100)), /** @type {Uint16Array} */ (SCALEFACTOR_BANDS_SHORT.get(44100)));
  const xr = new Float64Array(576);
  xr[100] = 0.5; // ≈ 3.8 kHz, banda 13 a 44.1 kHz
  const xmin = new Float64Array(39);
  model.analyze(xr, 0, 0, xmin);
  assert.ok(xmin[13] > xmin[16] && xmin[13] > xmin[10], 'el umbral es máximo en la banda del tono');
  assert.ok(xmin.subarray(0, 22).every((v) => v > 0), 'nunca queda por debajo del umbral absoluto');
});

test('el reparto de bits respeta el presupuesto y no da bits a un canal mudo', () => {
  const allocator = new BitAllocator(2);
  const targets = new Int32Array(2);
  for (const [pe0, pe1] of [[900, 900], [2000, 0], [10, 3000], [0, 0]]) {
    const total = allocator.allocate(1500, 2000, 4088, Float64Array.of(pe0, pe1), targets);
    assert.ok(targets[0] + targets[1] <= total && total <= 1500 + 0.6 * 4088 + 1, `total ${total}`);
    assert.ok(targets[0] <= 4095 && targets[1] <= 4095);
    if (pe1 === 0 && pe0 > 0) assert.ok(targets[1] < 0.05 * total, 'el canal sin entropía recibe casi nada');
  }
});

test('el flujo es válido: tamaños, relleno, depósito de bits y ventanas coherentes', () => {
  for (const [rate, kbps] of [[44100, 128], [48000, 320], [32000, 64], [44100, 64]]) {
    const frames = 60;
    const pcm = clicks(frames, rate);
    const parsed = parseMp3Frames(encodeAll(pcm, rate, kbps, frames));
    assert.equal(parsed.length, frames);
    const exact = (144000 * kbps * frames) / rate;
    const total = parsed.reduce((sum, f) => sum + f.size, 0);
    assert.ok(Math.abs(total - exact) < 1, `bitrate medio desviado: ${total} frente a ${exact}`);
    assert.equal(parsed[0].mainDataBegin, 0);
    for (let i = 0; i < parsed.length; i++) {
      const f = parsed[i];
      const used = Math.ceil(f.mainBits / 8);
      assert.ok(used <= f.mainDataBegin + f.slot, `frame ${i}: ${used} bytes no caben`);
      if (i + 1 < parsed.length) {
        assert.ok(parsed[i + 1].mainDataBegin <= f.mainDataBegin + f.slot - used, `frame ${i + 1}: main_data_begin invade datos ajenos`);
      }
    }
    assert.equal(windowSequences(parsed).invalid, 0);
  }
});

test('usa bloques cortos en los transitorios y largos en un tono estable', () => {
  const rate = 44100;
  const frames = 80;
  const withClicks = windowSequences(parseMp3Frames(encodeAll(clicks(frames, rate), rate, 128, frames)));
  // Un chasquido cada 0.3 s durante ≈ 2.1 s: siete ataques, cada uno con su gránulo corto.
  const shortCount = withClicks.sequences[0].filter((t) => t === 2).length;
  assert.ok(shortCount >= 7, `solo ${shortCount} gránulos cortos con 7 chasquidos`);
  const tone = stereo(frames, (t) => {
    const v = 0.4 * Math.sin(2 * Math.PI * 440 * t) * Math.min(1, t / 0.05);
    return [v, v];
  }, rate);
  const steady = windowSequences(parseMp3Frames(encodeAll(tone, rate, 128, frames)));
  assert.ok(steady.sequences[0].slice(8).every((t) => t === 0), 'un tono estable no necesita bloques cortos');
});

test('codificar por segmentos con contexto equivale a codificar de corrido', () => {
  const rate = 44100;
  const frames = 93;
  const pcm = clicks(frames, rate);
  const continuous = parseMp3Frames(encodeAll(pcm, rate, 128, frames));
  const parts = [];
  for (let start = 0; start < frames; start += 31) {
    const count = Math.min(31, frames - start);
    const part = new Mp3Encoder({ sampleRate: rate, channels: 2, bitrateKbps: 128 });
    part.begin(start);
    if (start > 0) part.prime(pcm, (start - 1) * FRAME);
    part.encode(pcm, start * FRAME, count);
    parts.push(...parseMp3Frames(part.end()));
  }
  assert.deepEqual(parts.map((f) => f.size), continuous.map((f) => f.size));
  assert.deepEqual(parts.map((f) => f.blockTypes.join('')), continuous.map((f) => f.blockTypes.join('')), 'las ventanas coinciden en las fronteras');
  assert.equal(windowSequences(parts).invalid, 0);
});

test('ida y vuelta con ffmpeg: retardo fijo y SNR alta', { skip: !hasFfmpeg() && 'ffmpeg no está instalado' }, () => {
  const rate = 44100;
  const frames = 80;
  const n = frames * FRAME;
  // Barrido de 200 Hz a 4 kHz: al no ser periódico, la alineación tiene un único máximo.
  const tone = new Float32Array(n);
  const seconds = (n - FRAME) / rate;
  const k = Math.log(4000 / 200) / seconds;
  for (let i = 0; i < n - FRAME; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 200 * (Math.exp((k * i) / rate) - 1)) / k);
  const encoder = new Mp3Encoder({ sampleRate: rate, channels: 1, bitrateKbps: 128 });
  encoder.begin(0);
  encoder.encode([tone], 0, frames);
  const { pcm, log } = decodeWithFfmpeg(encoder.end(), 1);
  assert.equal(log, '', `ffmpeg informó: ${log}`);
  const { snr, lag } = snrWithAlignment(tone, pcm, 1);
  assert.equal(lag, 1057);
  assert.ok(snr > 45, `SNR ${snr.toFixed(1)} dB`);
});

test('fuzzing: cualquier combinación produce un flujo que ffmpeg decodifica sin errores', { skip: !hasFfmpeg() && 'ffmpeg no está instalado' }, () => {
  const rand = noise(2024);
  const rates = [32000, 44100, 48000];
  const bitrates = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  for (let c = 0; c < 24; c++) {
    const rate = rates[Math.floor(((rand() + 1) / 2) * 3)];
    const kbps = bitrates[Math.floor(((rand() + 1) / 2) * bitrates.length)];
    const channels = rand() > 0 ? 2 : 1;
    const kind = c % 6;
    const frames = 30;
    const pcm = stereo(frames, (t, i) => {
      switch (kind) {
        case 0: return [rand(), rand()]; // ruido a 0 dBFS
        case 1: { const v = Math.sin(2 * Math.PI * 1000 * t) > 0 ? 1 : -1; return [v, -v]; } // cuadrada saturada
        case 2: return i % 9000 < 50 ? [rand(), rand()] : [0, 0]; // ráfagas entre silencios
        case 3: return [1e-7 * rand(), 0]; // casi silencio
        case 4: { const v = 0.9 * Math.sin(2 * Math.PI * (100 + 8000 * t) * t); return [v, 0.5 * v]; } // barrido
        default: return [0, 0]; // silencio total
      }
    }, rate);
    const mp3 = encodeAll(pcm, rate, kbps, frames, channels);
    assert.equal(windowSequences(parseMp3Frames(mp3)).invalid, 0);
    for (const decoder of ['mp3', 'mp3float']) {
      const r = spawnSync('ffmpeg', ['-v', 'error', '-c:a', decoder, '-f', 'mp3', '-i', 'pipe:0', '-f', 'null', '-'], { input: mp3 });
      assert.equal(r.stderr.toString().trim(), '', `${decoder}: ${rate} Hz, ${kbps} kbps, ${channels} canal(es), caso ${kind}`);
    }
  }
});

test('la DCT-32 generada en línea recta coincide bit a bit con la recursiva', () => {
  const rnd = noise(11);
  const reference = new FastDct3(32);
  for (let r = 0; r < 500; r++) {
    const x = Float64Array.from({ length: 32 }, () => rnd());
    const a = new Float64Array(32);
    const b = new Float64Array(32);
    reference.transform(x, 0, a, 0);
    dct32(x, b);
    assert.deepEqual(b, a);
  }
});

test('la DCT-IV de 18 puntos por FFT de 9 coincide con la definición', () => {
  const rnd = noise(12);
  let worst = 0;
  for (let r = 0; r < 500; r++) {
    const u = Float64Array.from({ length: 18 }, () => rnd());
    const out = new Float64Array(18);
    dct4Length18(u, out, 0);
    for (let k = 0; k < 18; k++) {
      let ref = 0;
      for (let n = 0; n < 18; n++) ref += u[n] * Math.cos((Math.PI / 18) * (n + 0.5) * (k + 0.5));
      worst = Math.max(worst, Math.abs(ref / 9 - out[k]));
    }
  }
  assert.ok(worst < 1e-13, `error máximo ${worst}`);
});

test('contar bits con máximos por tramo da exactamente lo mismo que recorrer las líneas', () => {
  const bands = /** @type {Uint16Array} */ (SCALEFACTOR_BANDS_LONG.get(44100));
  const count = bands.length - 1;
  const starts = Int32Array.from(bands.subarray(0, count));
  const ends = Int32Array.from(bands.subarray(1));
  const coder = new HuffmanCoder(bands);
  const fields = ['bigValues', 'count1', 'table0', 'table1', 'table2', 'region0Count', 'region1Count', 'count1Table', 'address1', 'address2'];
  const rnd = noise(13);
  for (let trial = 0; trial < 300; trial++) {
    const ix = new Int32Array(576);
    const cutoff = 60 + Math.floor(((rnd() + 1) / 2) * 516);
    const peak = [1, 2, 6, 20, 400, 8000][trial % 6];
    for (let i = 0; i < cutoff; i++) {
      const v = Math.floor(Math.abs(rnd()) ** 3 * peak * Math.exp(-i / 180));
      ix[i] = Math.min(8206, v + (rnd() > 0.75 ? 1 : 0));
    }
    let last = -1;
    for (let i = 575; i >= 0; i--) if (ix[i] !== 0) { last = i; break; }
    const max = new Int32Array(count);
    for (let t = 0; t < count; t++) for (let i = starts[t]; i < ends[t]; i++) max[t] = Math.max(max[t], ix[i]);
    const plain = new GranuleInfo();
    const fast = new GranuleInfo();
    const bits = coder.countBits(ix, plain);
    const fastBits = coder.countBits(ix, fast, (last + 2) & ~1, { starts, ends, max, count });
    assert.equal(fastBits, bits);
    for (const f of fields) assert.equal(/** @type {any} */ (fast)[f], /** @type {any} */ (plain)[f], `${f} en el caso ${trial}`);
  }
});

test('el bucle de ruido deja un resultado coherente: el paso elegido cabe, el más fino no, y valores y bits son los de cuantizar de nuevo', () => {
  const longEdges = /** @type {Uint16Array} */ (SCALEFACTOR_BANDS_LONG.get(44100));
  const shortEdges = /** @type {Uint16Array} */ (SCALEFACTOR_BANDS_SHORT.get(44100));
  const coder = new HuffmanCoder(longEdges);
  const allocator = new NoiseAllocator(longEdges, shortEdges);
  const rnd = noise(29);
  const fields = ['bigValues', 'count1', 'table0', 'table1', 'table2', 'region0Count', 'region1Count', 'count1Table', 'address1', 'address2'];
  /**
   * Cuantiza `xr` con un paso y los factores de `info`, aparte del asignador, y cuenta sus bits.
   * @param {Float64Array} xr
   * @param {GranuleInfo} info  Tipo de bloque y factores de escala.
   * @param {number} step
   * @param {Int32Array} ix  Recibe los valores cuantizados.
   * @param {GranuleInfo} huffman  Recibe los campos Huffman.
   * @returns {number} Bits Huffman.
   */
  const quantizeAgain = (xr, info, step, ix, huffman) => {
    const short = info.blockType === 2;
    const multiplier = info.scalefacScale === 1 ? 2 : 1;
    ix.fill(0);
    for (let t = 0; t < (short ? 39 : 22); t++) {
      const band = short ? Math.floor(t / 3) : t;
      const width = short ? shortEdges[band + 1] - shortEdges[band] : 0;
      const start = short ? 3 * shortEdges[band] + (t % 3) * width : longEdges[t];
      const end = short ? start + width : longEdges[t + 1];
      const slot = short ? (band < 12 ? t : -1) : t < 21 ? t : -1;
      const scale = stepScale(step) * SCALEFACTOR_GAIN34[slot >= 0 ? info.sf[slot] * multiplier : 0];
      for (let i = start; i < end; i++) {
        const a = Math.abs(xr[i]);
        ix[i] = (Math.sqrt(a * Math.sqrt(a)) * scale + ROUNDING) | 0;
      }
    }
    huffman.blockType = info.blockType;
    return coder.countBits(ix, huffman);
  };
  for (let trial = 0; trial < 120; trial++) {
    const short = trial % 4 === 3;
    const xr = new Float64Array(576);
    const tilt = 60 + 200 * Math.abs(rnd());
    const loud = 10 ** (-1 - 3 * Math.abs(rnd()));
    for (let i = 0; i < 576; i++) xr[i] = rnd() * loud * Math.exp(-i / tilt) * (rnd() > 0.9 ? 8 : 1);
    const xmin = new Float64Array(39);
    for (let t = 0; t < 39; t++) xmin[t] = loud * loud * 10 ** (-1.5 - 2.5 * Math.abs(rnd()));
    const info = new GranuleInfo();
    info.blockType = short ? 2 : 0;
    const budget = 150 + Math.floor(Math.abs(rnd()) * 3800);
    const limit = Math.min(budget, 4095);
    const used = allocator.quantize(xr, 0, xmin, info, budget);
    if (used === 0) continue;
    const step = info.globalGain - 210;
    const factors = new GranuleInfo();
    factors.copyFrom(info);
    const part2 = selectScalefacCompress(factors);
    const ix = new Int32Array(576);
    const huffman = new GranuleInfo();
    const bits = quantizeAgain(xr, info, step, ix, huffman);
    assert.deepEqual(Array.from(/** @type {any} */ (allocator).bestIx), Array.from(ix), `valores cuantizados del caso ${trial}`);
    assert.equal(used, part2 + bits, `bits del caso ${trial}`);
    for (const f of fields) assert.equal(/** @type {any} */ (info)[f], /** @type {any} */ (huffman)[f], `${f} en el caso ${trial}`);
    assert.ok(used <= limit, `cabe en el presupuesto (caso ${trial})`);
    if (step > -210) {
      const finer = quantizeAgain(xr, info, step - 1, new Int32Array(576), new GranuleInfo());
      assert.ok(part2 + finer > limit, `el paso más fino no cabe (caso ${trial})`);
    }
  }
});

test('solo se copia un MP3 de origen cuando la copia cumple los ajustes pedidos', () => {
  const stereo128 = { sampleRate: 44100, channels: 2, bitrateKbps: 128 };
  /** @type {{ ratePreference: 'original' | 44100 | 48000, channelPreference: 'joint' | 'stereo' | 'mono', bitrateKbps: number }} */
  const base = { ratePreference: 'original', channelPreference: 'joint', bitrateKbps: 192 };
  assert.equal(canCopyMp3(stereo128, base), true);
  assert.equal(canCopyMp3(stereo128, { ...base, bitrateKbps: 128 }), true);
  assert.equal(canCopyMp3(stereo128, { ...base, ratePreference: 44100 }), true);
  assert.equal(canCopyMp3(stereo128, { ...base, bitrateKbps: 96 }), false, 'se pidió un archivo más pequeño');
  assert.equal(canCopyMp3(stereo128, { ...base, ratePreference: 48000 }), false, 'se pidió otra frecuencia');
  assert.equal(canCopyMp3(stereo128, { ...base, channelPreference: 'mono' }), false, 'se pidió mono');
  assert.equal(canCopyMp3({ ...stereo128, channels: 1 }, { ...base, channelPreference: 'mono' }), true);
  assert.equal(canCopyMp3({ ...stereo128, bitrateKbps: 0 }, base), false, 'formato libre');
});

test('el saneado de la entrada deja NaN en 0 y recorta lo que se sale del rango', () => {
  assert.equal(SAMPLE_LIMIT, 2);
  const samples = Float32Array.of(NaN, 0.5, NaN, Infinity, -Infinity, 2.5, -7, 1.5, -0.25, 0, 3e38, -3e38, 2, -2, NaN);
  sanitizeSamples(samples, 1, samples.length - 1);
  assert.deepEqual(Array.from(samples.subarray(1, samples.length - 1)), [0.5, 0, 2, -2, 2, -2, 1.5, -0.25, 0, 2, -2, 2, -2]);
  assert.ok(Number.isNaN(samples[0]) && Number.isNaN(samples[samples.length - 1]), 'fuera del tramo no toca nada');
  // Tramos y posiciones al azar frente a la regla escrita aparte (el escaneo va de ocho en ocho).
  const special = [NaN, Infinity, -Infinity, 2, -2, 2.0000002, -2.0000002, 1.9999999, -1.9999999, 1e30, -1e30, 3];
  let seed = 3;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let trial = 0; trial < 300; trial++) {
    const plane = new Float32Array(1 + Math.floor(random() * 70));
    for (let i = 0; i < plane.length; i++) {
      plane[i] = random() < 0.15 ? special[Math.floor(random() * special.length)] : 4 * random() - 2;
    }
    const start = Math.floor(random() * plane.length);
    const end = start + Math.floor(random() * (plane.length - start + 1));
    const expected = Array.from(plane, (x, i) => (i < start || i >= end ? x : Number.isNaN(x) ? 0 : Math.max(-2, Math.min(2, x))));
    sanitizeSamples(plane, start, end);
    assert.deepEqual(Array.from(plane), expected, `prueba ${trial}`);
  }
});

test('un NaN o un infinito sueltos ya no silencian el MP3', { skip: !hasFfmpeg() && 'ffmpeg no está instalado' }, () => {
  const frames = 40;
  const rate = 44100;
  const samples = (2 + frames + 1) * FRAME;
  const make = () => {
    const plane = new Float32Array(samples);
    for (let i = 0; i < frames * FRAME; i++) plane[2 * FRAME + i] = 0.3 * Math.sin((2 * Math.PI * 330 * i) / rate);
    return plane;
  };
  const clean = make();
  const dirty = make();
  for (let i = 2 * FRAME; i < samples - FRAME; i += 997) dirty[i] = NaN;
  for (let i = 2 * FRAME + 500; i < samples - FRAME; i += 4999) dirty[i] = Infinity;
  const config = { sampleRate: rate, channels: /** @type {const} */ (1), bitrateKbps: 128 };
  const reference = decodeWithFfmpeg(new Mp3Encoder(config).encodeSegment([clean], 0, frames), 1).pcm;
  const decoded = decodeWithFfmpeg(new Mp3Encoder(config).encodeSegment([dirty], 0, frames), 1).pcm;
  let silent = 0;
  for (let f = 2; f < frames - 2; f++) {
    let energy = 0;
    for (let i = f * FRAME; i < (f + 1) * FRAME; i++) energy += decoded[i] * decoded[i];
    if (Math.sqrt(energy / FRAME) < 0.01) silent++;
  }
  assert.equal(silent, 0, 'ningún frame en silencio');
  let cross = 0;
  let a = 0;
  let b = 0;
  for (let i = 3 * FRAME; i < (frames - 2) * FRAME; i++) {
    cross += decoded[i] * reference[i];
    a += decoded[i] * decoded[i];
    b += reference[i] * reference[i];
  }
  assert.ok(cross / Math.sqrt(a * b) > 0.95, `forma de onda conservada (correlación ${(cross / Math.sqrt(a * b)).toFixed(3)})`);
});
