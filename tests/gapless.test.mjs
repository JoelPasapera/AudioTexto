// Recorte exacto (reproducción sin huecos): lo que cada contenedor dice que sobra.
import assert from 'node:assert/strict';
import test from 'node:test';
import { detectContainer, SNIFF_BYTES } from '../js/media/container-sniffer.js';
import { openDemuxer } from '../js/media/open-demuxer.js';
import { ffmpegFile, hasFfmpeg, memorySource } from './helpers.mjs';

const noFfmpeg = !hasFfmpeg() && 'ffmpeg no está instalado';

/**
 * @param {number} rate
 * @param {number} seconds
 */
const sine = (rate, seconds) => ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${rate}:duration=${seconds}`];

/**
 * Abre un archivo y recorre sus lotes; devuelve la pista y el total del último lote.
 * @param {Uint8Array} bytes
 */
async function inspect(bytes) {
  const source = memorySource(bytes);
  const demuxer = await openDemuxer(detectContainer(await source.read(0, SNIFF_BYTES)), source);
  /** @type {number | undefined} */
  let streamFrames;
  let packets = 0;
  for await (const batch of demuxer.samples()) {
    packets += batch.sizes.length;
    if (batch.streamFrames !== undefined) streamFrames = batch.streamFrames;
  }
  return { track: demuxer.audioTrack, streamFrames, packets };
}

test('MP4: la lista de ediciones da el retardo y el relleno del AAC y del Opus', { skip: noFfmpeg }, async () => {
  // AAC-LC: 1024 muestras de retardo del codificador delante y el último paquete acortado.
  const aac = await inspect(ffmpegFile('gap.m4a', [...sine(44100, 2.5), '-c:a', 'aac', '-b:a', '128k']).bytes);
  assert.deepEqual(aac.track?.trim, { skipFrames: 1024, totalFrames: 110250 });
  assert.equal(aac.track?.durationSeconds, 2.5);

  // En un video, la pista de audio tiene su propia edición.
  const video = await inspect(ffmpegFile('gap.mp4', ['-f', 'lavfi', '-i', 'testsrc=d=2:s=96x64:r=25', ...sine(48000, 2), '-c:v', 'libx264', '-c:a', 'aac', '-shortest']).bytes);
  assert.deepEqual(video.track?.trim, { skipFrames: 1024, totalFrames: 96000 });

  // Opus: el decodificador ya descarta su pre-skip; solo se recorta el relleno final.
  const opus = await inspect(ffmpegFile('gap-opus.mp4', [...sine(48000, 2.5), '-c:a', 'libopus', '-b:a', '64k']).bytes);
  assert.deepEqual(opus.track?.trim, { skipFrames: 0, totalFrames: 120000 });

  // Sin lista de ediciones no se recorta nada.
  const plain = await inspect(ffmpegFile('gap-noedit.m4a', [...sine(44100, 1), '-c:a', 'aac', '-use_editlist', '0']).bytes);
  assert.equal(plain.track?.trim, undefined);
});

test('MP4 fragmentado: de la edición solo vale el recorte del principio', { skip: noFfmpeg }, async () => {
  // Con delay_moov, FFmpeg escribe la edición (de duración 0, «hasta el final») y el audio va
  // en fragmentos de medio segundo que la tabla de moov no cuenta.
  const fragmented = ['-movflags', 'frag_keyframe+empty_moov+delay_moov'];
  const aac = await inspect(ffmpegFile('gap-frag.mp4', [...sine(44100, 3), '-c:a', 'aac', '-b:a', '128k', '-frag_duration', '500000', ...fragmented]).bytes);
  assert.deepEqual(aac.track?.trim, { skipFrames: 1024, totalFrames: null });
  assert.equal(aac.packets, Math.ceil((3 * 44100 + 1024) / 1024));

  const opus = await inspect(ffmpegFile('gap-frag-opus.mp4', [...sine(48000, 2.5), '-c:a', 'libopus', '-b:a', '64k', ...fragmented]).bytes);
  assert.deepEqual(opus.track?.trim, { skipFrames: 0, totalFrames: null });

  // Sin edición (lo habitual con empty_moov) no hay nada que recortar.
  const plain = await inspect(ffmpegFile('gap-frag-noedit.mp4', [...sine(44100, 1), '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov']).bytes);
  assert.equal(plain.track?.trim, undefined);
});

test('WebM: el DiscardPadding del último bloque de Opus da el total de muestras', { skip: noFfmpeg }, async () => {
  const webm = await inspect(ffmpegFile('gap.webm', [...sine(48000, 2.5), '-c:a', 'libopus', '-b:a', '64k']).bytes);
  assert.equal(webm.streamFrames, 120000);
  // El pre-skip lo descarta el propio decodificador de Opus: el contenedor no añade recorte.
  assert.equal(webm.track?.trim, undefined);
  // MediaRecorder y otros no siempre lo escriben: sin él no hay recorte.
  const mkv = await inspect(ffmpegFile('gap.mka', [...sine(48000, 1), '-c:a', 'libvorbis']).bytes);
  assert.equal(mkv.streamFrames, undefined);
});

test('Matroska: el CodecDelay da el retardo que el codificador AAC puso delante', { skip: noFfmpeg }, async () => {
  // FFmpeg escribe 23219955 ns: 1024 muestras a 44.1 kHz.
  const aac = await inspect(ffmpegFile('gap-aac.mka', [...sine(44100, 1.5), '-c:a', 'aac', '-b:a', '128k']).bytes);
  assert.deepEqual(aac.track?.trim, { skipFrames: 1024, totalFrames: null });
  const video = await inspect(ffmpegFile('gap-aac.mkv', ['-f', 'lavfi', '-i', 'testsrc=d=1:s=96x64:r=25', ...sine(48000, 1), '-c:v', 'libx264', '-c:a', 'aac', '-shortest']).bytes);
  assert.deepEqual(video.track?.trim, { skipFrames: 1024, totalFrames: null });
});

test('Ogg: la posición de gránulo final da el total de Opus y de Vorbis', { skip: noFfmpeg }, async () => {
  const opus = await inspect(ffmpegFile('gap.opus', [...sine(48000, 1.7), '-c:a', 'libopus']).bytes);
  assert.equal(opus.streamFrames, 1.7 * 48000);
  const vorbis = await inspect(ffmpegFile('gap.ogg', [...sine(44100, 1.7), '-c:a', 'libvorbis']).bytes);
  assert.equal(vorbis.streamFrames, Math.round(1.7 * 44100));
});
