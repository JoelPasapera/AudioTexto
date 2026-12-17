// Lectura de PCM sin comprimir: conversión, WAV, AIFF, MOV/MP4 y Matroska, por partes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { detectContainer, SNIFF_BYTES } from '../js/media/container-sniffer.js';
import { openDemuxer } from '../js/media/open-demuxer.js';
import { blockCodecFor } from '../js/media/block-codec.js';
import { createPcmConverter } from '../js/media/pcm/pcm-converter.js';
import { readPcmRegion } from '../js/media/pcm/pcm-region.js';
import { BlockDecoder } from '../js/pipeline/decoding/block-decoder.js';
import { MAX_WRITE_FRAMES } from '../js/pipeline/segmenter.js';
import { Pulse } from '../js/shared/pulse.js';
import { ffmpegFile, ffmpegSamples, hasFfmpeg, memorySource } from './helpers.mjs';

/** @typedef {import('../js/media/pcm/pcm-format.js').PcmFormat} PcmFormat */

/**
 * Bytes a partir de una lista de valores escritos con DataView.
 * @param {number} size
 * @param {(view: DataView) => void} write
 */
function bytesOf(size, write) {
  const bytes = new Uint8Array(size);
  write(new DataView(bytes.buffer));
  return bytes;
}

/**
 * Convierte `frames` frames y devuelve los planos.
 * @param {PcmFormat} format
 * @param {Uint8Array} bytes
 * @param {number} frames
 * @param {number} [offset]
 */
function convert(format, bytes, frames, offset = 0) {
  const planes = Array.from({ length: format.channels }, () => new Float32Array(frames));
  createPcmConverter(format)(bytes, offset, frames, planes);
  return planes.map((plane) => Array.from(plane));
}

/** @param {Partial<PcmFormat>} fields @returns {PcmFormat} */
const pcm = (fields) => ({ encoding: 'int', bytesPerSample: 2, littleEndian: true, channels: 2, sampleRate: 44100, blockAlign: 4, ...fields });

test('la conversión de PCM separa canales y escala cada codificación', () => {
  // 16 bits, en los dos órdenes de bytes.
  for (const littleEndian of [true, false]) {
    const bytes = bytesOf(8, (v) => {
      v.setInt16(0, 1, littleEndian);
      v.setInt16(2, -1, littleEndian);
      v.setInt16(4, 32767, littleEndian);
      v.setInt16(6, -32768, littleEndian);
    });
    assert.deepEqual(convert(pcm({ littleEndian }), bytes, 2), [[1 / 32768, 32767 / 32768], [-1 / 32768, -1]]);
  }
  // 24 bits empaquetados.
  for (const littleEndian of [true, false]) {
    const values = [0x7fffff, -0x800000, 1, -1];
    const bytes = new Uint8Array(12);
    values.forEach((value, i) => {
      const unsigned = value & 0xffffff;
      const parts = [unsigned & 0xff, (unsigned >> 8) & 0xff, unsigned >> 16];
      bytes.set(littleEndian ? parts : parts.reverse(), i * 3);
    });
    const planes = convert(pcm({ bytesPerSample: 3, blockAlign: 6, littleEndian }), bytes, 2);
    assert.deepEqual(planes, [[0x7fffff / 8388608, 1 / 8388608], [-1, -1 / 8388608]], `24 bits ${littleEndian ? 'LE' : 'BE'}`);
  }
  // 32 bits enteros y flotantes de 32 y 64.
  const int32 = bytesOf(8, (v) => {
    v.setInt32(0, -2147483648, true);
    v.setInt32(4, 1073741824, true);
  });
  assert.deepEqual(convert(pcm({ bytesPerSample: 4, blockAlign: 8 }), int32, 1), [[-1], [0.5]]);
  const float32 = bytesOf(8, (v) => {
    v.setFloat32(0, 0.25, false);
    v.setFloat32(4, -1.5, false);
  });
  assert.deepEqual(convert(pcm({ encoding: 'float', bytesPerSample: 4, blockAlign: 8, littleEndian: false }), float32, 1), [[0.25], [-1.5]]);
  const float64 = bytesOf(16, (v) => {
    v.setFloat64(0, 0.125, true);
    v.setFloat64(8, -0.5, true);
  });
  assert.deepEqual(convert(pcm({ encoding: 'float', bytesPerSample: 8, blockAlign: 16 }), float64, 1), [[0.125], [-0.5]]);
  // 8 bits: con signo (AIFF, MOV) y sin signo (WAV).
  assert.deepEqual(convert(pcm({ bytesPerSample: 1, blockAlign: 2 }), Uint8Array.of(0x80, 0x7f), 1), [[-1], [127 / 128]]);
  assert.deepEqual(convert(pcm({ encoding: 'uint', bytesPerSample: 1, blockAlign: 2 }), Uint8Array.of(0, 128), 1), [[-1], [0]]);
  // G.711: los extremos y el cero de cada ley (mismas tablas que FFmpeg).
  assert.deepEqual(convert(pcm({ encoding: 'ulaw', bytesPerSample: 1, blockAlign: 2 }), Uint8Array.of(0x00, 0x80), 1), [[-32124 / 32768], [32124 / 32768]]);
  assert.deepEqual(convert(pcm({ encoding: 'ulaw', bytesPerSample: 1, blockAlign: 2 }), Uint8Array.of(0xff, 0x7f), 1), [[0], [0]]);
  assert.deepEqual(convert(pcm({ encoding: 'alaw', bytesPerSample: 1, blockAlign: 2 }), Uint8Array.of(0xaa, 0x2a), 1), [[32256 / 32768], [-32256 / 32768]]);
  assert.deepEqual(convert(pcm({ encoding: 'alaw', bytesPerSample: 1, blockAlign: 2 }), Uint8Array.of(0xd5, 0x55), 1), [[8 / 32768], [-8 / 32768]]);
  // Relleno dentro del frame (blockAlign mayor que las muestras) y desplazamiento inicial.
  const padded = bytesOf(2 + 12, (v) => {
    v.setInt16(2, 100, true);
    v.setInt16(4, 200, true);
    v.setInt16(8, 300, true);
    v.setInt16(10, 400, true);
  });
  assert.deepEqual(convert(pcm({ blockAlign: 6 }), padded, 2, 2), [[100 / 32768, 300 / 32768], [200 / 32768, 400 / 32768]]);
});

/**
 * WAV sintético con las variantes que hay que tolerar.
 * @param {object} options
 * @param {number} [options.tag]  Etiqueta de formato (1 = PCM, 3 = flotante, 0xFFFE = extensible…).
 * @param {number} [options.subformat]  Etiqueta del GUID si es extensible.
 * @param {number} [options.channels]
 * @param {number} [options.rate]
 * @param {number} [options.bits]
 * @param {number} [options.blockAlign]
 * @param {Uint8Array} options.data
 * @param {'RIFF' | 'RIFX' | 'RF64'} [options.riff]
 * @param {number} [options.declaredDataBytes]  Tamaño que se escribe en `data` (por defecto, el real).
 * @param {boolean} [options.dataFirst]  `data` antes que `fmt `.
 * @param {Uint8Array} [options.extraChunk]  Un fragmento `LIST` de tamaño impar antes de `fmt `.
 */
function wav(options) {
  const { tag = 1, channels = 2, rate = 44100, bits = 16, data, riff = 'RIFF' } = options;
  const blockAlign = options.blockAlign ?? channels * Math.ceil(bits / 8);
  const littleEndian = riff !== 'RIFX';
  const extensible = tag === 0xfffe;
  /** @type {Uint8Array[]} */
  const chunks = [];
  /** @param {string} id @param {Uint8Array} body @param {number} [declared] */
  const chunk = (id, body, declared = body.length) => {
    const out = new Uint8Array(8 + body.length + (body.length & 1));
    for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
    new DataView(out.buffer).setUint32(4, declared, littleEndian);
    out.set(body, 8);
    return out;
  };
  const fmt = bytesOf(extensible ? 40 : 16, (v) => {
    v.setUint16(0, tag, littleEndian);
    v.setUint16(2, channels, littleEndian);
    v.setUint32(4, rate, littleEndian);
    v.setUint32(8, rate * blockAlign, littleEndian);
    v.setUint16(12, blockAlign, littleEndian);
    v.setUint16(14, bits, littleEndian);
    if (extensible) {
      v.setUint16(16, 22, littleEndian);
      v.setUint16(18, bits, littleEndian);
      v.setUint32(20, 3, littleEndian);
      v.setUint16(24, options.subformat ?? 1, littleEndian);
      [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71].forEach((byte, i) => v.setUint8(26 + i, byte));
    }
  });
  if (riff === 'RF64') {
    chunks.push(chunk('ds64', bytesOf(28, (v) => {
      v.setUint32(8, data.length, true);
    })));
  }
  if (options.extraChunk !== undefined) chunks.push(chunk('LIST', options.extraChunk));
  const fmtChunk = chunk('fmt ', fmt);
  const dataChunk = chunk('data', data, riff === 'RF64' ? 0xffffffff : options.declaredDataBytes ?? data.length);
  if (options.dataFirst) chunks.push(dataChunk, fmtChunk);
  else chunks.push(fmtChunk, dataChunk);
  const total = 12 + chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  out.set([...riff].map((c) => c.charCodeAt(0)), 0);
  new DataView(out.buffer).setUint32(4, riff === 'RF64' ? 0xffffffff : total - 8, littleEndian);
  out.set([...'WAVE'].map((c) => c.charCodeAt(0)), 8);
  let at = 12;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  // Un `data` de tamaño impar se rellena; si se declaró mayor, el archivo acaba antes.
  return out;
}

/**
 * Abre un archivo en memoria y devuelve su pista y todas sus muestras convertidas.
 * @param {Uint8Array} bytes
 */
async function readAll(bytes) {
  const source = memorySource(bytes);
  const kind = detectContainer(await source.read(0, SNIFF_BYTES));
  const demuxer = await openDemuxer(kind, source);
  const track = demuxer.audioTrack;
  assert.ok(track !== null);
  const codec = blockCodecFor(track);
  if (codec === null) return { track, planes: [], frames: 0 };
  const sink = new CollectingSink();
  const backpressure = { saturated: () => false, pulse: new Pulse() };
  await new BlockDecoder({ codec, sampleRate: track.sampleRate, channels: track.channels, sink, backpressure, onProgress: () => {} }).run(demuxer.samples());
  return { track, planes: sink.planes.map((plane) => plane.subarray(0, sink.frames)), frames: sink.frames };
}

/** Destino de PCM que lo guarda todo, con la misma interfaz que el camino de codificación. */
class CollectingSink {
  constructor() {
    this.started = false;
    this.begins = 0;
    /** @type {Float32Array[]} */
    this.planes = [];
    this.frames = 0;
    this.largestWrite = 0;
  }
  /** @param {number} _rate @param {number} channels */
  begin(_rate, channels) {
    this.started = true;
    this.begins++;
    this.planes = Array.from({ length: channels }, () => new Float32Array(1024));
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
    this.largestWrite = Math.max(this.largestWrite, frames);
    this.grow(frames);
    return this.planes.map((plane) => plane.subarray(this.frames, this.frames + frames));
  }
  /** @param {number} frames */
  commit(frames) {
    this.frames += frames;
  }
}

/** 16 bits estéreo con una rampa reconocible: muestra i del canal c = (i * 3 + c) & 0x7fff. */
function ramp16(frames) {
  return bytesOf(frames * 4, (v) => {
    for (let i = 0; i < frames; i++) {
      v.setInt16(i * 4, (i * 3) & 0x7fff, true);
      v.setInt16(i * 4 + 2, (i * 3 + 1) & 0x7fff, true);
    }
  });
}

test('WAV: RIFF, RIFX, RF64, extensible, fragmentos raros y datos truncados', async () => {
  const data = ramp16(1000);
  const expectFirst = (/** @type {Float32Array[]} */ planes) => {
    assert.equal(planes[0][10], 30 / 32768);
    assert.equal(planes[1][10], 31 / 32768);
  };
  const plain = await readAll(wav({ data }));
  assert.equal(plain.track.container, 'wav');
  assert.equal(plain.track.codecName, 'PCM 16 bits');
  assert.equal(plain.frames, 1000);
  assert.ok(Math.abs((plain.track.durationSeconds ?? 0) - 1000 / 44100) < 1e-9);
  expectFirst(plain.planes);

  const rf64 = await readAll(wav({ data, riff: 'RF64' }));
  assert.equal(rf64.frames, 1000, 'RF64 con el tamaño en ds64');
  expectFirst(rf64.planes);

  const extra = await readAll(wav({ data, extraChunk: Uint8Array.of(1, 2, 3) }));
  assert.equal(extra.frames, 1000, 'fragmento de tamaño impar con relleno');
  const reordered = await readAll(wav({ data, dataFirst: true }));
  assert.equal(reordered.frames, 1000, '`data` antes que `fmt `');
  expectFirst(reordered.planes);

  const truncated = wav({ data, declaredDataBytes: 1_000_000 });
  assert.equal((await readAll(truncated)).frames, 1000, 'declara más datos de los que hay');
  assert.equal((await readAll(truncated.subarray(0, truncated.length - 3))).frames, 999, 'cortado a mitad de frame');
  assert.equal((await readAll(wav({ data, declaredDataBytes: 0 }))).frames, 1000, 'grabación sin cerrar: tamaño 0');

  // RIFX: el mismo audio en big-endian.
  const bigEndian = bytesOf(1000 * 4, (v) => {
    for (let i = 0; i < 1000; i++) {
      v.setInt16(i * 4, (i * 3) & 0x7fff, false);
      v.setInt16(i * 4 + 2, (i * 3 + 1) & 0x7fff, false);
    }
  });
  expectFirst((await readAll(wav({ data: bigEndian, riff: 'RIFX' }))).planes);

  // Extensible: 24 bits válidos en huecos de 32, y flotante.
  const wide = bytesOf(8, (v) => {
    v.setInt32(0, 0x123456 << 8, true);
    v.setInt32(4, -(0x10 << 8), true);
  });
  const extensible = await readAll(wav({ data: wide, tag: 0xfffe, subformat: 1, bits: 32, blockAlign: 8 }));
  assert.deepEqual([extensible.planes[0][0], extensible.planes[1][0]], [0x123456 / 8388608, -0x10 / 8388608]);
  const floats = bytesOf(8, (v) => {
    v.setFloat32(0, 0.5, true);
    v.setFloat32(4, -0.25, true);
  });
  const extensibleFloat = await readAll(wav({ data: floats, tag: 0xfffe, subformat: 3, bits: 32 }));
  assert.equal(extensibleFloat.track.codecName, 'PCM 32 bits en coma flotante');
  assert.deepEqual([extensibleFloat.planes[0][0], extensibleFloat.planes[1][0]], [0.5, -0.25]);

  // Un códec que no se decodifica aquí queda para Web Audio, con su nombre.
  const gsm = await readAll(wav({ data, tag: 0x31 }));
  assert.equal(gsm.track.pcm, undefined);
  assert.equal(gsm.track.adpcm, undefined);
  assert.equal(gsm.track.codecName, 'WAV GSM 6.10');
  // Un ADPCM con bloques imposibles (4 bytes en estéreo) no se intenta decodificar.
  const badAdpcm = await readAll(wav({ data, tag: 2 }));
  assert.equal(badAdpcm.track.adpcm, undefined);
  assert.equal(badAdpcm.track.codecName, 'WAV ADPCM de Microsoft con un formato que no se admite');

  await assert.rejects(readAll(Uint8Array.from('RIFF\0\0\0\0WAVEjunk', (c) => c.charCodeAt(0))), /formato/);
});

/**
 * AIFF o AIFF-C sintético (big-endian).
 * @param {object} options
 * @param {'AIFF' | 'AIFC'} [options.form]
 * @param {string} [options.compression]
 * @param {number} [options.channels]
 * @param {number} [options.bits]
 * @param {number} options.frames
 * @param {Uint8Array} options.data
 * @param {Uint8Array} [options.rate80]  Frecuencia en flotante de 80 bits.
 * @param {boolean} [options.soundFirst]
 */
function aiff(options) {
  const { form = 'AIFF', channels = 2, bits = 16, frames, data } = options;
  const rate80 = options.rate80 ?? Uint8Array.of(0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0); // 44 100
  /** @param {string} id @param {Uint8Array} body */
  const chunk = (id, body) => {
    const out = new Uint8Array(8 + body.length + (body.length & 1));
    for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
    new DataView(out.buffer).setUint32(4, body.length, false);
    out.set(body, 8);
    return out;
  };
  const common = bytesOf(form === 'AIFC' ? 24 : 18, (v) => {
    v.setInt16(0, channels, false);
    v.setUint32(2, frames, false);
    v.setInt16(6, bits, false);
    rate80.forEach((byte, i) => v.setUint8(8 + i, byte));
    if (form === 'AIFC') [...(options.compression ?? 'NONE')].forEach((c, i) => v.setUint8(18 + i, c.charCodeAt(0)));
  });
  const sound = new Uint8Array(8 + data.length);
  sound.set(data, 8);
  const parts = options.soundFirst ? [chunk('SSND', sound), chunk('COMM', common)] : [chunk('COMM', common), chunk('SSND', sound)];
  const total = 12 + parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  out.set([...'FORM'].map((c) => c.charCodeAt(0)), 0);
  new DataView(out.buffer).setUint32(4, total - 8, false);
  out.set([...form].map((c) => c.charCodeAt(0)), 8);
  let at = 12;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

test('AIFF y AIFF-C: big-endian, sowt, flotante, G.711 y COMM detrás de los datos', async () => {
  const bigEndian = bytesOf(400, (v) => {
    for (let i = 0; i < 100; i++) {
      v.setInt16(i * 4, i * 10, false);
      v.setInt16(i * 4 + 2, -i * 10, false);
    }
  });
  const plain = await readAll(aiff({ frames: 100, data: bigEndian }));
  assert.equal(plain.track.container, 'aiff');
  assert.equal(plain.track.sampleRate, 44100);
  assert.equal(plain.frames, 100);
  assert.deepEqual([plain.planes[0][7], plain.planes[1][7]], [70 / 32768, -70 / 32768]);
  assert.equal((await readAll(aiff({ frames: 100, data: bigEndian, soundFirst: true }))).frames, 100, 'COMM detrás de SSND');
  assert.equal((await readAll(aiff({ frames: 60, data: bigEndian }))).frames, 60, 'manda el número de frames de COMM');

  const little = bytesOf(4, (v) => {
    v.setInt16(0, 1234, true);
    v.setInt16(2, -1234, true);
  });
  const sowt = await readAll(aiff({ form: 'AIFC', compression: 'sowt', frames: 1, data: little }));
  assert.deepEqual([sowt.planes[0][0], sowt.planes[1][0]], [1234 / 32768, -1234 / 32768]);

  const floats = bytesOf(8, (v) => {
    v.setFloat32(0, 0.75, false);
    v.setFloat32(4, -0.75, false);
  });
  const fl32 = await readAll(aiff({ form: 'AIFC', compression: 'fl32', bits: 32, frames: 1, data: floats }));
  assert.equal(fl32.track.codecName, 'PCM 32 bits en coma flotante');
  assert.deepEqual([fl32.planes[0][0], fl32.planes[1][0]], [0.75, -0.75]);

  // μ-law: COMM dice 16 bits (lo que da al decodificar), pero cada muestra ocupa 1 byte.
  const ulaw = await readAll(aiff({ form: 'AIFC', compression: 'ulaw', bits: 16, frames: 2, data: Uint8Array.of(0x80, 0x00, 0xff, 0x7f) }));
  assert.equal(ulaw.frames, 2);
  assert.deepEqual([ulaw.planes[0][0], ulaw.planes[1][0]], [32124 / 32768, -32124 / 32768]);

  // Frecuencias en flotante de 80 bits.
  for (const [rate, bytes] of /** @type {const} */ ([
    [8000, [0x40, 0x0b, 0xfa, 0, 0, 0, 0, 0, 0, 0]],
    [22050, [0x40, 0x0d, 0xac, 0x44, 0, 0, 0, 0, 0, 0]],
    [48000, [0x40, 0x0e, 0xbb, 0x80, 0, 0, 0, 0, 0, 0]],
    [96000, [0x40, 0x0f, 0xbb, 0x80, 0, 0, 0, 0, 0, 0]],
  ])) {
    const file = await readAll(aiff({ frames: 1, data: new Uint8Array(4), rate80: Uint8Array.from(bytes) }));
    assert.equal(file.track.sampleRate, rate);
  }

  // «ima4» se decodifica aquí (ver adpcm.test.mjs); 4 bytes no llegan a un bloque.
  const ima = await readAll(aiff({ form: 'AIFC', compression: 'ima4', frames: 1, data: new Uint8Array(4) }));
  assert.equal(ima.track.adpcm?.variant, 'ima-qt');
  assert.equal(ima.frames, 0);
  const mace = await readAll(aiff({ form: 'AIFC', compression: 'MAC3', frames: 1, data: new Uint8Array(4) }));
  assert.equal(mace.track.codecName, 'AIFF-C MAC3');
});

test('la zona de datos se lee en bloques de frames completos, también si el archivo se corta', async () => {
  const blockAlign = 6;
  const frames = 1_000_003;
  const bytes = new Uint8Array(100 + frames * blockAlign);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
  let delivered = 0;
  let batches = 0;
  for await (const batch of readPcmRegion(memorySource(bytes), 100, frames * blockAlign, blockAlign)) {
    batches++;
    assert.equal(batch.sizes[0] % blockAlign, 0);
    assert.equal(batch.data[0], (100 + delivered * blockAlign) & 0xff, 'sin huecos ni solapes');
    delivered += batch.sizes[0] / blockAlign;
  }
  assert.equal(delivered, frames);
  assert.ok(batches >= 3 && batches <= 5, `${batches} lecturas para 6 MB`);

  const cut = bytes.subarray(0, 100 + 5000 * blockAlign + 4);
  let partial = 0;
  for await (const batch of readPcmRegion(memorySource(cut), 100, frames * blockAlign, blockAlign)) partial += batch.sizes[0] / blockAlign;
  assert.equal(partial, 5000, 'el frame incompleto del final se descarta');
});

test('la conversión de PCM escribe por tandas acotadas y respeta la contrapresión', async () => {
  const frames = 3 * MAX_WRITE_FRAMES + 77;
  const data = ramp16(frames);
  const source = memorySource(wav({ data }));
  const demuxer = await openDemuxer('wav', source);
  const track = /** @type {import('../js/media/audio-track.js').AudioTrackInfo} */ (demuxer.audioTrack);
  const codec = /** @type {import('../js/media/block-codec.js').BlockCodec} */ (blockCodecFor(track));
  const sink = new CollectingSink();
  const pulse = new Pulse();
  let saturated = true;
  let waits = 0;
  // Los codificadores van atrasados hasta que «terminan» un segmento cada vez que se espera.
  const backpressure = {
    saturated: () => saturated,
    pulse: {
      wait: async () => {
        waits++;
        saturated = waits % 2 === 0;
        pulse.notify();
      },
      notify: () => {},
    },
  };
  /** @type {number[]} */
  const progress = [];
  const options = { codec, sampleRate: track.sampleRate, channels: track.channels, sink, backpressure: /** @type {any} */ (backpressure) };
  await new BlockDecoder({ ...options, onProgress: (p) => progress.push(p) }).run(demuxer.samples());
  assert.equal(sink.frames, frames);
  assert.equal(sink.begins, 1);
  assert.ok(sink.largestWrite <= MAX_WRITE_FRAMES);
  assert.ok(waits > 0, 'esperó a los codificadores');
  assert.equal(progress.at(-1), source.size);
  assert.equal(sink.planes[1][frames - 1], ((frames - 1) * 3 + 1 & 0x7fff) / 32768);
});

test('PCM en MOV, MP4 y Matroska idéntico al de FFmpeg, sin expandir la tabla por muestra', { skip: !hasFfmpeg() && 'ffmpeg no está instalado' }, async () => {
  const tone = ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-af', 'volume=0.5'];
  const cases = [
    ['sowt.mov', [...tone, '-ac', '2', '-c:a', 'pcm_s16le']],
    ['twos.mov', [...tone, '-ac', '2', '-c:a', 'pcm_s16be']],
    ['in24.mov', [...tone, '-ac', '2', '-c:a', 'pcm_s24le']],
    ['fl32.mov', [...tone, '-ac', '2', '-c:a', 'pcm_f32be']],
    ['lpcm-6ch-96k.mov', [...tone, '-ac', '6', '-ar', '96000', '-c:a', 'pcm_s24le']],
    ['ulaw.mov', [...tone, '-ac', '1', '-c:a', 'pcm_mulaw']],
    ['ipcm.mp4', [...tone, '-ac', '2', '-c:a', 'pcm_s16le']],
    ['fpcm.mp4', [...tone, '-ac', '2', '-c:a', 'pcm_f32le']],
    ['s24.mkv', [...tone, '-ac', '2', '-c:a', 'pcm_s24le']],
    ['f32.mkv', [...tone, '-ac', '2', '-c:a', 'pcm_f32le']],
  ];
  for (const [name, args] of cases) {
    const file = ffmpegFile(/** @type {string} */ (name), /** @type {string[]} */ (args));
    const { track, planes, frames } = await readAll(file.bytes);
    assert.ok(track.pcm !== undefined, `${name}: PCM reconocido`);
    const reference = ffmpegSamples(file.path);
    const channels = planes.length;
    assert.equal(frames, reference.length / channels, `${name}: frames`);
    let largest = 0;
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < channels; c++) largest = Math.max(largest, Math.abs(planes[c][i] - reference[i * channels + c]));
    }
    assert.equal(largest, 0, `${name}: muestras idénticas`);
  }
  // FFmpeg 6 declara 32 bits en el `pcmC` de su PCM de 24 bits pero lo guarda en 3 bytes:
  // se lee bien igualmente (frente al mismo audio en MOV).
  const ipcm24 = await readAll(ffmpegFile('ipcm24.mp4', [...tone, '-ac', '2', '-c:a', 'pcm_s24le']).bytes);
  const mov24 = await readAll(ffmpegFile('in24-ref.mov', [...tone, '-ac', '2', '-c:a', 'pcm_s24le']).bytes);
  assert.equal(ipcm24.frames, mov24.frames);
  assert.deepEqual(Array.from(ipcm24.planes[0].subarray(0, 4000)), Array.from(mov24.planes[0].subarray(0, 4000)));
});
