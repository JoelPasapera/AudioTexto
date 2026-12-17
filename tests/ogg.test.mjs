// Ogg encadenado: varias pistas seguidas en un archivo, cada una con su códec y formato.
import assert from 'node:assert/strict';
import test from 'node:test';
import { detectContainer, SNIFF_BYTES } from '../js/media/container-sniffer.js';
import { openDemuxer } from '../js/media/open-demuxer.js';
import { ffmpegFile, ffmpegSamples, ffprobePacketSizes, hasFfmpeg, memorySource } from './helpers.mjs';

const noFfmpeg = !hasFfmpeg() && 'ffmpeg no está instalado';

/**
 * @param {number} seconds
 * @param {number} rate
 * @param {number} channels
 * @param {number} frequency
 */
const tone = (seconds, rate, channels, frequency) => ['-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=${rate}:duration=${seconds}`, '-ac', String(channels)];

/**
 * Recorre una pista entera: tamaños de sus paquetes y el total que anuncia su último lote.
 * @param {AsyncGenerator<import('../js/media/audio-track.js').SampleBatch, void, void>} batches
 */
async function readLink(batches) {
  /** @type {number[]} */
  const sizes = [];
  /** @type {number | undefined} */
  let streamFrames;
  for await (const batch of batches) {
    sizes.push(...batch.sizes);
    if (batch.streamFrames !== undefined) streamFrames = batch.streamFrames;
  }
  return { sizes, streamFrames };
}

/** @param {Uint8Array[]} parts */
function join(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** @param {Uint8Array} bytes */
async function open(bytes) {
  const source = memorySource(bytes);
  return openDemuxer(detectContainer(await source.read(0, SNIFF_BYTES)), source);
}

/** CRC-32 de Ogg (polinomio 0x04C11DB7 sin reflejar), para fabricar páginas en las pruebas. */
const CRC = Uint32Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

/**
 * Una página Ogg con un solo paquete pequeño.
 * @param {number} serial
 * @param {number} type  Bits de tipo (2 = primera, 4 = última).
 * @param {number} sequence
 * @param {Uint8Array} packet  Menos de 255 bytes.
 */
function page(serial, type, sequence, packet) {
  const out = new Uint8Array(28 + packet.length);
  const view = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53, 0, type], 0);
  view.setUint32(6, 0, true);
  view.setUint32(10, 0, true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  out[26] = 1;
  out[27] = packet.length;
  out.set(packet, 28);
  let crc = 0;
  for (const byte of out) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  view.setUint32(22, crc, true);
  return out;
}

test('Ogg encadenado: cada pista con su códec, frecuencia y canales, y su total al final', { skip: noFfmpeg }, async () => {
  const first = ffmpegFile('cadena-1.opus', [...tone(1.5, 48000, 2, 440), '-c:a', 'libopus', '-b:a', '64k']);
  const second = ffmpegFile('cadena-2.ogg', [...tone(1.2, 44100, 1, 660), '-c:a', 'libvorbis', '-q:a', '3']);
  const third = ffmpegFile('cadena-3.opus', [...tone(0.7, 24000, 1, 880), '-c:a', 'libopus', '-b:a', '32k']);
  const demuxer = await open(join(first.bytes, second.bytes, third.bytes));
  const track = demuxer.audioTrack;
  assert.equal(track?.codec, 'opus');
  // El final del archivo no es de la primera pista: se recorre para sumar las tres.
  assert.ok(Math.abs((track?.durationSeconds ?? 0) - 3.4) < 0.002, `duración total ${track?.durationSeconds}`);

  const one = await readLink(demuxer.samples());
  assert.deepEqual(one.sizes, ffprobePacketSizes(first.path));
  assert.equal(one.streamFrames, 1.5 * 48000, 'gránulo final menos el pre-skip');

  const link2 = await demuxer.nextLink?.();
  assert.ok(link2);
  assert.deepEqual([link2.track.codec, link2.track.sampleRate, link2.track.channels], ['vorbis', 44100, 1]);
  const two = await readLink(link2.samples());
  assert.deepEqual(two.sizes, ffprobePacketSizes(second.path));
  assert.equal(two.streamFrames, Math.round(1.2 * 44100));
  // Se puede recorrer otra vez (si la decodificación en paralelo tuviera que repetirse).
  assert.deepEqual((await readLink(link2.samples())).sizes, two.sizes);

  const link3 = await demuxer.nextLink?.();
  assert.equal(link3?.track.codec, 'opus');
  const three = await readLink(/** @type {any} */ (link3).samples());
  assert.deepEqual(three.sizes, ffprobePacketSizes(third.path));
  assert.equal(three.streamFrames, 0.7 * 48000);
  assert.equal(await demuxer.nextLink?.(), null);

  // El total de cada pista es el mismo que da FFmpeg al decodificarla.
  assert.equal(ffmpegSamples(first.path).length / 2, one.streamFrames);
  assert.equal(ffmpegSamples(second.path).length, two.streamFrames);
});

test('Ogg pegado consigo mismo (mismo número de serie) y pistas sin audio o ilegibles', { skip: noFfmpeg }, async () => {
  const voice = ffmpegFile('pegado.opus', [...tone(0.8, 48000, 1, 300), '-c:a', 'libopus', '-b:a', '24k']);
  const twice = await open(join(voice.bytes, voice.bytes));
  const first = await readLink(twice.samples());
  const again = await twice.nextLink?.();
  assert.ok(again, 'la segunda copia empieza con páginas iniciales tras el final de la primera');
  assert.deepEqual((await readLink(again.samples())).sizes, first.sizes);
  assert.equal(await twice.nextLink?.(), null);

  // Una pista solo de video (Theora) en medio se salta; una de Speex no se puede leer.
  const videoOnly = join(page(77, 2, 0, Uint8Array.from('\x80theora\x03\x02\x01', (c) => c.charCodeAt(0))), page(77, 4, 1, new Uint8Array(20)));
  const withVideo = await open(join(voice.bytes, videoOnly, voice.bytes));
  await readLink(withVideo.samples());
  const afterVideo = await withVideo.nextLink?.();
  assert.equal(afterVideo?.track.codec, 'opus');

  const speex = join(page(91, 2, 0, Uint8Array.from('Speex   1.2rc1', (c) => c.charCodeAt(0))), page(91, 4, 1, new Uint8Array(30)));
  const withSpeex = await open(join(voice.bytes, speex));
  await readLink(withSpeex.samples());
  await assert.rejects(Promise.resolve(withSpeex.nextLink?.()), /Speex/);
});
