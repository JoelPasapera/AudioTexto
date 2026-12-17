import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planDecoding } from '../js/pipeline/decoding/decode-plan.js';
import { ParallelDecoder } from '../js/pipeline/decoding/parallel-decoder.js';
import { PrerollWindow } from '../js/pipeline/decoding/preroll-window.js';
import { SequentialDecoder } from '../js/pipeline/decoding/sequential-decoder.js';
import { EncodeDispatcher } from '../js/pipeline/encode-dispatcher.js';
import { Pulse } from '../js/shared/pulse.js';

const FRAMES_PER_PACKET = 1024;
const PACKET_MICROS = 23_220;
const RATE = 44100;

/**
 * Valor de la muestra `i` del paquete `packet` en el canal `c`: depende solo del paquete,
 * como un decodificador ya convergido.
 * @param {number} packet
 * @param {number} i
 * @param {number} c
 */
const sampleOf = (packet, i, c) => Math.sin(packet * 0.37 + i * 0.011 + c) * 0.5;

/**
 * Sustituto de AudioDecoder: cada paquete da una salida de FRAMES_PER_PACKET muestras, de
 * forma asíncrona y en orden.
 * @param {{ skipFirstOutputs?: number, trimFirstOutput?: number, bias?: () => number, onFlushed?: (instance: number) => void }} behaviour
 *   skipFirstOutputs: salidas iniciales que no se emiten (un navegador que no da una salida por paquete);
 *   trimFirstOutput: muestras que se quitan a la primera salida (como el pre-skip de Opus);
 *   bias: desplazamiento propio de cada instancia (dos decodificaciones que difieren un poco);
 *   onFlushed: aviso cuando una instancia (numeradas desde 0) termina de vaciarse.
 */
function fakeDecoderFactory(behaviour = {}) {
  let instances = 0;
  return (/** @type {{ output: (data: any) => void, error: (e: unknown) => void }} */ callbacks) => {
    const id = instances++;
    const bias = behaviour.bias?.() ?? 0;
    let emitted = 0;
    let pending = Promise.resolve();
    const decoder = {
      state: 'unconfigured',
      decodeQueueSize: 0,
      /** @type {((event: Event) => void) | null} */
      ondequeue: null,
      configure() {
        decoder.state = 'configured';
      },
      /** @param {{ timestamp: number, data: Uint8Array }} chunk */
      decode(chunk) {
        const packet = new DataView(chunk.data.buffer, chunk.data.byteOffset).getUint32(0);
        decoder.decodeQueueSize++;
        pending = pending.then(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          decoder.decodeQueueSize--;
          decoder.ondequeue?.(new Event('dequeue'));
          if (decoder.state === 'closed') return;
          const index = emitted;
          emitted++;
          if (index < (behaviour.skipFirstOutputs ?? 0)) return;
          const trim = index === 0 ? (behaviour.trimFirstOutput ?? 0) : 0;
          callbacks.output(fakeAudioData(packet, trim, bias));
        });
      },
      flush() {
        return pending.then(() => {
          if (decoder.state === 'closed') throw new Error('cerrado');
          behaviour.onFlushed?.(id);
        });
      },
      close() {
        decoder.state = 'closed';
      },
    };
    return decoder;
  };
}

/**
 * @param {number} packet
 * @param {number} trim
 * @param {number} bias
 */
function fakeAudioData(packet, trim, bias) {
  return {
    sampleRate: RATE,
    numberOfChannels: 2,
    numberOfFrames: FRAMES_PER_PACKET - trim,
    /** @param {Float32Array} destination @param {{ planeIndex: number }} options */
    copyTo(destination, options) {
      for (let i = 0; i < FRAMES_PER_PACKET - trim; i++) destination[i] = sampleOf(packet, i + trim, options.planeIndex) + bias;
    },
    close() {},
  };
}

/** @param {number} timestamp @param {Uint8Array} data */
const createChunk = (timestamp, data) => /** @type {any} */ ({ timestamp, data });

/**
 * Lotes como los de un demultiplexor: el índice del paquete va en sus primeros 4 bytes.
 * @param {number} packets
 * @param {number} perBatch
 */
async function* batchesOf(packets, perBatch) {
  for (let first = 0; first < packets; first += perBatch) {
    const count = Math.min(perBatch, packets - first);
    const data = new Uint8Array(count * 8);
    const view = new DataView(data.buffer);
    const offsets = [];
    const sizes = [];
    const timestamps = [];
    for (let k = 0; k < count; k++) {
      view.setUint32(k * 8, first + k);
      offsets.push(k * 8);
      sizes.push(8);
      timestamps.push((first + k) * PACKET_MICROS);
    }
    yield { data, offsets, sizes, timestamps, bytePosition: (first + count) * 8 };
  }
}

/** Destino que concatena lo que recibe, por copia (`push`) o por escritura directa (`writable` + `commit`). */
function collectingSink() {
  /** @type {number[][]} */
  const channels = [[], []];
  /** @type {Float32Array[]} */
  let staging = [];
  return {
    started: false,
    sampleRate: 0,
    /** @param {number} sampleRate */
    begin(sampleRate) {
      this.started = true;
      this.sampleRate = sampleRate;
    },
    /** @param {ReadonlyArray<Float32Array>} planes @param {number} frames */
    push(planes, frames) {
      for (let c = 0; c < 2; c++) for (let i = 0; i < frames; i++) channels[c].push(planes[c][i]);
    },
    /** @param {number} frames */
    writable(frames) {
      staging = [new Float32Array(frames), new Float32Array(frames)];
      return staging;
    },
    /** @param {number} frames */
    commit(frames) {
      this.push(staging, frames);
    },
    channels,
  };
}

const noBackpressure = () => ({ saturated: () => false, pulse: new Pulse() });

/**
 * Decodificación de corrido de referencia.
 * @param {number} packets
 * @param {object} [behaviour]
 */
async function sequentialReference(packets, behaviour) {
  const sink = collectingSink();
  const decoder = new SequentialDecoder({
    config: /** @type {any} */ ({ codec: 'mp4a.40.2' }),
    createDecoder: /** @type {any} */ (fakeDecoderFactory(behaviour)),
    createChunk,
    sink,
    backpressure: noBackpressure(),
    onProgress: () => {},
  });
  await decoder.run(batchesOf(packets, 37));
  return sink.channels;
}

/** @param {number} decoders */
const planFor = (decoders) => ({ decoders, preroll: { packets: 2, micros: 0 }, spanMicros: 100 * PACKET_MICROS });

test('en paralelo por tramos, la salida es idéntica a la de corrido', async () => {
  const packets = 777;
  const reference = await sequentialReference(packets);
  const sink = collectingSink();
  const parallel = new ParallelDecoder({
    config: /** @type {any} */ ({ codec: 'mp4a.40.2' }),
    plan: planFor(3),
    createDecoder: /** @type {any} */ (fakeDecoderFactory()),
    createChunk,
    sink,
    backpressure: noBackpressure(),
    onProgress: () => {},
  });
  const outcome = await parallel.run(batchesOf(packets, 37));
  assert.equal(outcome.kind, 'complete');
  assert.equal(outcome.emittedFrames, packets * FRAMES_PER_PACKET);
  assert.equal(sink.sampleRate, RATE);
  for (let c = 0; c < 2; c++) {
    assert.equal(sink.channels[c].length, reference[c].length);
    assert.ok(sink.channels[c].every((v, i) => v === reference[c][i]), `canal ${c} idéntico`);
  }
});

test('con un pre-skip en la primera salida (como Opus), sigue casando con la de corrido', async () => {
  const packets = 450;
  const behaviour = { trimFirstOutput: 312 };
  const reference = await sequentialReference(packets, behaviour);
  const sink = collectingSink();
  const outcome = await new ParallelDecoder({
    config: /** @type {any} */ ({ codec: 'opus' }),
    plan: planFor(2),
    createDecoder: /** @type {any} */ (fakeDecoderFactory(behaviour)),
    createChunk,
    sink,
    backpressure: noBackpressure(),
    onProgress: () => {},
  }).run(batchesOf(packets, 50));
  assert.equal(outcome.kind, 'complete');
  assert.deepEqual(sink.channels[0], reference[0]);
});

test('el primer tramo se entrega mientras se decodifica, sin esperar a que termine', async () => {
  const packets = 300;
  const reference = await sequentialReference(packets);
  /** @type {boolean[]} */
  const flushed = [];
  /** @type {boolean | null} */
  let headStillDecoding = null;
  const sink = collectingSink();
  const collect = sink.push.bind(sink);
  sink.push = (planes, frames) => {
    if (headStillDecoding === null) headStillDecoding = flushed[0] !== true;
    collect(planes, frames);
  };
  const outcome = await new ParallelDecoder({
    config: /** @type {any} */ ({ codec: 'mp4a.40.2' }),
    plan: planFor(2),
    createDecoder: /** @type {any} */ (fakeDecoderFactory({ onFlushed: (instance) => (flushed[instance] = true) })),
    createChunk,
    sink,
    backpressure: noBackpressure(),
    onProgress: () => {},
  }).run(batchesOf(packets, 300));
  assert.equal(outcome.kind, 'complete');
  assert.equal(headStillDecoding, true, 'la primera entrega llega antes de que el primer tramo termine');
  assert.deepEqual(sink.channels[0], reference[0]);
  assert.deepEqual(sink.channels[1], reference[1]);
});

test('la frontera entre tramos funde las dos versiones de la última trama', async () => {
  const packets = 250;
  let instance = 0;
  const sink = collectingSink();
  await new ParallelDecoder({
    config: /** @type {any} */ ({ codec: 'mp4a.40.2' }),
    plan: planFor(2),
    // Cada instancia suma su propio desplazamiento: 0, 0.01, 0.02…
    createDecoder: /** @type {any} */ (fakeDecoderFactory({ bias: () => 0.01 * instance++ })),
    createChunk,
    sink,
    backpressure: noBackpressure(),
    onProgress: () => {},
  }).run(batchesOf(packets, 25));
  // El tramo 0 termina en el paquete 100: su última trama pasa del desplazamiento 0 al 0.01.
  const start = 99 * FRAMES_PER_PACKET;
  const at = (/** @type {number} */ i) => sink.channels[0][start + i] - sampleOf(99, i, 0);
  assert.ok(Math.abs(at(0)) < 1e-4, 'empieza con la versión del tramo anterior');
  assert.ok(Math.abs(at(FRAMES_PER_PACKET - 1) - 0.01) < 1e-4, 'acaba con la del tramo siguiente');
  assert.ok(Math.abs(at(FRAMES_PER_PACKET / 2) - 0.005) < 1e-4, 'a mitad de camino, la media');
  const next = sink.channels[0][100 * FRAMES_PER_PACKET] - sampleOf(100, 0, 0);
  assert.ok(Math.abs(next - 0.01) < 1e-6, 'el tramo siguiente sigue con su versión');
});

test('si el navegador no da una salida por paquete, abandona el paralelo y se retoma de corrido sin huecos', async () => {
  const packets = 400;
  // Cada decodificador recién configurado se come su primera salida: contar salidas no vale.
  const behaviour = { skipFirstOutputs: 1 };
  const reference = await sequentialReference(packets, behaviour);
  const sink = collectingSink();
  const backpressure = noBackpressure();
  const parallel = new ParallelDecoder({
    config: /** @type {any} */ ({ codec: 'mp4a.40.2' }),
    plan: planFor(3),
    createDecoder: /** @type {any} */ (fakeDecoderFactory(behaviour)),
    createChunk,
    sink,
    backpressure,
    onProgress: () => {},
  });
  const outcome = await parallel.run(batchesOf(packets, 40));
  assert.equal(outcome.kind, 'fallback');
  assert.ok(outcome.emittedFrames > 0, 'el primer tramo ya se había entregado');
  await new SequentialDecoder({
    config: /** @type {any} */ ({ codec: 'mp4a.40.2' }),
    createDecoder: /** @type {any} */ (fakeDecoderFactory(behaviour)),
    createChunk,
    sink,
    backpressure,
    onProgress: () => {},
    skipFrames: outcome.emittedFrames,
  }).run(batchesOf(packets, 40));
  assert.equal(sink.channels[0].length, reference[0].length);
  assert.deepEqual(sink.channels[0], reference[0]);
});

test('el calentamiento abarca los paquetes y la duración pedidos', () => {
  const window = new PrerollWindow({ packets: 4, micros: 320_000 });
  for (let k = 0; k < 100; k++) window.push(/** @type {any} */ ({ k }), k * 20_000);
  const preroll = window.take(100 * 20_000);
  assert.equal(preroll.length, 16, '320 ms con paquetes de 20 ms');
  assert.deepEqual(/** @type {any[]} */ (preroll).map((p) => p.k), Array.from({ length: 16 }, (_, i) => 84 + i));
  const aac = new PrerollWindow({ packets: 2, micros: 0 });
  for (let k = 0; k < 10; k++) aac.push(/** @type {any} */ ({ k }), k * PACKET_MICROS);
  assert.deepEqual(/** @type {any[]} */ (aac.take(10 * PACKET_MICROS)).map((p) => p.k), [8, 9]);
});

test('el plan solo decodifica en paralelo AAC-LC y Opus, y con núcleos de sobra', () => {
  assert.equal(planDecoding('mp4a.40.2', 2).decoders, 1);
  assert.equal(planDecoding('mp4a.40.2', 8).decoders, 4);
  assert.equal(planDecoding('opus', 2).decoders, 1);
  assert.equal(planDecoding('opus', 4).decoders, 2);
  assert.equal(planDecoding('opus', 32).decoders, 4);
  assert.equal(planDecoding('mp4a.40.5', 16).decoders, 1, 'HE-AAC de corrido');
  assert.equal(planDecoding('vorbis', 16).decoders, 1);
});

test('el repartidor da un trabajo a cada worker libre y encola el resto', async () => {
  /** @type {MessageChannel[]} */
  const channels = [new MessageChannel(), new MessageChannel()];
  /** @type {number[]} */
  const encoded = [];
  let returned = 0;
  let settled = 0;
  const dispatcher = new EncodeDispatcher(
    channels.map((c) => c.port1),
    {
      onEncoded: (index) => encoded.push(index),
      onPlanesReturned: () => returned++,
      onFailure: () => assert.fail('no debería fallar'),
      onSettled: () => settled++,
    },
  );
  // Workers simulados al otro lado de cada canal.
  for (const channel of channels) {
    channel.port2.onmessage = (event) => {
      const job = event.data;
      channel.port2.postMessage({ type: 'encoded', segmentIndex: job.segmentIndex, bytes: new Uint8Array([job.segmentIndex]), planes: job.planes });
    };
  }
  for (let i = 0; i < 5; i++) {
    dispatcher.submit(/** @type {any} */ ({ type: 'encode', segmentIndex: i, frameCount: 10, planes: [new Float32Array(4)] }));
  }
  assert.equal(dispatcher.queued, 3, 'dos en curso, tres en cola');
  assert.equal(dispatcher.outstanding, 5);
  while (dispatcher.outstanding > 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual([...encoded].sort(), [0, 1, 2, 3, 4]);
  assert.equal(returned, 5);
  assert.equal(settled, 5);
  dispatcher.close();
  for (const channel of channels) channel.port2.close();
});
