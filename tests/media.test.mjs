import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAsBlob, readFileSync } from 'node:fs';
import { BlobReader } from '../js/media/blob-reader.js';
import { parseAudioSpecificConfig } from '../js/media/codecs/aac-config.js';
import { opusHeadFromDops } from '../js/media/codecs/opus-head.js';
import { SNIFF_BYTES, amrStreamInfo, detectContainer } from '../js/media/container-sniffer.js';
import { positionsFromCoreAudioLayout, positionsFromMask } from '../js/media/channel-layout.js';
import { openDemuxer } from '../js/media/open-demuxer.js';
import { fallbackHint } from '../js/pipeline/fallback-hint.js';
import { webAudioRate } from '../js/pipeline/web-audio-decoder.js';
import { Mp4Demuxer } from '../js/media/mp4/mp4-demuxer.js';
import { WebmDemuxer } from '../js/media/webm/webm-demuxer.js';
import { Mp3Encoder } from '../js/codec/mp3/mp3-encoder.js';
import { parseMp3FrameHeader } from '../js/media/codecs/mp3-header.js';
import { planReads } from '../js/media/mp4/read-plan.js';
import { ReadAheadReader } from '../js/media/read-ahead-reader.js';
import { SequentialReader } from '../js/media/sequential-reader.js';
import { ffmpegFile, hasFfmpeg, memorySource } from './helpers.mjs';

const fixtures = new URL('./fixtures/', import.meta.url);
const expected = JSON.parse(readFileSync(new URL('paquetes-esperados.json', fixtures), 'utf8'));

/** @param {string} name */
async function demux(name) {
  const reader = new BlobReader(await openAsBlob(new URL(name, fixtures)));
  const kind = detectContainer(await reader.read(0, SNIFF_BYTES));
  const demuxer = kind === 'mp4' ? await Mp4Demuxer.open(reader) : await WebmDemuxer.open(reader);
  const sizes = [];
  for await (const batch of demuxer.samples()) sizes.push(...batch.sizes);
  return { kind, track: demuxer.audioTrack, sizes };
}

test('MP4/M4A: pista AAC y paquetes idénticos a ffprobe', async () => {
  const { kind, track, sizes } = await demux('seno-estereo.m4a');
  assert.equal(kind, 'mp4');
  assert.equal(track?.codec, 'mp4a.40.2');
  assert.equal(track?.channels, 2);
  assert.equal(track?.sampleRate, 44100);
  assert.deepEqual(sizes, expected['seno-estereo.m4a']);
});

test('WebM: pista Opus y paquetes idénticos a ffprobe', async () => {
  const { kind, track, sizes } = await demux('seno.webm');
  assert.equal(kind, 'webm');
  assert.equal(track?.codec, 'opus');
  assert.equal(track?.description?.length, 19);
  assert.deepEqual(sizes, expected['seno.webm']);
});

test('AudioSpecificConfig de AAC-LC estéreo a 44.1 kHz', () => {
  const aac = parseAudioSpecificConfig(Uint8Array.of(0x12, 0x10));
  assert.deepEqual(aac && [aac.objectType, aac.sampleRate, aac.channels, aac.codec], [2, 44100, 2, 'mp4a.40.2']);
});

test('dOps se convierte en OpusHead little-endian', () => {
  const head = opusHeadFromDops(Uint8Array.of(0, 2, 0x01, 0x38, 0, 0, 0xbb, 0x80, 0, 0, 0));
  assert.equal(new TextDecoder().decode(head?.subarray(0, 8)), 'OpusHead');
  const view = new DataView(/** @type {Uint8Array} */ (head).buffer);
  assert.deepEqual([head?.[9], view.getUint16(10, true), view.getUint32(12, true)], [2, 312, 48000]);
});

test('reconoce los contenedores por su firma', () => {
  assert.equal(detectContainer(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0)), 'webm');
  assert.equal(detectContainer(new TextEncoder().encode('\0\0\0\x18ftypisom')), 'mp4');
  assert.equal(detectContainer(new TextEncoder().encode('ID3\x04\0\0\0\0\0\0\0\0')), 'id3');
  assert.equal(detectContainer(new TextEncoder().encode('RIFF\0\0\0\0WAVE')), 'wav');
  assert.equal(detectContainer(Uint8Array.from('RF64\xff\xff\xff\xffWAVE', (c) => c.charCodeAt(0))), 'wav');
  assert.equal(detectContainer(new TextEncoder().encode('FORM\0\0\0\0AIFC')), 'aiff');
  assert.equal(detectContainer(new TextEncoder().encode('OggS\0\x02\0\0\0\0\0\0')), 'ogg');
  assert.equal(detectContainer(new TextEncoder().encode('fLaC\0\0\0\x22\0\0\0\0')), 'flac');
  assert.equal(detectContainer(Uint8Array.of(0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0)), 'mp3');
  assert.equal(detectContainer(Uint8Array.of(0xff, 0xf1, 0x50, 0x80, 0x2e, 0x7f, 0xfc, 0)), 'adts');
  assert.equal(detectContainer(new TextEncoder().encode('RIFF\0\0\0\0AVI ')), 'unknown', 'RIFF que no es WAVE');
  // Windows Media y AMR se reconocen para no cargarlos a ciegas.
  const asf = Uint8Array.of(0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c);
  assert.equal(detectContainer(asf), 'asf');
  assert.equal(detectContainer(asf.subarray(0, 15)), 'unknown', 'GUID incompleto');
  assert.equal(detectContainer(new TextEncoder().encode('#!AMR\n\x3c\0')), 'amr');
  assert.deepEqual(amrStreamInfo(new TextEncoder().encode('#!AMR-WB\n\x04')), { codecName: 'AMR-WB', sampleRate: 16000 });
  assert.deepEqual(amrStreamInfo(new TextEncoder().encode('#!AMR_MC1.0\n')), { codecName: 'AMR-NB', sampleRate: 8000 });
  assert.equal(amrStreamInfo(new TextEncoder().encode('#!AMRX')), null);
  assert.ok(SNIFF_BYTES >= 16, 'el sniffer lee lo suficiente para el GUID de ASF');
});

test('el respaldo con Web Audio: cuándo probar antes y a qué frecuencia decodificar', () => {
  /** @param {Partial<import('../js/media/audio-track.js').AudioTrackInfo>} fields */
  const track = (fields) => /** @type {import('../js/media/audio-track.js').AudioTrackInfo} */ ({ container: 'wav', codecName: 'x', codec: null, description: undefined, sampleRate: 8000, channels: 1, durationSeconds: 1, ...fields });
  assert.equal(fallbackHint('asf', null), 'none', 'Windows Media: ningún navegador');
  assert.equal(fallbackHint('webm', track({ container: 'webm', codecName: 'WMA' })), 'none');
  assert.equal(fallbackHint('unknown', null), 'probe');
  assert.equal(fallbackHint('amr', null), 'probe');
  assert.equal(fallbackHint('wav', track({ codecName: 'WAV GSM 6.10' })), 'probe');
  assert.equal(fallbackHint('mp4', track({ container: 'mp4', codecName: 'ALAC' })), 'whole', 'el índice de un MP4 puede ir al final');
  assert.equal(fallbackHint('ogg', track({ container: 'ogg', codecName: 'Opus', codec: 'opus' })), 'whole', 'códec corriente sin WebCodecs');

  assert.equal(webAudioRate('original', 8000), 8000, 'voz a 8 kHz: se decodifica a 8 kHz');
  assert.equal(webAudioRate(44100, 8000), 8000, 'subir de frecuencia se hace después, por segmentos');
  assert.equal(webAudioRate(44100, 96000), 44100, 'bajar la hace ya el navegador');
  assert.equal(webAudioRate('original', null), 44100);
  assert.equal(webAudioRate(48000, null), 48000);
});

test('la cabecera de frame MP3 se lee bien en MPEG-1 y MPEG-2', () => {
  /** @param {number} rate @param {1 | 2} channels @param {number} kbps */
  const firstFrame = (rate, channels, kbps) => {
    const pcm = Array.from({ length: channels }, () => Float32Array.from({ length: 1152 * 8 }, (_, i) => 0.3 * Math.sin(i / 7)));
    const encoder = new Mp3Encoder({ sampleRate: rate, channels, bitrateKbps: kbps });
    encoder.begin(0);
    encoder.encode(pcm, 0, 8);
    return encoder.end();
  };
  const stereo = parseMp3FrameHeader(firstFrame(44100, 2, 128));
  assert.deepEqual({ ...stereo, frameBytes: 0 }, {
    version: 1, sampleRate: 44100, bitrateKbps: 128, channels: 2, channelMode: 'joint', samplesPerFrame: 1152, frameBytes: 0,
  });
  // 144 × 128 000 / 44 100 = 417,9: 417 bytes, o 418 con el byte de relleno.
  assert.ok(stereo?.frameBytes === 417 || stereo?.frameBytes === 418);
  const mono = parseMp3FrameHeader(firstFrame(32000, 1, 64));
  assert.equal(mono?.channelMode, 'mono');
  assert.equal(mono?.sampleRate, 32000);
  // MPEG-2 Layer III, 64 kbps, 22.05 kHz, mono, construido a mano.
  assert.deepEqual(parseMp3FrameHeader(Uint8Array.of(0xff, 0xf3, 0x80, 0xc0)), {
    version: 2, sampleRate: 22050, bitrateKbps: 64, channels: 1, channelMode: 'mono', samplesPerFrame: 576, frameBytes: 208,
  });
  assert.equal(parseMp3FrameHeader(Uint8Array.of(0xff, 0xfb, 0x92, 0x00))?.frameBytes, 418, 'con relleno');
  assert.equal(parseMp3FrameHeader(Uint8Array.of(0xff, 0xfb, 0xf0, 0x00)), null, 'índice de bitrate inválido');
  assert.equal(parseMp3FrameHeader(Uint8Array.of(0xff, 0xfd, 0x90, 0x00)), null, 'Layer II');
  assert.equal(parseMp3FrameHeader(Uint8Array.of(0x49, 0x44, 0x33, 0x04)), null, 'etiqueta ID3, no un frame');
});

test('el plan de lecturas une trozos separados por huecos pequeños y respeta los límites', () => {
  const limits = { maxGap: 100, maxSpan: 1000 };
  // Tres trozos de audio con 50 bytes de video entre ellos: una sola lectura.
  assert.deepEqual(planReads([0, 60, 120], [10, 10, 10], 3, limits), [0, 3]);
  // Un hueco mayor que maxGap abre otra lectura.
  assert.deepEqual(planReads([0, 60, 500], [10, 10, 10], 3, limits), [0, 2, 3]);
  // La lectura no pasa de maxSpan: las dos primeras caben (700 bytes), la tercera abre otra.
  assert.deepEqual(planReads([0, 400, 800], [300, 300, 300], 3, limits), [0, 2, 3]);
  // Una muestra que retrocede en el archivo nunca se une a la anterior.
  assert.deepEqual(planReads([500, 0], [10, 10], 2, limits), [0, 1, 2]);
  assert.deepEqual(planReads([], [], 0, limits), [0]);
  // Con firstSpan, la primera lectura es pequeña y las siguientes crecen (×4) hasta maxSpan.
  const offsets = Array.from({ length: 40 }, (_, i) => i * 50);
  const sizes = offsets.map(() => 50);
  const ramp = planReads(offsets, sizes, 40, { maxGap: 100, maxSpan: 1000, firstSpan: 100 });
  const spans = ramp.slice(1).map((end, k) => (end - ramp[k]) * 50);
  assert.deepEqual(spans, [100, 400, 1000, 500], 'lecturas de 100, 400 y después 1000 bytes');
});

test('el lector secuencial anticipa la ventana siguiente, también si una lectura cruza la frontera', async () => {
  const bytes = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 31 + (i >> 9)) & 255);
  /** @type {number[]} */
  const reads = [];
  const source = {
    size: bytes.length,
    /** @param {number} offset @param {number} length */
    read: async (offset, length) => {
      reads.push(offset);
      await new Promise((resolve) => setTimeout(resolve, 1));
      return bytes.slice(offset, Math.min(bytes.length, offset + length));
    },
  };
  const reader = new SequentialReader(source, 10_000);
  const rnd = (() => { let s = 7; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); })();
  while (!reader.atEnd) {
    const position = reader.position;
    const length = Math.min(1 + Math.floor(rnd() * 900), bytes.length - position);
    const got = await reader.take(length);
    assert.deepEqual(got, bytes.subarray(position, position + length), `lectura en ${position}`);
    reader.skip(Math.min(Math.floor(rnd() * 300), bytes.length - reader.position));
  }
  // Las ventanas se piden una tras otra, sin volver a pedir ningún tramo.
  for (let k = 1; k < reads.length; k++) assert.ok(reads[k] > reads[k - 1], `lecturas en orden: ${reads.join(', ')}`);
  assert.ok(reads.length <= Math.ceil(bytes.length / 10_000) + 1, `${reads.length} lecturas de ventana`);
});

test('el lector con lectura previa devuelve los mismos bytes con muchas menos llamadas', async () => {
  const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 7919) & 255);
  let calls = 0;
  const source = {
    size: bytes.length,
    /** @param {number} offset @param {number} length */
    read: async (offset, length) => {
      calls++;
      const start = Math.max(0, Math.min(offset, bytes.length));
      return bytes.slice(start, Math.min(bytes.length, offset + length));
    },
  };
  const reader = new ReadAheadReader(source, 16_384);
  const rnd = (() => { let s = 99; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); })();
  let offset = 0;
  let reads = 0;
  while (offset < bytes.length) {
    const length = 1 + Math.floor(rnd() * 600);
    const got = await reader.read(offset, length);
    assert.deepEqual(got, bytes.subarray(offset, Math.min(bytes.length, offset + length)));
    offset += length + Math.floor(rnd() * 200);
    reads++;
  }
  const big = await reader.read(1000, 50_000);
  assert.deepEqual(big, bytes.subarray(1000, 51_000), 'las lecturas grandes pasan directas');
  assert.deepEqual(await reader.read(bytes.length - 3, 100), bytes.subarray(bytes.length - 3), 'recorta al final');
  assert.ok(calls < reads / 20, `${calls} llamadas para ${reads} lecturas`);
});

test('posiciones de los canales: máscara de WAVE y disposiciones de Core Audio', () => {
  assert.deepEqual(positionsFromMask(0x3f, 6), [0x1, 0x2, 0x4, 0x8, 0x10, 0x20]);
  assert.deepEqual(positionsFromMask(0x3, 3), [0x1, 0x2, 0], 'un canal de más sin bit');
  assert.equal(positionsFromMask(0, 2), undefined);
  /** @param {number} tag @param {number} bitmap @param {number[]} labels */
  const layout = (tag, bitmap, labels) => {
    const bytes = new Uint8Array(12 + labels.length * 20);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, tag);
    view.setUint32(4, bitmap);
    view.setUint32(8, labels.length);
    labels.forEach((label, i) => view.setUint32(12 + i * 20, label));
    return bytes;
  };
  // Etiqueta predefinida: MPEG 5.1 D (C L R Ls Rs LFE), el orden de AAC.
  assert.deepEqual(positionsFromCoreAudioLayout(layout((124 << 16) | 6, 0, []), 6), [0x4, 0x1, 0x2, 0x200, 0x400, 0x8]);
  assert.equal(positionsFromCoreAudioLayout(layout((124 << 16) | 6, 0, []), 2), undefined, 'otro número de canales');
  // Mapa de bits (los mismos que WAVE) y descripciones canal a canal.
  assert.deepEqual(positionsFromCoreAudioLayout(layout(1 << 16, 0x107, []), 4), [0x1, 0x2, 0x4, 0x100]);
  assert.deepEqual(positionsFromCoreAudioLayout(layout(0, 0, [3, 1, 2, 4]), 4), [0x4, 0x1, 0x2, 0x8]);
  assert.equal(positionsFromCoreAudioLayout(layout(0, 0, [100, 101]), 2), undefined, 'etiquetas desconocidas');
  assert.equal(positionsFromCoreAudioLayout(layout((147 << 16) | 4, 0, []), 4), undefined, 'canales discretos sin altavoz');
});

test('AIFF, MOV y WAV de FFmpeg declaran sus canales y se leen igual', { skip: !hasFfmpeg() && 'ffmpeg no está instalado' }, async () => {
  for (const [layout, expected] of [['4.0', [0x1, 0x2, 0x4, 0x100]], ['quad', null]]) {
    const args = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=0.2', '-af', `aformat=channel_layouts=${layout}`];
    for (const [name, codec] of [[`l-${layout}.aiff`, 'pcm_s16be'], [`l-${layout}.mov`, 'pcm_s16le'], [`l-${layout}.wav`, 'pcm_s16le']]) {
      const { bytes } = ffmpegFile(name, [...args, '-c:a', codec]);
      const source = memorySource(bytes);
      const demuxer = await openDemuxer(detectContainer(await source.read(0, SNIFF_BYTES)), source);
      const positions = demuxer.audioTrack?.channelPositions;
      assert.ok(positions !== undefined, `${name}: declara sus canales`);
      if (expected !== null) assert.deepEqual(positions, expected, name);
      else assert.deepEqual(positions.slice(0, 2), [0x1, 0x2], name);
    }
  }
});
