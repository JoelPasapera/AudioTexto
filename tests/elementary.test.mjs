// Archivos de audio sin contenedor (MP3, AAC en ADTS, FLAC) y Ogg (Opus, Vorbis), por partes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { detectContainer, SNIFF_BYTES } from '../js/media/container-sniffer.js';
import { adtsHeaderWriter, audioSpecificConfigFor, parseAdtsHeader } from '../js/media/elementary/adts-header.js';
import { findFrameRun } from '../js/media/elementary/frame-sync.js';
import { opusPacketSamples } from '../js/media/codecs/opus-packet.js';
import { openDemuxer } from '../js/media/open-demuxer.js';
import { Mp3CopyTally } from '../js/pipeline/mp3-copy.js';
import { ffmpegFile, ffmpegSamples, ffprobePacketSizes, hasFfmpeg, memorySource, scratchFile } from './helpers.mjs';
import { spawnSync } from 'node:child_process';

const noFfmpeg = !hasFfmpeg() && 'ffmpeg no está instalado';
const MUSIC = ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=6', '-f', 'lavfi', '-i', 'anoisesrc=d=6:c=pink:a=0.1:r=44100', '-filter_complex', 'amix=inputs=2', '-ac', '2'];

/**
 * Frames que da FFmpeg al decodificar (con su recorte de retardo y relleno).
 * @param {string} path
 * @returns {number}
 */
function ffmpegDecodedFrames(path) {
  return ffmpegSamples(path).length / 2;
}

/**
 * Abre un archivo en memoria y recorre todos sus paquetes.
 * @param {Uint8Array} bytes
 */
async function packetsOf(bytes) {
  const source = memorySource(bytes);
  const kind = detectContainer(await source.read(0, SNIFF_BYTES));
  const demuxer = await openDemuxer(kind, source);
  const track = demuxer.audioTrack;
  assert.ok(track !== null);
  /** @type {Uint8Array[]} */
  const packets = [];
  /** @type {number[]} */
  const timestamps = [];
  for await (const batch of demuxer.samples()) {
    for (let i = 0; i < batch.sizes.length; i++) {
      packets.push(batch.data.slice(batch.offsets[i], batch.offsets[i] + batch.sizes[i]));
      timestamps.push(batch.timestamps[i]);
    }
  }
  return { kind, track, packets, timestamps };
}

test('cabecera ADTS y su AudioSpecificConfig equivalente', () => {
  // AAC-LC, 44,1 kHz (índice 4), estéreo, sin CRC, frame de 371 bytes.
  const header = Uint8Array.of(0xff, 0xf1, 0x50, 0x80, 0x2e, 0x7f, 0xfc);
  assert.deepEqual(parseAdtsHeader(header, 0), {
    objectType: 2, sampleRateIndex: 4, sampleRate: 44100, channelConfiguration: 2, headerBytes: 7, frameBytes: 371, rawBlocks: 1,
  });
  assert.deepEqual(Array.from(audioSpecificConfigFor(/** @type {any} */ (parseAdtsHeader(header, 0)))), [0x12, 0x10]);
  assert.equal(parseAdtsHeader(Uint8Array.of(0xff, 0xfb, 0x90, 0, 0, 0, 0), 0), null, 'un frame MP3 no es ADTS');
});

test('cabecera ADTS escrita a partir de una AudioSpecificConfig (AAC-LC) y leída de vuelta', () => {
  const header = adtsHeaderWriter(Uint8Array.of(0x12, 0x10)); // AAC-LC, 44,1 kHz, estéreo
  assert.ok(header !== null);
  const frame = new Uint8Array(7 + 371);
  frame.set(header(371), 0);
  const parsed = parseAdtsHeader(frame, 0);
  assert.deepEqual(parsed && { ...parsed }, { objectType: 2, sampleRateIndex: 4, sampleRate: 44100, channelConfiguration: 2, headerBytes: 7, frameBytes: 378, rawBlocks: 1 });
  assert.deepEqual(audioSpecificConfigFor(/** @type {any} */ (parsed)), Uint8Array.of(0x12, 0x10), 'ida y vuelta');
  assert.equal(adtsHeaderWriter(Uint8Array.of(0x2b, 0x92, 0x08, 0x00)), null, 'HE-AAC: no se envuelve');
  assert.equal(adtsHeaderWriter(Uint8Array.of(0x12, 0x00)), null, 'canales en un PCE');
  assert.equal(adtsHeaderWriter(Uint8Array.of(0x17, 0x80, 0, 0, 0)), null, 'frecuencia explícita');
});

test('la sincronía exige dos frames seguidos coherentes', () => {
  // Basura con un 0xFF suelto que parece cabecera MP3, y después dos frames de verdad.
  const frame = new Uint8Array(417);
  frame.set([0xff, 0xfb, 0x90, 0x64]);
  const bytes = new Uint8Array(300 + 417 * 2);
  bytes.set([0xff, 0xfb, 0x90, 0x64], 10);
  bytes.set(frame, 300);
  bytes.set(frame, 717);
  assert.deepEqual(findFrameRun(bytes, 0, true), { kind: 'mp3', offset: 300 });
  assert.equal(findFrameRun(bytes.subarray(0, 600), 0, false), null, 'uno solo, sin el final del archivo, no basta');
});

test('duración de cada paquete Opus por su byte TOC', () => {
  assert.equal(opusPacketSamples(Uint8Array.of(0xfc)), 960, 'CELT 20 ms, un frame');
  assert.equal(opusPacketSamples(Uint8Array.of(0xfd)), 1920, 'CELT 20 ms, dos frames');
  assert.equal(opusPacketSamples(Uint8Array.of(0x1b, 0x03)), 3 * 2880, 'SILK 60 ms, tres frames (código 3)');
  assert.equal(opusPacketSamples(Uint8Array.of(0x60)), 480, 'híbrido 10 ms');
  assert.equal(opusPacketSamples(Uint8Array.of(0x80)), 120, 'CELT 2,5 ms');
});

test('MP3 sin contenedor: ID3, cabecera Info/Xing, bitrate variable y paquetes como ffprobe', { skip: noFfmpeg }, async () => {
  const cbr = ffmpegFile('cbr.mp3', [...MUSIC, '-c:a', 'libmp3lame', '-b:a', '128k']);
  const read = await packetsOf(cbr.bytes);
  assert.equal(read.kind, 'id3');
  assert.equal(read.track.container, 'mp3');
  assert.equal(read.track.codec, 'mp3');
  assert.equal(read.track.variableBitrate, false, 'Info = bitrate constante');
  assert.deepEqual(read.packets.map((p) => p.length), ffprobePacketSizes(cbr.path), 'sin la cabecera Info ni las etiquetas');
  assert.ok(Math.abs((read.track.durationSeconds ?? 0) - 6) < 0.1);
  assert.ok(read.timestamps.every((t, i) => i === 0 || t > read.timestamps[i - 1]), 'marcas de tiempo crecientes');

  // La cabecera Info se guarda tal cual para la copia, y su extensión de LAME da el recorte
  // exacto al recodificar: 576 de retardo del codificador + 529 del decodificador.
  const info = read.track.leadingFrame;
  assert.ok(info !== undefined);
  assert.equal(String.fromCharCode(...info.subarray(36, 40)), 'Info');
  assert.deepEqual(read.track.trim, { skipFrames: 576 + 529, totalFrames: 6 * 44100 });
  assert.equal(read.track.durationSeconds, 6, 'duración exacta, sin retardo ni relleno');
  assert.equal(ffmpegDecodedFrames(cbr.path), 6 * 44100, 'FFmpeg recorta lo mismo');

  const vbr = ffmpegFile('vbr.mp3', [...MUSIC, '-c:a', 'libmp3lame', '-q:a', '2']);
  const variable = await packetsOf(vbr.bytes);
  assert.equal(variable.track.variableBitrate, true, 'Xing = bitrate variable');
  assert.deepEqual(variable.packets.map((p) => p.length), ffprobePacketSizes(vbr.path));
  const streamBytes = variable.packets.reduce((sum, p) => sum + p.length, 0) + (variable.track.leadingFrame?.length ?? 0);
  const average = (streamBytes * 8) / variable.packets.length / (1152 / 44100) / 1000;
  assert.ok(Math.abs((variable.track.averageBitrateKbps ?? 0) - average) < 0.5, 'media de la cabecera Xing');

  // Otro codificador en la extensión: esos bytes no son el retardo, no se recorta nada.
  // (Info en el byte 36 del frame; banderas, frames, bytes, tabla y calidad: 120 bytes más.)
  const frameStart = cbr.bytes.length - read.packets.reduce((sum, p) => sum + p.length, 0) - info.length;
  const encoderAt = frameStart + 36 + 120;
  assert.ok(['LAME', 'Lavc', 'Lavf'].includes(String.fromCharCode(...cbr.bytes.subarray(encoderAt, encoderAt + 4))));
  const foreign = Uint8Array.from(cbr.bytes);
  foreign.set([0x58, 0x58, 0x58, 0x58], encoderAt);
  const other = await packetsOf(foreign);
  assert.equal(other.track.trim, undefined);
  assert.ok(other.track.leadingFrame !== undefined, 'la cabecera se sigue copiando');

  // Basura en medio y una etiqueta ID3v1 al final: se resincroniza y la etiqueta no entra.
  const plain = ffmpegFile('plano.mp3', [...MUSIC, '-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '0', '-id3v2_version', '0']);
  const sizes = ffprobePacketSizes(plain.path);
  const cut = sizes.slice(0, 100).reduce((a, b) => a + b, 0);
  const junk = Uint8Array.from({ length: 333 }, (_, i) => (i * 7) & 0xff);
  const tag = new Uint8Array(128);
  tag.set([0x54, 0x41, 0x47]);
  const damaged = new Uint8Array(plain.bytes.length + junk.length + tag.length);
  damaged.set(plain.bytes.subarray(0, cut), 0);
  damaged.set(junk, cut);
  damaged.set(plain.bytes.subarray(cut), cut + junk.length);
  damaged.set(tag, plain.bytes.length + junk.length);
  const resynced = await packetsOf(damaged);
  assert.equal(resynced.packets.length, sizes.length, 'ningún frame perdido ni inventado');
  assert.deepEqual(resynced.packets[100], plain.bytes.subarray(cut, cut + sizes[100]));
});

/**
 * Copia un MP3 como lo hace el worker: cuenta sus lotes y, si resulta variable, antepone la
 * cabecera Xing escrita para él.
 * @param {Uint8Array} bytes
 * @param {number} sampleRate
 * @param {number} samplesPerFrame
 */
async function copyWithTally(bytes, sampleRate, samplesPerFrame) {
  const source = memorySource(bytes);
  const demuxer = await openDemuxer(detectContainer(await source.read(0, SNIFF_BYTES)), source);
  const tally = new Mp3CopyTally();
  /** @type {Uint8Array[]} */
  const frames = [];
  for await (const batch of demuxer.samples()) {
    tally.add(batch);
    for (let i = 0; i < batch.sizes.length; i++) frames.push(batch.data.slice(batch.offsets[i], batch.offsets[i] + batch.sizes[i]));
  }
  const written = tally.leadingFrame(sampleRate, samplesPerFrame);
  const audioBytes = frames.reduce((sum, f) => sum + f.length, 0);
  const output = new Uint8Array((written?.bytes.length ?? 0) + audioBytes);
  let at = 0;
  if (written !== null) {
    output.set(written.bytes, 0);
    at = written.bytes.length;
  }
  for (const frame of frames) {
    output.set(frame, at);
    at += frame.length;
  }
  return { written, frames, audioBytes, output };
}

/**
 * Tabla para saltar según su definición (la de LAME y FFmpeg), calculada aparte: tras N frames
 * se guarda la posición tras cada `want` frames, con `want` la menor potencia de 2 que deja
 * menos de 400 posiciones, y la entrada i toma la del i % de ellas.
 * @param {Uint8Array[]} frames
 * @param {number} headerBytes
 * @returns {number[]}
 */
function expectedToc(frames, headerBytes) {
  const cumulative = [];
  let sum = 0;
  for (const frame of frames) cumulative.push((sum += frame.length));
  let want = 1;
  while (Math.floor(frames.length / want) >= 400) want *= 2;
  const count = Math.floor(frames.length / want);
  const total = headerBytes + sum;
  const toc = [0];
  for (let i = 1; i < 100; i++) {
    const position = headerBytes + cumulative[(Math.floor((i * count) / 100) + 1) * want - 1];
    toc.push(Math.min(255, Math.floor((256 * position) / total)));
  }
  return toc;
}

/**
 * @param {string} path
 * @returns {{ duration: number, errors: string }}
 */
function ffprobeDuration(path) {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path]);
  const decode = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-']);
  return { duration: Number(probe.stdout.toString().trim()), errors: decode.stderr.toString() };
}

test('MP3 variable copiado sin cabecera: se le escribe una Xing que leen este lector y FFmpeg', { skip: noFfmpeg }, async () => {
  // 25 s de VBR sin cabecera (957 frames: la cuenta se reduce dos veces a la mitad).
  const long = ['-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=25', '-f', 'lavfi', '-i', 'anoisesrc=d=25:c=pink:a=0.1:r=44100', '-filter_complex', 'amix=inputs=2', '-ac', '2'];
  const source = ffmpegFile('vbr-sin-xing.mp3', [...long, '-c:a', 'libmp3lame', '-q:a', '2', '-write_xing', '0', '-id3v2_version', '0']);
  const { written, frames, audioBytes, output } = await copyWithTally(source.bytes, 44100, 1152);
  assert.ok(written !== null, 'variable: hace falta cabecera');
  assert.equal(frames.length, ffprobePacketSizes(source.path).length);
  const header = written.bytes;
  assert.equal(String.fromCharCode(...header.subarray(36, 40)), 'Xing', 'MPEG-1 estéreo: tras 4 + 32 bytes');
  const view = new DataView(header.buffer);
  assert.equal(view.getUint32(40), 15, 'frames, bytes, tabla y calidad');
  assert.equal(view.getUint32(44), frames.length);
  assert.equal(view.getUint32(48), header.length + audioBytes);
  assert.deepEqual(Array.from(header.subarray(52, 152)), expectedToc(frames, header.length));
  assert.ok(Math.abs(written.averageBitrateKbps - (audioBytes * 8) / (frames.length * 1152 / 44100) / 1000) < 1e-9);

  // Este lector la reconoce: la duración exacta, la media y los mismos frames de audio.
  const reread = await packetsOf(output);
  assert.equal(reread.track.variableBitrate, true);
  assert.deepEqual(reread.track.leadingFrame, header);
  assert.ok(Math.abs((reread.track.durationSeconds ?? 0) - (frames.length * 1152) / 44100) < 1e-9);
  assert.equal(reread.track.trim, undefined, 'sin extensión de LAME: no se inventa un recorte');
  assert.deepEqual(reread.packets, frames);

  // FFmpeg también: duración por la cabecera y sin errores al decodificar.
  const copied = ffprobeDuration(scratchFile('vbr-con-xing.mp3', output));
  assert.ok(Math.abs(copied.duration - (frames.length * 1152) / 44100) < 1e-3, `${copied.duration}`);
  assert.equal(copied.errors, '');

  // La tabla coincide con la que escribe FFmpeg al copiar el mismo flujo (salvo ±1 por el
  // distinto tamaño de cada cabecera).
  const reference = ffmpegFile('vbr-ffmpeg.mp3', ['-i', source.path, '-c:a', 'copy', '-write_xing', '1', '-id3v2_version', '0']);
  const ffmpegHeader = reference.bytes.subarray(0, reference.bytes.length - audioBytes);
  assert.equal(String.fromCharCode(...ffmpegHeader.subarray(36, 40)), 'Xing');
  assert.equal(new DataView(ffmpegHeader.buffer, ffmpegHeader.byteOffset).getUint32(44), frames.length);
  const ours = header.subarray(52, 152);
  const theirs = ffmpegHeader.subarray(52, 152);
  for (let i = 0; i < 100; i++) assert.ok(Math.abs(ours[i] - theirs[i]) <= 1, `entrada ${i}: ${ours[i]} frente a ${theirs[i]}`);

  // MPEG-2 mono (22,05 kHz): la etiqueta va tras 4 + 9 bytes.
  const lsf = ffmpegFile('vbr-lsf.mp3', ['-f', 'lavfi', '-i', 'anoisesrc=d=8:c=pink:a=0.2:r=22050', '-ac', '1', '-c:a', 'libmp3lame', '-q:a', '4', '-write_xing', '0', '-id3v2_version', '0']);
  const small = await copyWithTally(lsf.bytes, 22050, 576);
  assert.ok(small.written !== null);
  assert.equal(String.fromCharCode(...small.written.bytes.subarray(13, 17)), 'Xing');
  const smallRead = await packetsOf(small.output);
  assert.ok(Math.abs((smallRead.track.durationSeconds ?? 0) - (small.frames.length * 576) / 22050) < 1e-9);
  const smallProbe = ffprobeDuration(scratchFile('vbr-lsf-xing.mp3', small.output));
  assert.ok(Math.abs(smallProbe.duration - (small.frames.length * 576) / 22050) < 1e-3);
  assert.equal(smallProbe.errors, '');

  // Uno constante no la necesita: la duración ya sale bien del tamaño.
  const cbr = ffmpegFile('cbr-sin-xing.mp3', [...MUSIC, '-c:a', 'libmp3lame', '-b:a', '128k', '-write_xing', '0', '-id3v2_version', '0']);
  assert.equal((await copyWithTally(cbr.bytes, 44100, 1152)).written, null);
});

test('AAC en ADTS: paquetes sin cabecera, description de 2 bytes', { skip: noFfmpeg }, async () => {
  const file = ffmpegFile('lc.aac', [...MUSIC, '-c:a', 'aac', '-b:a', '128k', '-f', 'adts']);
  const read = await packetsOf(file.bytes);
  assert.equal(read.kind, 'adts');
  assert.equal(read.track.codec, 'mp4a.40.2');
  assert.deepEqual(Array.from(read.track.description ?? []), [0x12, 0x10]);
  assert.deepEqual(read.packets.map((p) => p.length + 7), ffprobePacketSizes(file.path), 'ffprobe cuenta la cabecera de 7 bytes');
  assert.ok(Math.abs((read.track.durationSeconds ?? 0) - 6) < 0.5, 'duración estimada');
});

test('FLAC: STREAMINFO como description, frames por su numeración y resincronización', { skip: noFfmpeg }, async () => {
  const file = ffmpegFile('audio.flac', [...MUSIC, '-c:a', 'flac']);
  const read = await packetsOf(file.bytes);
  assert.equal(read.kind, 'flac');
  assert.equal(read.track.codec, 'flac');
  assert.equal(read.track.description?.length, 42);
  assert.deepEqual(Array.from(read.track.description?.subarray(0, 8) ?? []), [0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
  assert.equal(read.track.durationSeconds, 6);
  const sizes = ffprobePacketSizes(file.path);
  assert.deepEqual(read.packets.map((p) => p.length), sizes);

  // Con ID3v2 delante también se encuentra.
  const tagged = new Uint8Array(20 + file.bytes.length);
  tagged.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 10], 0);
  tagged.set(file.bytes, 20);
  assert.equal((await packetsOf(tagged)).packets.length, sizes.length);

  // Un frame dañado en su cabecera: los demás siguen llegando.
  const damaged = file.bytes.slice();
  const third = file.bytes.length - sizes.slice(2).reduce((a, b) => a + b, 0);
  damaged[third + 4] ^= 0xff;
  const resynced = await packetsOf(damaged);
  assert.equal(resynced.packets.length, sizes.length - 1, 'el frame dañado se une al anterior');
  assert.deepEqual(resynced.packets.at(-1), read.packets.at(-1));
});

test('Ogg: Opus y Vorbis con sus cabeceras como description y paquetes como ffprobe', { skip: noFfmpeg }, async () => {
  const opus = ffmpegFile('voz.opus', [...MUSIC, '-c:a', 'libopus', '-b:a', '48k']);
  const read = await packetsOf(opus.bytes);
  assert.equal(read.kind, 'ogg');
  assert.equal(read.track.codec, 'opus');
  assert.equal(read.track.sampleRate, 48000);
  assert.equal(new TextDecoder().decode(read.track.description?.subarray(0, 8)), 'OpusHead');
  assert.deepEqual(read.packets.map((p) => p.length), ffprobePacketSizes(opus.path));
  assert.ok(Math.abs((read.track.durationSeconds ?? 0) - 6) < 0.05);
  assert.equal(read.timestamps[1] - read.timestamps[0], 20000, 'paquetes de 20 ms');

  const vorbis = ffmpegFile('musica.ogg', [...MUSIC, '-c:a', 'libvorbis', '-q:a', '3']);
  const vread = await packetsOf(vorbis.bytes);
  assert.equal(vread.track.codec, 'vorbis');
  const description = vread.track.description ?? new Uint8Array(0);
  assert.equal(description[0], 2, 'tres cabeceras con empaquetado Xiph');
  assert.deepEqual(vread.packets.map((p) => p.length), ffprobePacketSizes(vorbis.path));
  assert.ok(vread.timestamps.every((t, i) => i === 0 || t >= vread.timestamps[i - 1]));

  // Una página con el CRC roto se descarta; las demás siguen.
  const damaged = opus.bytes.slice();
  let pages = 0;
  for (let at = 0; at + 4 < damaged.length; at++) {
    if (damaged[at] === 0x4f && damaged[at + 1] === 0x67 && damaged[at + 2] === 0x67 && damaged[at + 3] === 0x53 && ++pages === 6) {
      damaged[at + 40] ^= 0x55;
      break;
    }
  }
  const resynced = await packetsOf(damaged);
  assert.ok(resynced.packets.length < read.packets.length && resynced.packets.length > read.packets.length * 0.8);
  assert.deepEqual(resynced.packets.at(-1), read.packets.at(-1));
});
