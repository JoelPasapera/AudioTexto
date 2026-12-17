import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDENTITY_RATE_MAP, ResamplingKernel } from '../js/dsp/resampling-kernel.js';
import { StreamResampler } from '../js/dsp/stream-resampler.js';
import { LinkSink } from '../js/pipeline/decoding/link-sink.js';
import { NO_TRIM, TrimmingSink, limitAtStreamEnd } from '../js/pipeline/decoding/trimming-sink.js';
import { EncodingRoute } from '../js/pipeline/encoding-route.js';
import { EncoderPool } from '../js/pipeline/encoder-pool.js';
import { Mp3CopyTally, OPENING_SECONDS, mp3CopyBitrate, openingBatches } from '../js/pipeline/mp3-copy.js';
import { SegmentCollector } from '../js/pipeline/segment-collector.js';
import { SegmentSchedule, scheduleFor } from '../js/pipeline/segment-schedule.js';
import { Segmenter } from '../js/pipeline/segmenter.js';
import { WorkerReserve } from '../js/pipeline/worker-reserve.js';
import { RingQueue } from '../js/shared/ring-queue.js';

const FRAME = 1152;

/**
 * Calendario de tamaño fijo (o creciente y decreciente, con total y otros límites).
 * @param {number} min
 * @param {number} [max]
 * @param {number | null} [totalFrames]
 * @param {number} [encoders]
 */
const scheduleOf = (min, max = min, totalFrames = null, encoders = 1) => new SegmentSchedule({ totalFrames, encoders, minFrames: min, maxFrames: max });

/**
 * Comprueba que los segmentos (identidad, una rampa 1, 2, 3…) son contiguos y traen su
 * tramo exacto del flujo con el contexto previo y la anticipación (o silencio).
 * @param {import('../js/pipeline/segmenter.js').PcmSegment[]} segments
 * @param {number} total  Muestras del flujo.
 */
function assertRampSegments(segments, total) {
  const BEFORE = 2 * FRAME;
  let frames = 0;
  for (const [k, s] of segments.entries()) {
    assert.equal(s.index, k);
    assert.equal(s.startFrame, frames, 'contiguos');
    frames += s.frameCount;
    assert.equal(s.inputLength, (2 + s.frameCount + 1) * FRAME);
    const plane = s.planes[0];
    for (let i = 0; i < s.inputLength; i++) {
      const absolute = s.inputStart + i;
      const expected = absolute >= 0 && absolute < total ? absolute + 1 : 0;
      if (plane[i] !== expected) assert.fail(`segmento ${k}, muestra ${absolute}: ${plane[i]} en lugar de ${expected}`);
    }
    assert.equal(s.inputStart, s.startFrame * FRAME - BEFORE);
  }
  assert.equal(frames, Math.ceil(total / FRAME) + 1, 'todos los frames más el de vaciado');
}

/**
 * Un lote de frames MP3 (MPEG-1, 44,1 kHz) con estos índices de bitrate y su tamaño real.
 * @param {number[]} indices
 * @returns {import('../js/media/audio-track.js').SampleBatch}
 */
function mp3Batch(indices) {
  const kbps = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  const sizes = indices.map((index) => Math.floor((144 * kbps[index] * 1000) / 44100));
  const offsets = [];
  let total = 0;
  for (const size of sizes) {
    offsets.push(total);
    total += size;
  }
  const data = new Uint8Array(total);
  indices.forEach((index, i) => data.set([0xff, 0xfb, index << 4, 0x44], offsets[i]));
  return { data, offsets, sizes, timestamps: sizes.map(() => 0), bytePosition: total };
}

test('el segmentador envía cada tramo con su contexto previo y su anticipación', () => {
  /** @type {import('../js/pipeline/segmenter.js').PcmSegment[]} */
  const segments = [];
  const seg = new Segmenter({ channels: 1, schedule: scheduleOf(4), rateMap: IDENTITY_RATE_MAP, onSegment: (s) => segments.push({ ...s, planes: s.planes.map((p) => p.slice()) }) });
  const total = 4 * FRAME * 2 + 1500;
  const ramp = Float32Array.from({ length: total }, (_, i) => i + 1);
  for (let i = 0; i < total; i += 777) seg.push([ramp.subarray(i, Math.min(total, i + 777))], Math.min(777, total - i));
  seg.finish();
  assert.deepEqual(segments.map((s) => [s.index, s.startFrame, s.frameCount]), [[0, 0, 4], [1, 4, 4], [2, 8, 3]]);
  const BEFORE = 2 * FRAME;
  assert.ok(segments[0].planes[0].subarray(0, BEFORE).every((v) => v === 0), 'antes del principio hay silencio');
  for (const s of segments) {
    // Los frames a codificar son exactamente su tramo del flujo original.
    const first = s.startFrame * FRAME + 1;
    assert.equal(s.planes[0][BEFORE], first <= total ? first : 0);
    // El contexto previo son las muestras anteriores del flujo (o silencio).
    const expectedBefore = s.startFrame * FRAME;
    assert.equal(s.planes[0][BEFORE - 1], expectedBefore);
    // La anticipación son las muestras siguientes del flujo (o silencio al final).
    const after = BEFORE + s.frameCount * FRAME;
    const next = (s.startFrame + s.frameCount) * FRAME + 1;
    assert.equal(s.planes[0][after], next <= total ? next : 0);
  }
  const last = segments[2].planes[0];
  assert.equal(last[BEFORE + 1499], total);
  assert.ok(last.subarray(BEFORE + 1500, BEFORE + 4 * FRAME).every((v) => v === 0), 'relleno con ceros hasta el final');
  assert.equal(seg.totalFrames, 11);
});

test('con remuestreo, cada segmento trae la entrada justa para producir sus salidas exactas', () => {
  const kernel = new ResamplingKernel(48000, 44100);
  const n = Math.round(48000 * 1.7);
  const input = Float32Array.from({ length: n }, (_, i) => Math.sin(i / 11) * 0.5 + ((i * 7919) % 101) / 400);
  /** @type {import('../js/pipeline/segmenter.js').PcmSegment[]} */
  const segments = [];
  const seg = new Segmenter({ channels: 1, schedule: scheduleOf(5), rateMap: kernel, onSegment: (s) => segments.push({ ...s, planes: s.planes.map((p) => p.slice()) }) });
  for (let i = 0; i < n; i += 1500) seg.push([input.subarray(i, Math.min(n, i + 1500))], Math.min(1500, n - i));
  seg.finish();
  const length = kernel.outputLength(n);
  // Referencia: toda la señal remuestreada de una vez.
  const first = kernel.inputStart(0);
  const padded = new Float32Array(kernel.inputEnd(length) - first);
  padded.set(input, -first);
  const whole = [new Float32Array(length)];
  kernel.render([padded], first, 0, length, length, whole, 0);
  // Cada segmento, remuestreado como en su worker, reproduce su tramo de la referencia.
  const BEFORE = 2 * FRAME;
  let frames = 0;
  for (const s of segments) {
    assert.equal(s.startFrame, frames);
    frames += s.frameCount;
    const count = (2 + s.frameCount + 1) * FRAME;
    const out = [new Float32Array(count)];
    // Tal como en el worker: los segmentos que salen antes del final no conocen el total (Infinity).
    kernel.render(s.planes, s.inputStart, s.outputStart, count, s.outputLength, out, 0);
    for (let k = 0; k < count; k++) {
      const i = s.outputStart + k;
      const expected = i >= 0 && i < length ? whole[0][i] : 0;
      assert.ok(Object.is(out[0][k], expected), `segmento ${s.index}, salida ${i}`);
    }
    assert.equal(s.outputStart, s.startFrame * FRAME - BEFORE);
  }
  assert.equal(frames, Math.ceil(length / FRAME) + 1, 'todos los frames más el de vaciado');
  assert.ok(segments.slice(0, -1).every((s) => s.frameCount === 5), 'los segmentos normales tienen el tamaño fijado');
});

test('el calendario arranca con segmentos pequeños, sigue con el máximo y se achica al final', () => {
  const schedule = new SegmentSchedule({ totalFrames: 2450, encoders: 2, minFrames: 48, maxFrames: 256 });
  const sizes = [];
  for (let frame = 0, index = 0; frame < 2450; index++) {
    const size = schedule.framesAt(index, frame);
    sizes.push(size);
    frame += size;
  }
  assert.deepEqual(sizes.slice(0, 4), [48, 96, 192, 256], 'arranque: dobla desde el mínimo');
  const peak = sizes.indexOf(256);
  const closing = sizes.slice(sizes.lastIndexOf(256) + 1);
  assert.ok(peak > 0 && closing.length >= 3, 'crucero y después cierre');
  for (let k = 1; k < closing.length; k++) assert.ok(closing[k] <= closing[k - 1], 'el cierre no crece');
  assert.equal(closing[closing.length - 1], 48, 'los últimos, del tamaño mínimo');
  // Sin duración conocida: arranque y crucero.
  const open = new SegmentSchedule({ totalFrames: null, encoders: 2, minFrames: 48, maxFrames: 256 });
  assert.deepEqual([0, 1, 2, 3, 40].map((i) => open.framesAt(i, i * 100)), [48, 96, 192, 256, 256]);
  // Si la duración anunciada se queda corta, sigue con el tamaño de crucero.
  assert.equal(schedule.framesAt(12, 3000), 256);
  // Con la duración en segundos.
  assert.equal(scheduleFor(64, 44100, 2).framesAt(5, 2400), 48);
  assert.equal(scheduleFor(null, 44100, 2).framesAt(5, 2400), 256);
});

test('con segmentos de tamaño variable, todos traen su tramo exacto con su contexto', () => {
  for (const total of [1, 1500, 9 * FRAME, 50 * FRAME + 333, 200 * FRAME]) {
    const totalFrames = Math.ceil(total / FRAME);
    /** @type {import('../js/pipeline/segmenter.js').PcmSegment[]} */
    const segments = [];
    const seg = new Segmenter({ channels: 1, schedule: scheduleOf(2, 16, totalFrames, 2), rateMap: IDENTITY_RATE_MAP, onSegment: (s) => segments.push({ ...s, planes: s.planes.map((p) => p.slice()) }) });
    const ramp = Float32Array.from({ length: total }, (_, i) => i + 1);
    for (let i = 0; i < total; i += 1000) seg.push([ramp.subarray(i, Math.min(total, i + 1000))], Math.min(1000, total - i));
    seg.finish();
    assertRampSegments(segments, total);
    const sizes = segments.map((s) => s.frameCount);
    if (sizes.length > 4) assert.ok(Math.max(...sizes) > sizes[0], `${total}: los segmentos varían de tamaño (${sizes})`);
  }
});

test('escribir directamente en el segmento (writable + commit) da los mismos segmentos que push', () => {
  const total = 60 * FRAME + 777;
  const ramp = Float32Array.from({ length: total }, (_, i) => i + 1);
  /** @param {boolean} direct */
  const run = (direct) => {
    /** @type {import('../js/pipeline/segmenter.js').PcmSegment[]} */
    const segments = [];
    const seg = new Segmenter({ channels: 2, schedule: scheduleOf(3, 12, 61, 2), rateMap: IDENTITY_RATE_MAP, onSegment: (s) => segments.push({ ...s, planes: s.planes.map((p) => p.slice(0, s.inputLength)) }) });
    // Bloques irregulares, alguno mayor que un segmento entero.
    const blocks = [1024, 960, 20000, 1, 4096, 50000, 333];
    for (let at = 0, b = 0; at < total; b++) {
      const n = Math.min(blocks[b % blocks.length], total - at);
      if (direct) {
        const views = seg.writable(n);
        views[0].set(ramp.subarray(at, at + n));
        views[1].set(ramp.subarray(at, at + n));
        seg.commit(n);
      } else {
        const block = ramp.subarray(at, at + n);
        seg.push([block, block], n);
      }
      at += n;
    }
    seg.finish();
    return segments;
  };
  const direct = run(true);
  const copied = run(false);
  assertRampSegments(direct, total);
  assert.deepEqual(direct.map((s) => [s.startFrame, s.frameCount]), copied.map((s) => [s.startFrame, s.frameCount]));
  for (let k = 0; k < direct.length; k++) {
    assert.deepEqual(direct[k].planes[0], copied[k].planes[0]);
    assert.deepEqual(direct[k].planes[1], direct[k].planes[0], 'los dos canales');
  }
});

test('con remuestreo y segmentos variables, cada segmento reproduce su tramo de la señal remuestreada', () => {
  const kernel = new ResamplingKernel(44100, 48000);
  const n = Math.round(44100 * 2.3);
  const input = Float32Array.from({ length: n }, (_, i) => Math.sin(i / 7) * 0.5 + ((i * 7919) % 97) / 300);
  const length = kernel.outputLength(n);
  /** @type {import('../js/pipeline/segmenter.js').PcmSegment[]} */
  const segments = [];
  const seg = new Segmenter({ channels: 1, schedule: scheduleOf(2, 20, Math.ceil(length / FRAME), 2), rateMap: kernel, onSegment: (s) => segments.push({ ...s, planes: s.planes.map((p) => p.slice()) }) });
  for (let i = 0; i < n; ) {
    const views = seg.writable(Math.min(2048, n - i));
    views[0].set(input.subarray(i, i + views[0].length));
    seg.commit(views[0].length);
    i += views[0].length;
  }
  seg.finish();
  const first = kernel.inputStart(0);
  const padded = new Float32Array(kernel.inputEnd(length) - first);
  padded.set(input, -first);
  const whole = [new Float32Array(length)];
  kernel.render([padded], first, 0, length, length, whole, 0);
  let frames = 0;
  for (const s of segments) {
    assert.equal(s.startFrame, frames);
    frames += s.frameCount;
    const count = (2 + s.frameCount + 1) * FRAME;
    const out = [new Float32Array(count)];
    kernel.render(s.planes, s.inputStart, s.outputStart, count, s.outputLength, out, 0);
    for (let k = 0; k < count; k++) {
      const i = s.outputStart + k;
      const expected = i >= 0 && i < length ? whole[0][i] : 0;
      if (!Object.is(out[0][k], expected)) assert.fail(`segmento ${s.index}, salida ${i}`);
    }
  }
  assert.equal(frames, Math.ceil(length / FRAME) + 1);
  assert.ok(new Set(segments.map((s) => s.frameCount)).size > 2, 'tamaños variables');
});

test('la cola circular conserva el orden al crecer', () => {
  const q = new RingQueue(2);
  for (let i = 0; i < 5; i++) q.push(i);
  assert.equal(q.shift(), 0);
  for (let i = 5; i < 9; i++) q.push(i);
  assert.deepEqual(q.drain(), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(q.size, 0);
});

/** Worker simulado: responde a cada trabajo tras un instante, salvo si lo terminaron. */
class FakeWorker {
  constructor() {
    this.terminated = false;
    /** @type {string[]} Tipos de mensaje recibidos. */
    this.received = [];
    /** @type {((event: { data: unknown }) => void) | null} */
    this.onmessage = null;
    /** @type {unknown} */
    this.onerror = null;
  }
  /** @param {{ type: string, segmentIndex: number, planes: Float32Array[] }} job */
  postMessage(job) {
    this.received.push(job.type);
    if (job.type !== 'encode') return;
    setTimeout(() => {
      if (!this.terminated) this.onmessage?.({ data: { type: 'encoded', segmentIndex: job.segmentIndex, bytes: new Uint8Array([job.segmentIndex]), planes: job.planes } });
    }, 5);
  }
  terminate() {
    this.terminated = true;
  }
}

/** @param {number} index */
const encodeJob = (index) => ({
  type: /** @type {'encode'} */ ('encode'), segmentIndex: index, startFrame: 0, frameCount: 1, planes: [new Float32Array(4)],
  sampleRate: 44100, channels: /** @type {1} */ (1), bitrateKbps: 128, stereoMode: /** @type {'joint'} */ ('joint'),
  speed: /** @type {'standard'} */ ('standard'), resample: null,
});

test('el pool conserva sus workers entre conversiones y al cancelar solo detiene los ocupados', async () => {
  /** @type {FakeWorker[]} */
  const made = [];
  const pool = new EncoderPool(() => {
    const worker = new FakeWorker();
    made.push(worker);
    return /** @type {any} */ (worker);
  }, 3);
  pool.warm(2);
  assert.equal(made.length, 2, 'arranca por adelantado');
  const results = await Promise.all([0, 1, 2, 3].map((i) => pool.submit(encodeJob(i))));
  assert.deepEqual(results.map((r) => r.segmentIndex), [0, 1, 2, 3]);
  assert.equal(made.length, 3, 'nunca más workers que su tamaño');
  await pool.submit(encodeJob(4));
  assert.equal(made.length, 3, 'la siguiente conversión reutiliza los mismos workers');
  const first = pool.submit(encodeJob(5));
  const second = pool.submit(encodeJob(6));
  pool.cancel();
  await assert.rejects(first);
  await assert.rejects(second);
  assert.equal(made.filter((w) => w.terminated).length, 2, 'solo se detienen los ocupados');
  assert.equal((await pool.submit(encodeJob(7))).segmentIndex, 7, 'sigue funcionando tras cancelar');
  pool.release();
  assert.ok(made.every((w) => w.terminated), 'liberar termina los workers libres');
});

test('el pool presta todos sus workers con un canal cada uno y los recupera', () => {
  /** @type {FakeWorker[]} */
  const made = [];
  const pool = new EncoderPool(() => {
    const worker = new FakeWorker();
    made.push(worker);
    return /** @type {any} */ (worker);
  }, 3);
  pool.warm(1);
  const ports = pool.lend(() => assert.fail('no debería fallar'));
  assert.equal(ports.length, 3, 'arranca los que faltan y presta los tres');
  assert.ok(made.every((w) => w.received.includes('connect')), 'cada worker recibe su canal');
  assert.throws(() => pool.lend(() => {}), 'no se presta dos veces');
  pool.reclaim(false);
  assert.ok(made.every((w) => w.received.includes('disconnect') && !w.terminated), 'al terminar bien, vuelven libres');
  pool.lend(() => {});
  pool.reclaim(true);
  assert.ok(made.every((w) => w.terminated), 'al abandonar, se detienen');
  for (const port of ports) port.close();
});

test('la reserva entrega el worker preparado y nunca prepara más de uno', () => {
  let created = 0;
  const reserve = new WorkerReserve(() => {
    created++;
    return /** @type {any} */ (new FakeWorker());
  });
  reserve.prepare();
  reserve.prepare();
  assert.equal(created, 1);
  reserve.take();
  assert.equal(created, 1, 'entrega el ya arrancado');
  reserve.take();
  assert.equal(created, 2, 'sin uno preparado, arranca otro');
  reserve.prepare();
  reserve.release();
  assert.equal(created, 3);
});

test('un worker devuelto a la reserva se reutiliza, y sobra si ya había otro preparado', () => {
  let created = 0;
  const reserve = new WorkerReserve(() => {
    created++;
    return /** @type {any} */ (new FakeWorker());
  });
  const used = reserve.take();
  assert.equal(created, 1);
  reserve.give(used);
  assert.equal(reserve.take(), used, 'se entrega el devuelto');
  assert.equal(created, 1, 'sin arrancar otro');
  reserve.prepare();
  const extra = /** @type {any} */ (new FakeWorker());
  reserve.give(extra);
  assert.equal(extra.terminated, true, 'con uno ya preparado, el devuelto se termina');
});

test('el colector de partes MP3 las junta en orden y pliega el prefijo en Blobs', async () => {
  let seed = 5;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let trial = 0; trial < 40; trial++) {
    const count = 1 + Math.floor(random() * 30);
    const parts = Array.from({ length: count }, (_, i) => Uint8Array.from({ length: 1 + Math.floor(random() * 9) }, (_, k) => (i * 7 + k) & 255));
    // Orden de llegada: casi en orden, con saltos cortos (como varios workers en paralelo).
    const order = Array.from({ length: count }, (_, i) => i);
    for (let i = 0; i < count; i++) {
      const j = Math.min(count - 1, i + Math.floor(random() * 4));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const collector = new SegmentCollector('audio/mpeg', 16);
    // Modelo aparte: las partes que llegaron antes de su turno siguen en el montículo; del
    // prefijo contiguo, menos de un pliegue (16 bytes).
    const arrived = new Set();
    let next = 0;
    for (const index of order) {
      assert.equal(collector.isComplete(count), false);
      collector.put(index, parts[index]);
      arrived.add(index);
      while (arrived.has(next)) next++;
      let early = 0;
      for (const i of arrived) if (i >= next) early += parts[i].length;
      const unfolded = collector.heldBytes - early;
      assert.ok(unfolded >= 0 && unfolded < 16, `prueba ${trial}: ${unfolded} bytes sin plegar`);
    }
    assert.equal(collector.received, count);
    assert.ok(collector.isComplete(count), `prueba ${trial}: completo`);
    const blob = collector.toBlob();
    assert.equal(blob.type, 'audio/mpeg');
    const expected = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      expected.set(part, offset);
      offset += part.length;
    }
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), expected, `prueba ${trial}: bytes en orden`);
    assert.equal(collector.heldBytes, 0, `prueba ${trial}: todo plegado`);
  }
});

test('el colector detecta partes que faltan o se repiten', async () => {
  const collector = new SegmentCollector('audio/mpeg');
  collector.put(0, Uint8Array.of(1));
  collector.put(2, Uint8Array.of(3));
  assert.equal(collector.received, 2);
  assert.equal(collector.isComplete(2), false, 'falta la 1 aunque hayan llegado dos');
  assert.equal(collector.isComplete(3), false);
  assert.throws(() => collector.put(2, Uint8Array.of(9)), RangeError);
  assert.throws(() => collector.put(0, Uint8Array.of(9)), RangeError);
  assert.throws(() => collector.put(-1, Uint8Array.of(9)), RangeError);
  collector.put(1, Uint8Array.of(2));
  assert.ok(collector.isComplete(3));
  assert.equal(collector.heldBytes, 3);
  assert.deepEqual(new Uint8Array(await collector.toBlob().arrayBuffer()), Uint8Array.of(1, 2, 3));
  // Flujo ya ordenado (copia directa).
  const copy = new SegmentCollector('audio/mpeg', 2);
  for (let i = 0; i < 5; i++) copy.append(Uint8Array.of(i, i));
  assert.ok(copy.isComplete(5));
  assert.equal(copy.heldBytes, 0, 'cada parte de 2 bytes ya se plegó');
  assert.deepEqual(new Uint8Array(await copy.toBlob().arrayBuffer()), Uint8Array.of(0, 0, 1, 1, 2, 2, 3, 3, 4, 4));
});

test('la copia de un MP3 decide con el bitrate que de verdad pesa', () => {
  /** @param {Partial<import('../js/media/audio-track.js').AudioTrackInfo>} fields */
  const track = (fields) =>
    /** @type {import('../js/media/audio-track.js').AudioTrackInfo} */ ({ container: 'mp3', codecName: 'MP3', codec: 'mp3', description: undefined, sampleRate: 44100, channels: 2, durationSeconds: 60, ...fields });
  const header = /** @type {import('../js/media/codecs/mp3-header.js').Mp3FrameHeader} */ ({ version: 1, sampleRate: 44100, bitrateKbps: 128, channels: 2, channelMode: 'joint', samplesPerFrame: 1152, frameBytes: 417 });
  /** @type {{ ratePreference: 'original', channelPreference: 'joint', bitrateKbps: number }} */
  const request = { ratePreference: 'original', channelPreference: 'joint', bitrateKbps: 128 };
  const leadingFrame = new Uint8Array(417);
  const steady = [mp3Batch([9, 9, 9, 9])];
  // 128, 128, 192 y 96 kbps: 1773 bytes en 4 frames, 135,7 kbps de media.
  const varying = [mp3Batch([9, 9]), mp3Batch([11, 7])];

  assert.equal(mp3CopyBitrate(track({}), header, request, steady), 128, 'constante sin cabecera');
  assert.equal(mp3CopyBitrate(track({}), header, { ...request, bitrateKbps: 96 }, steady), 0, 'se pidió menos');
  // Info (constante): la media de su cabecera incluye la propia cabecera; manda la de los frames.
  assert.equal(mp3CopyBitrate(track({ leadingFrame, averageBitrateKbps: 131.2 }), header, request, steady), 128);
  // Variable con cabecera Xing: se copia (con la cabecera) si su media cabe.
  const vbr = track({ variableBitrate: true, leadingFrame, averageBitrateKbps: 187.4 });
  assert.equal(mp3CopyBitrate(vbr, header, { ...request, bitrateKbps: 192 }, varying), 187.4);
  assert.equal(mp3CopyBitrate(vbr, header, { ...request, bitrateKbps: 160 }, varying), 0);
  assert.equal(mp3CopyBitrate(track({ variableBitrate: true }), header, { ...request, bitrateKbps: 320 }, varying), 0, 'variable sin media conocida');
  // En MP4 la tabla de muestras da la media real aunque el primer frame diga otra cosa (si
  // resulta variable, el worker le escribe la cabecera al terminar).
  assert.equal(mp3CopyBitrate(track({ container: 'mp4', averageBitrateKbps: 120.5 }), { ...header, bitrateKbps: 160 }, request, varying), 120.5);
  // Sin media conocida (Matroska, WAV, .mp3 sin cabecera) manda la media del principio.
  const estimate = (1773 * 8) / ((4 * 1152) / 44100) / 1000;
  assert.equal(mp3CopyBitrate(track({ container: 'webm' }), header, { ...request, bitrateKbps: 160 }, varying), estimate);
  assert.equal(mp3CopyBitrate(track({ container: 'webm' }), header, request, varying), 0, 'la media del principio supera la pedida');
  assert.equal(mp3CopyBitrate(track({ container: 'webm' }), header, request, steady), 128);
  assert.equal(mp3CopyBitrate(track({}), header, { ...request, channelPreference: 'mono' }, steady), 0, 'pasar a mono recodifica');
});

test('sin media conocida se miran los primeros 30 s; con ella, solo el primer lote', async () => {
  /** @param {number} count @param {number} perBatch */
  async function* batches(count, perBatch) {
    for (let i = 0; i < count; i++) yield mp3Batch(Array(perBatch).fill(9));
  }
  const base = /** @type {import('../js/media/audio-track.js').AudioTrackInfo} */ ({ container: 'webm', codecName: 'MP3', codec: 'mp3', description: undefined, sampleRate: 44100, channels: 2, durationSeconds: null });
  // 30 s a 44,1 kHz son 1149 frames: con lotes de 100, 12 lotes.
  assert.equal(Math.ceil((OPENING_SECONDS * 44100) / 1152), 1149);
  assert.equal((await openingBatches(batches(40, 100), base)).length, 12);
  assert.equal((await openingBatches(batches(5, 100), base)).length, 5, 'si dura menos, todo');
  assert.equal((await openingBatches(batches(40, 100), { ...base, averageBitrateKbps: 128 })).length, 1);
  assert.equal((await openingBatches(batches(40, 100), { ...base, leadingFrame: new Uint8Array(417) })).length, 1);
  assert.equal((await openingBatches(batches(0, 100), base)).length, 0);
});

test('la copia cuenta los frames y solo escribe cabecera si el flujo resultó variable', () => {
  const constant = new Mp3CopyTally();
  constant.add(mp3Batch([9, 9, 9]));
  constant.add(mp3Batch([9, 9]));
  assert.equal(constant.variable, false);
  assert.equal(constant.leadingFrame(44100, 1152), null);

  // Empieza fijo y varía en un lote posterior (un MP3 de Matroska que empezaba en silencio).
  const late = new Mp3CopyTally();
  late.add(mp3Batch([1, 1, 1]));
  late.add(mp3Batch([1, 11, 13]));
  assert.equal(late.variable, true);
  const written = late.leadingFrame(44100, 1152);
  assert.ok(written !== null);
  const bytes = 4 * 104 + 626 + 835;
  assert.ok(Math.abs(written.averageBitrateKbps - (bytes * 8) / ((6 * 1152) / 44100) / 1000) < 1e-9);
  assert.deepEqual(Array.from(written.bytes.subarray(0, 2)), [0xff, 0xfb], 'MPEG-1 capa III sin CRC');
  assert.equal(written.bytes[3] & 0x30, 0, 'sin extensión de modo');
  assert.equal(String.fromCharCode(...written.bytes.subarray(36, 40)), 'Xing');
});

test('una pista encadenada con otra frecuencia y otros canales entra en el mismo camino', () => {
  /** @type {import('../js/workers/protocol.js').EncodeJob[]} */
  const jobs = [];
  const route = new EncodingRoute({
    request: { ratePreference: 'original', channelPreference: 'joint', bitrateKbps: 128, speed: 'standard' },
    encoders: 2,
    durationSeconds: null,
    submit: (job) => jobs.push({ ...job, planes: job.planes.map((plane) => plane.slice()) }),
    onFormat: () => {},
  });
  let seed = 5;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  // Primera pista: 48 kHz estéreo, escrita directamente; segunda: 44,1 kHz mono, con push.
  const firstFrames = 30000;
  const first = [0, 1].map(() => Float32Array.from({ length: firstFrames }, () => rnd() * 0.5));
  const one = new LinkSink(route);
  one.begin(48000, 2);
  for (let at = 0; at < firstFrames; at += 7000) {
    const n = Math.min(7000, firstFrames - at);
    const views = one.writable(n);
    views.forEach((view, c) => view.set(first[c].subarray(at, at + n)));
    one.commit(n);
  }
  const secondFrames = 25000;
  const second = Float32Array.from({ length: secondFrames }, () => rnd() * 0.5);
  const two = new LinkSink(route);
  assert.equal(two.started, false, 'para su decodificador es un destino nuevo');
  two.begin(44100, 1);
  for (let at = 0; at < secondFrames; at += 4000) {
    const n = Math.min(4000, secondFrames - at);
    two.push([second.subarray(at, at + n)], n);
  }
  route.finish();

  // Lo esperado: la primera tal cual y la segunda en los dos canales, remuestreada a 48 kHz.
  const [resampled] = (() => {
    const resampler = new StreamResampler(44100, 48000, 1);
    const out = new Float32Array(30000);
    let produced = 0;
    /** @param {ReadonlyArray<Float32Array>} planes @param {number} frames */
    const collect = (planes, frames) => {
      out.set(planes[0].subarray(0, frames), produced);
      produced += frames;
    };
    resampler.push([second], secondFrames, collect);
    resampler.finish(collect);
    return [out.subarray(0, produced)];
  })();
  const total = firstFrames + resampled.length;
  assert.equal(route.outputSamples, total);
  const stream = [new Float32Array(total + 4 * FRAME), new Float32Array(total + 4 * FRAME)];
  for (const job of jobs) {
    const start = job.startFrame * FRAME;
    for (let c = 0; c < 2; c++) {
      const main = job.planes[c].subarray(2 * FRAME, (2 + job.frameCount) * FRAME);
      stream[c].set(main.subarray(0, Math.max(0, Math.min(main.length, stream[c].length - start))), start);
    }
  }
  for (let c = 0; c < 2; c++) {
    for (let i = 0; i < firstFrames; i++) if (stream[c][i] !== first[c][i]) assert.fail(`primera pista, canal ${c}, muestra ${i}`);
    for (let i = 0; i < resampled.length; i++) if (stream[c][firstFrames + i] !== resampled[i]) assert.fail(`segunda pista, canal ${c}, muestra ${i}`);
  }
});

test('el recorte acepta el total del flujo cuando llega al final', async () => {
  const frames = [];
  /** @type {import('../js/pipeline/decoding/decoding-types.js').PcmSink} */
  const target = { started: false, begin() { this.started = true; }, push: (_p, n) => frames.push(n), writable: () => [new Float32Array(0)], commit: (n) => frames.push(n) };
  const trimming = new TrimmingSink(target, NO_TRIM);
  trimming.begin(48000, 1);
  async function* batches() {
    yield { data: new Uint8Array(0), offsets: [], sizes: [], timestamps: [], bytePosition: 1 };
    yield { data: new Uint8Array(0), offsets: [], sizes: [], timestamps: [], bytePosition: 2, streamFrames: 1500 };
  }
  let seen = 0;
  for await (const batch of limitAtStreamEnd(batches(), trimming)) {
    seen++;
    if (batch.streamFrames === undefined) trimming.push([new Float32Array(1000)], 1000);
  }
  trimming.push([new Float32Array(1000)], 1000);
  assert.equal(seen, 2);
  assert.deepEqual(frames, [1000, 500], 'lo que pasa del total no llega');
});
