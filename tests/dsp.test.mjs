import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Downmixer } from '../js/dsp/downmix.js';
import { ResamplingKernel } from '../js/dsp/resampling-kernel.js';
import { StreamResampler } from '../js/dsp/stream-resampler.js';
import { nearestSupportedRate, resolveOutputFormat } from '../js/codec/mp3/output-format.js';

/**
 * Remuestrea una señal entera de una vez.
 * @param {ResamplingKernel} kernel
 * @param {Float32Array[]} input
 * @returns {Float32Array[]}
 */
function renderWhole(kernel, input) {
  const length = kernel.outputLength(input[0].length);
  const first = kernel.inputStart(0);
  const end = kernel.inputEnd(length);
  // Tramo de entrada con ceros fuera del flujo, como lo prepara el segmentador.
  const padded = input.map((plane) => {
    const p = new Float32Array(end - first);
    p.set(plane, -first);
    return p;
  });
  const out = input.map(() => new Float32Array(length));
  kernel.render(padded, first, 0, length, length, out, 0);
  return out;
}

/** @param {number} from @param {number} to @param {number} freq */
function resampleSnr(from, to, freq) {
  const input = Float32Array.from({ length: from }, (_, i) => 0.5 * Math.sin((2 * Math.PI * freq * i) / from));
  const [out] = renderWhole(new ResamplingKernel(from, to), [input]);
  let e = 0;
  let p = 0;
  for (let k = 200; k < out.length - 200; k++) {
    const ref = 0.5 * Math.sin((2 * Math.PI * freq * k) / to);
    e += (out[k] - ref) ** 2;
    p += ref * ref;
  }
  return { snr: 10 * Math.log10(p / e), length: out.length };
}

test('el remuestreador conserva la señal en subida y en bajada', () => {
  for (const [from, to, f] of [[48000, 44100, 3000], [22050, 44100, 1000], [96000, 48000, 15000]]) {
    const { snr, length } = resampleSnr(from, to, f);
    assert.ok(snr > 80, `${from}→${to}: ${snr.toFixed(1)} dB`);
    assert.ok(Math.abs(length - to) <= 1, `${from}→${to}: ${length} muestras`);
  }
});

test('la mezcla 5.1 → estéreo nunca satura', () => {
  const mix = new Downmixer(6, 2);
  const frames = 64;
  const input = Array.from({ length: 6 }, () => new Float32Array(frames).fill(1));
  const output = [new Float32Array(frames), new Float32Array(frames)];
  mix.process(input, frames, output);
  for (const plane of output) for (const v of plane) assert.ok(v <= 1 + 1e-6 && v > 0.9, `valor ${v}`);
});

test('la política de formato elige frecuencias y canales válidos para MPEG-1', () => {
  assert.equal(nearestSupportedRate(48000), 48000);
  assert.equal(nearestSupportedRate(22050), 44100);
  assert.equal(nearestSupportedRate(16000), 32000);
  assert.equal(nearestSupportedRate(96000), 48000);
  assert.deepEqual(resolveOutputFormat({ sourceRate: 44100, sourceChannels: 6, ratePreference: 'original', channelPreference: 'joint' }), { sampleRate: 44100, channels: 2, stereoMode: 'joint' });
  assert.equal(resolveOutputFormat({ sourceRate: 48000, sourceChannels: 1, ratePreference: 44100, channelPreference: 'stereo' }).channels, 1);
});

test('remuestrear por tramos sueltos da exactamente lo mismo que de una vez', () => {
  let seed = 3;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  for (const [from, to, channels] of [[48000, 44100, 2], [22050, 44100, 1], [96000, 48000, 2], [44100, 32000, 1], [11025, 48000, 2]]) {
    const n = Math.round(from * 0.37);
    const input = Array.from({ length: channels }, () => Float32Array.from({ length: n }, () => rnd()));
    const kernel = new ResamplingKernel(from, to);
    const whole = renderWhole(kernel, input);
    const length = whole[0].length;
    // Tramos de salida al azar (incluidos algunos que empiezan antes de 0 o acaban después del final).
    for (let t = 0; t < 40; t++) {
      const start = Math.floor(rnd() * (length + 4000)) - 2000;
      const count = 1 + Math.floor(Math.abs(rnd()) * 3000);
      const first = kernel.inputStart(start);
      const end = kernel.inputEnd(start + count);
      const slice = input.map((plane) => {
        const p = new Float32Array(end - first);
        for (let i = first; i < end; i++) if (i >= 0 && i < n) p[i - first] = plane[i];
        return p;
      });
      const out = input.map(() => new Float32Array(count));
      kernel.render(slice, first, start, count, length, out, 0);
      for (let c = 0; c < channels; c++) {
        for (let k = 0; k < count; k++) {
          const i = start + k;
          const expected = i >= 0 && i < length ? whole[c][i] : 0;
          assert.ok(Object.is(out[c][k], expected), `${from}→${to}, salida ${i}`);
        }
      }
    }
  }
});

test('el remuestreo de un flujo por trozos da exactamente lo mismo que de una vez', () => {
  let seed = 11;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  for (const [from, to, channels] of [[44100, 48000, 2], [48000, 44100, 1], [16000, 48000, 2], [96000, 44100, 2]]) {
    const n = Math.round(from * 0.61);
    const input = Array.from({ length: channels }, () => Float32Array.from({ length: n }, () => rnd()));
    const whole = renderWhole(new ResamplingKernel(from, to), input);
    const resampler = new StreamResampler(from, to, channels);
    /** @type {Float32Array[]} */
    const out = input.map(() => new Float32Array(whole[0].length + 10));
    let produced = 0;
    /** @param {ReadonlyArray<Float32Array>} planes @param {number} frames */
    const collect = (planes, frames) => {
      planes.forEach((plane, c) => out[c].set(plane.subarray(0, frames), produced));
      produced += frames;
    };
    // Trozos de tamaño al azar, algunos de una sola muestra.
    for (let at = 0; at < n; ) {
      const size = Math.min(n - at, rnd() > 0.8 ? 1 : 1 + Math.floor(Math.abs(rnd()) * 5000));
      resampler.push(input.map((plane) => plane.subarray(at, at + size)), size, collect);
      at += size;
    }
    resampler.finish(collect);
    assert.equal(produced, whole[0].length, `${from}→${to}: número de salidas`);
    for (let c = 0; c < channels; c++) {
      for (let k = 0; k < produced; k++) assert.ok(Object.is(out[c][k], whole[c][k]), `${from}→${to}, salida ${k}`);
    }
  }
});

test('la mezcla pesa cada canal por su altavoz si el contenedor lo declara', () => {
  const H = Math.SQRT1_2;
  /** @param {Downmixer} mixer @param {number} channel */
  const gains = (mixer, channel) => {
    const input = Array.from({ length: mixer.sourceChannels }, (_, c) => Float32Array.of(c === channel ? 1 : 0));
    const output = [new Float32Array(1), new Float32Array(1)];
    mixer.process(input, 1, output);
    return [output[0][0], output[1][0]];
  };
  // 4.0 (L R C Cs): sin la disposición se tomaría por cuadrafónico (L R Ls Rs).
  const front = new Downmixer(4, 2, [0x1, 0x2, 0x4, 0x100]);
  const norm = 1 + H + 0.5;
  assert.deepEqual(gains(front, 2).map((g) => g.toFixed(6)), [H / norm, H / norm].map((g) => g.toFixed(6)), 'el central, a los dos lados');
  assert.deepEqual(gains(front, 3).map((g) => g.toFixed(6)), [0.5 / norm, 0.5 / norm].map((g) => g.toFixed(6)));
  // 5.1 en otro orden (C L R Ls Rs LFE, el de AAC): igual que el 5.1 de WAVE, canal a canal.
  const wave = new Downmixer(6, 2);
  const aacOrder = new Downmixer(6, 2, [0x4, 0x1, 0x2, 0x200, 0x400, 0x8]);
  const waveIndexOf = [2, 0, 1, 4, 5, 3];
  for (let c = 0; c < 6; c++) assert.deepEqual(gains(aacOrder, c), gains(wave, waveIndexOf[c]), `canal ${c}`);
  // La disposición estándar da exactamente la misma matriz que suponer el orden de WAVE.
  const declared = new Downmixer(6, 2, [0x1, 0x2, 0x4, 0x8, 0x10, 0x20]);
  for (let c = 0; c < 6; c++) assert.deepEqual(gains(declared, c), gains(wave, c));
  // Mono y estéreo no cambian; sin ningún altavoz conocido, se usa el orden habitual.
  assert.ok(new Downmixer(2, 2, [0x4, 0x8]).isIdentity);
  assert.deepEqual(gains(new Downmixer(3, 2, [0, 0, 0]), 2), gains(new Downmixer(3, 2), 2));
});
