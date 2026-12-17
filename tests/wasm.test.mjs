import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Mp3Encoder } from '../js/codec/mp3/mp3-encoder.js';
import { WasmMp3Encoder, segmentSamples } from '../js/codec/mp3/wasm/wasm-mp3-encoder.js';
import { decodeWithFfmpeg, hasFfmpeg, parseMp3Frames, snrWithAlignment, windowSequences } from './helpers.mjs';

const FRAME = 1152;
const PRODUCTION = new URL('../js/codec/mp3/wasm/mp3-encoder.wasm', import.meta.url);
const VALIDATION = new URL('../wasm/build/mp3-encoder-f64.wasm', import.meta.url);

/** @param {URL} url */
const load = (url) => WasmMp3Encoder.instantiate(new WebAssembly.Module(readFileSync(url)));

/** Ruido determinista en [-1, 1). @param {number} seed */
function noise(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
}

/**
 * Señal de prueba en estéreo, con el contexto de un segmento (dos frames de silencio
 * delante): acordes, ráfagas de ruido y chasquidos (ataques que piden bloques cortos).
 * @param {number} frames  Frames a codificar.
 * @param {number} rate
 * @returns {Float32Array[]}
 */
function segment(frames, rate) {
  const rand = noise(frames * 7 + rate);
  const planes = [new Float32Array(segmentSamples(frames)), new Float32Array(segmentSamples(frames))];
  for (let i = 0; i < frames * FRAME; i++) {
    const t = i / rate;
    const chord = 0.2 * Math.sin(2 * Math.PI * 220 * t) + 0.15 * Math.sin(2 * Math.PI * 277.2 * t) + 0.1 * Math.sin(2 * Math.PI * 3300 * t);
    const phase = t % 0.37;
    const click = phase < 0.015 ? 0.7 * rand() * Math.exp(-phase / 0.004) : 0;
    const hiss = t % 1.3 < 0.4 ? 0.08 * rand() : 0;
    planes[0][2 * FRAME + i] = chord + click + hiss;
    planes[1][2 * FRAME + i] = 0.8 * chord - 0.5 * click + hiss;
  }
  return planes;
}

/**
 * La versión JavaScript con la misma operación que usa el worker (`encodeSegment`: saneado,
 * cebado con el frame anterior y codificación desde el tercer frame del segmento).
 * @param {Float32Array[]} planes @param {import('../js/codec/mp3/mp3-encoder.js').Mp3EncoderOptions} config @param {number} frames
 */
function encodeWithJs(planes, config, frames) {
  return new Mp3Encoder(config).encodeSegment(planes, 0, frames);
}

/**
 * Copia de los planos con NaN, infinitos y magnitudes enormes salpicados (lo que puede dejar
 * un decodificador defectuoso o un PCM en coma flotante corrupto).
 * @param {Float32Array[]} planes
 * @returns {Float32Array[]}
 */
function corrupt(planes) {
  return planes.map((plane, c) => {
    const copy = plane.slice();
    for (let i = 2 * FRAME + c; i < copy.length - FRAME; i++) {
      if (i % 997 === 0) copy[i] = NaN;
      else if (i % 1501 === 0) copy[i] = Infinity;
      else if (i % 1777 === 0) copy[i] = -Infinity;
      else if (i % 2003 === 0) copy[i] = -3e38;
      else if (i % 4801 < 300) copy[i] *= 1e6;
    }
    return copy;
  });
}

/**
 * La regla de saneado escrita aparte (NaN a 0, recorte a ±2) para comprobar el módulo
 * WebAssembly sin depender de la versión JavaScript.
 * @param {Float32Array[]} planes
 * @returns {Float32Array[]}
 */
function sanitizedCopy(planes) {
  return planes.map((plane) => plane.map((x) => (Number.isNaN(x) ? 0 : Math.max(-2, Math.min(2, x)))));
}

/** @type {ReadonlyArray<[number, 1 | 2, number, 'joint' | 'stereo', 'standard' | 'fast']>} */
const CONFIGS = [
  [44100, 2, 128, 'joint', 'standard'],
  [44100, 2, 64, 'joint', 'standard'],
  [48000, 2, 320, 'stereo', 'standard'],
  [32000, 1, 48, 'joint', 'standard'],
  [44100, 1, 96, 'joint', 'fast'],
  [48000, 2, 192, 'joint', 'fast'],
];

test('la compilación de validación (double) coincide byte a byte con JavaScript', async () => {
  const wasm = await load(VALIDATION);
  for (const [sampleRate, channels, bitrateKbps, stereoMode, speed] of CONFIGS) {
    const frames = 60;
    const planes = segment(frames, sampleRate).slice(0, channels);
    const config = { sampleRate, channels, bitrateKbps, stereoMode, speed };
    const expected = encodeWithJs(planes, config, frames);
    wasm.configure(config);
    const actual = wasm.encodeSegment(planes, 0, frames);
    assert.ok(
      actual.length === expected.length && actual.every((byte, i) => byte === expected[i]),
      `${sampleRate} Hz, ${channels} canal(es), ${bitrateKbps} kbps, ${stereoMode}, ${speed}`,
    );
  }
});

test('la compilación de producción (float con SIMD) da un flujo válido de la misma calidad', { skip: !hasFfmpeg() && 'ffmpeg no está instalado' }, async () => {
  const wasm = await load(PRODUCTION);
  for (const [sampleRate, channels, bitrateKbps, stereoMode, speed] of CONFIGS) {
    const frames = 80;
    const planes = segment(frames, sampleRate).slice(0, channels);
    const config = { sampleRate, channels, bitrateKbps, stereoMode, speed };
    const label = `${sampleRate} Hz, ${channels} canal(es), ${bitrateKbps} kbps, ${stereoMode}, ${speed}`;
    const reference = encodeWithJs(planes, config, frames);
    wasm.configure(config);
    const mp3 = wasm.encodeSegment(planes, 0, frames);
    const parsed = parseMp3Frames(mp3);
    assert.deepEqual(parsed.map((f) => f.size), parseMp3Frames(reference).map((f) => f.size), `${label}: mismos tamaños de frame`);
    assert.equal(windowSequences(parsed).invalid, 0, `${label}: secuencia de ventanas válida`);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 'null', '-'], { input: mp3 });
    assert.equal(r.stderr.toString().trim(), '', `${label}: ffmpeg lo decodifica sin errores`);
    const original = planes[0].subarray(2 * FRAME, (2 + frames) * FRAME);
    const ours = snrWithAlignment(original, decodeWithFfmpeg(mp3, channels).pcm, channels).snr;
    const theirs = snrWithAlignment(original, decodeWithFfmpeg(reference, channels).pcm, channels).snr;
    assert.ok(Math.abs(ours - theirs) < 0.5, `${label}: SNR ${ours.toFixed(2)} dB frente a ${theirs.toFixed(2)} dB de JavaScript`);
  }
});

test('los segmentos de WebAssembly encajan en un flujo continuo con los de JavaScript', { skip: !hasFfmpeg() && 'ffmpeg no está instalado' }, async () => {
  const wasm = await load(PRODUCTION);
  const sampleRate = 44100;
  const config = { sampleRate, channels: /** @type {const} */ (2), bitrateKbps: 128, stereoMode: /** @type {const} */ ('joint'), speed: /** @type {const} */ ('standard') };
  // Dos segmentos consecutivos de 40 frames cortados de la misma señal: uno con cada motor.
  const whole = segment(80, sampleRate);
  const cut = (/** @type {number} */ startFrame) => whole.map((plane) => plane.slice(startFrame * FRAME, (startFrame + 2 + 40 + 1) * FRAME));
  wasm.configure(config);
  const first = wasm.encodeSegment(cut(0), 0, 40);
  const tail = new Mp3Encoder(config).encodeSegment(cut(40), 40, 40);
  const stream = new Uint8Array(first.length + tail.length);
  stream.set(first);
  stream.set(tail, first.length);
  const frames = parseMp3Frames(stream);
  assert.equal(frames.length, 80);
  assert.equal(windowSequences(frames).invalid, 0, 'la frontera respeta la secuencia de ventanas');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 'null', '-'], { input: stream });
  assert.equal(r.stderr.toString().trim(), '', 'ffmpeg decodifica el flujo unido sin errores');
});

test('NaN, infinitos y magnitudes enormes se sanean igual en JavaScript y en WebAssembly', async () => {
  const validation = await load(VALIDATION);
  const production = await load(PRODUCTION);
  for (const [sampleRate, channels, bitrateKbps, stereoMode, speed] of [CONFIGS[0], CONFIGS[3]]) {
    const frames = 40;
    const clean = segment(frames, sampleRate).slice(0, channels);
    const dirty = corrupt(clean);
    const config = { sampleRate, channels, bitrateKbps, stereoMode, speed };
    const label = `${sampleRate} Hz, ${channels} canal(es)`;
    // JavaScript y la compilación de validación siguen coincidiendo byte a byte.
    const js = encodeWithJs(dirty.map((plane) => plane.slice()), config, frames);
    validation.configure(config);
    const f64 = validation.encodeSegment(dirty, 0, frames);
    assert.ok(js.length === f64.length && js.every((byte, i) => byte === f64[i]), `${label}: JavaScript = validación`);
    // La compilación de producción sanea dentro del módulo con la misma regla.
    production.configure(config);
    const fromDirty = production.encodeSegment(dirty, 0, frames);
    const fromSanitized = production.encodeSegment(sanitizedCopy(dirty), 0, frames);
    assert.ok(fromDirty.length === fromSanitized.length && fromDirty.every((byte, i) => byte === fromSanitized[i]), `${label}: producción sanea igual`);
    assert.equal(parseMp3Frames(fromDirty).length, frames, `${label}: flujo completo`);
  }
});
