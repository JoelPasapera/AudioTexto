import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TranscriptionController } from '../js/app/transcription-controller.js';
import { TranscriptionError } from '../js/shared/transcription-error.js';
import { languageById } from '../js/transcription/languages.js';
import { PlaybackTrack } from '../js/transcription/playback-track.js';
import { RecognitionSession } from '../js/transcription/recognition-session.js';
import { SpeechEngine } from '../js/transcription/speech-engine.js';
import { Transcript } from '../js/transcription/transcript.js';

/** Reconocedor simulado: se controla a mano desde la prueba. */
class FakeRecognition {
  /** @type {FakeRecognition[]} */
  static instances = [];
  constructor() {
    this.lang = '';
    this.continuous = false;
    this.interimResults = false;
    this.maxAlternatives = 1;
    this.processLocally = false;
    /** @type {any} */ this.onresult = null;
    /** @type {any} */ this.onerror = null;
    /** @type {any} */ this.onend = null;
    /** @type {any} */ this.track = null;
    FakeRecognition.instances.push(this);
  }
  /** @param {any} track */
  start(track) {
    if (!this.processLocally) throw new Error('la sesión debía ser local');
    this.track = track;
  }
  stop() {
    setTimeout(() => this.onend?.(), 1);
  }
  abort() {
    setTimeout(() => this.onend?.(), 1);
  }
  /** @param {Array<[string, boolean]>} results */
  emit(results) {
    const list = results.map(([text, isFinal]) => Object.assign([{ transcript: text }], { isFinal }));
    this.onresult?.({ resultIndex: 0, results: list });
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {{ position: number }} clock */
function newSession(clock, segments, interims, create = () => new FakeRecognition()) {
  return new RecognitionSession({
    create: /** @type {any} */ (create),
    locale: 'es-ES',
    track: /** @type {any} */ ({ id: 'pista' }),
    clock: () => clock.position,
    onSegment: (s) => segments.push(s),
    onInterim: (t) => interims.push(t),
  });
}

test('la transcripción abre párrafos tras pausas largas y formatea marcas de tiempo', () => {
  const t = new Transcript();
  t.add({ start: 0.2, end: 1.8, text: 'hola a todos' });
  t.add({ start: 2.0, end: 3.5, text: 'esto es una prueba' });
  t.add({ start: 8.0, end: 9.0, text: 'otro párrafo' });
  assert.equal(t.toText(), 'Hola a todos esto es una prueba\n\nOtro párrafo');
  assert.equal(t.toTimestampedText(), '[0:00] Hola a todos\n[0:02] Esto es una prueba\n[0:08] Otro párrafo');
  assert.equal(new Transcript().isEmpty, true);
});

test('la sesión exige reconocimiento local, convierte resultados en fragmentos y reabre al cerrarse', async () => {
  FakeRecognition.instances = [];
  const clock = { position: 0 };
  /** @type {any[]} */ const segments = [];
  /** @type {string[]} */ const interims = [];
  const session = newSession(clock, segments, interims);
  const done = session.run();
  const first = FakeRecognition.instances[0];
  assert.equal(first.processLocally, true);
  assert.equal(first.continuous && first.interimResults, true);
  clock.position = 1.0;
  first.emit([['hola mun', false]]);
  clock.position = 2.0;
  first.emit([['hola mundo', true]]);
  assert.deepEqual(segments, [{ start: 0.5, end: 1.5, text: 'hola mundo' }]);
  assert.deepEqual(interims, ['hola mun', '']);
  first.onerror?.({ error: 'no-speech' });
  first.onend?.();
  await wait(100);
  assert.equal(FakeRecognition.instances.length, 2, 'se reabrió sobre la misma pista');
  assert.equal(FakeRecognition.instances[1].track.id, 'pista');
  session.finish();
  await done;
});

test('un error que impide seguir termina la sesión con un código claro', async () => {
  FakeRecognition.instances = [];
  const session = newSession({ position: 0 }, [], []);
  const done = session.run();
  FakeRecognition.instances[0].onerror?.({ error: 'not-allowed' });
  await assert.rejects(done, (error) => error instanceof TranscriptionError && error.code === 'not-allowed');
});

test('si el motor se cierra en bucle, la sesión se rinde en vez de girar sin fin', async () => {
  class Closing extends FakeRecognition {
    /** @param {any} track */
    start(track) {
      super.start(track);
      setTimeout(() => this.onend?.(), 1);
    }
  }
  const session = newSession({ position: 0 }, [], [], () => new Closing());
  await assert.rejects(session.run(), (error) => error instanceof TranscriptionError && error.code === 'recognition-failed');
});

test('el motor elige el primer locale con reconocimiento local y descarta la nube', async () => {
  const calls = [];
  class Local extends FakeRecognition {
    /** @param {{ langs: string[], processLocally: boolean }} o */
    static async available(o) {
      calls.push(o);
      return o.langs[0] === 'es-US' ? 'downloadable' : 'unavailable';
    }
    static async install() {
      return true;
    }
  }
  const engine = new SpeechEngine(/** @type {any} */ (Local));
  assert.deepEqual(await engine.resolve(['es-ES', 'es-US', 'es']), { locale: 'es-US', availability: 'downloadable' });
  assert.ok(calls.every((c) => c.processLocally === true));
  assert.equal(await engine.install('es-US'), true);
  assert.equal(await engine.resolve(['de-DE']), null);

  const scope = /** @type {any} */ (globalThis);
  scope.webkitSpeechRecognition = class Cloud {};
  assert.equal(SpeechEngine.fromGlobal().supported, false, 'sin processLocally no se usa');
  scope.webkitSpeechRecognition = Local;
  Local.prototype.processLocally = false;
  assert.equal(SpeechEngine.fromGlobal().supported, true);
  delete scope.webkitSpeechRecognition;
});

test('los idiomas tienen locales de respaldo y el español es el predeterminado', () => {
  assert.equal(languageById('xx').id, 'es');
  assert.ok(languageById('es').locales.includes('es-ES'));
});

/**
 * Elemento multimedia simulado: carga los metadatos al recibir la fuente y, al reproducir,
 * avanza el tiempo diez veces más deprisa que el reloj.
 */
class FakeMedia extends EventTarget {
  /** @param {{ duration?: number, failOnLoad?: boolean, failOnPlay?: boolean }} [options] */
  constructor(options = {}) {
    super();
    this.options = { duration: 0.4, failOnLoad: false, failOnPlay: false, ...options };
    this.preload = '';
    this.readyState = 0;
    this.duration = NaN;
    this.currentTime = 0;
    /** @type {{ code: number, message: string } | null} */
    this.error = null;
    /** @type {any} */ this.onended = null;
    /** @type {any} */ this.onerror = null;
    this.source = '';
    /** @type {string[]} */
    this.calls = [];
    /** @type {ReturnType<typeof setInterval> | undefined} */
    this.clock = undefined;
  }
  get src() {
    return this.source;
  }
  set src(url) {
    this.source = url;
    this.calls.push('src');
    setTimeout(() => {
      if (this.options.failOnLoad) {
        this.error = { code: 4, message: 'formato no soportado' };
        this.onerror?.();
        return;
      }
      this.readyState = 1;
      this.duration = this.options.duration;
      this.dispatchEvent(new Event('loadedmetadata'));
    }, 2);
  }
  play() {
    this.calls.push('play');
    if (this.options.failOnPlay) return Promise.reject(new Error('reproducción bloqueada'));
    this.clock = setInterval(() => {
      this.currentTime = Math.min(this.duration, this.currentTime + 0.05);
      if (this.currentTime >= this.duration) {
        clearInterval(this.clock);
        this.onended?.();
      }
    }, 5);
    return Promise.resolve();
  }
  pause() {
    this.calls.push('pause');
    clearInterval(this.clock);
  }
  /** @param {string} name */
  removeAttribute(name) {
    this.calls.push(`remove:${name}`);
    if (name === 'src') this.source = '';
  }
  load() {
    this.calls.push('load');
  }
}

/** Contexto de Web Audio simulado: registra conexiones y cierres. */
function fakeContext() {
  const track = { kind: 'audio', stopped: false, stop() { this.stopped = true; } };
  const destination = { name: 'altavoces' };
  const stream = { name: 'pista', stream: { getAudioTracks: () => [track] } };
  const source = {
    /** @type {any[]} */ connections: [],
    disconnected: false,
    /** @param {any} node */ connect(node) { this.connections.push(node); },
    disconnect() { this.disconnected = true; },
  };
  return {
    track, destination, stream, source, closed: false,
    createMediaElementSource: () => source,
    createMediaStreamDestination: () => stream,
    async resume() {},
    async close() { this.closed = true; },
  };
}

/** Sigue las URL de objeto creadas y revocadas durante una prueba. */
function trackUrls() {
  const created = new Set();
  const create = URL.createObjectURL;
  const revoke = URL.revokeObjectURL;
  URL.createObjectURL = (/** @type {Blob} */ blob) => {
    const url = create(blob);
    created.add(url);
    return url;
  };
  URL.revokeObjectURL = (/** @type {string} */ url) => {
    created.delete(url);
    revoke(url);
  };
  return { live: () => created.size, restore: () => Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }) };
}

test('la pista reproduce desde un elemento multimedia, sin decodificar el audio entero, y lo libera todo', async () => {
  const urls = trackUrls();
  try {
    for (const audible of [false, true]) {
      const context = fakeContext();
      const media = new FakeMedia();
      const track = new PlaybackTrack(/** @type {any} */ (context), /** @type {any} */ (media), new Blob([new Uint8Array(8)]), audible);
      assert.equal(track.track, context.track);
      assert.deepEqual(context.source.connections, audible ? [context.stream, context.destination] : [context.stream]);
      assert.equal(track.duration, 0, 'sin metadatos, duración 0');
      await track.ready();
      assert.equal(track.duration, 0.4);
      track.play();
      assert.ok(!media.calls.includes('play'), 'espera el margen antes de sonar');
      await track.ended;
      assert.equal(track.position, 0.4);
      assert.equal(track.failure, null);
      track.close();
      assert.ok(context.track.stopped && context.source.disconnected, 'pista y nodo liberados');
      assert.deepEqual(media.calls.slice(-3), ['pause', 'remove:src', 'load'], 'el elemento suelta el audio');
      assert.equal(media.onended, null);
      assert.equal(urls.live(), 0, 'URL revocada');
    }
    // Detenerla durante el margen: no llega a sonar.
    const media = new FakeMedia();
    const early = new PlaybackTrack(/** @type {any} */ (fakeContext()), /** @type {any} */ (media), new Blob([]), false);
    await early.ready();
    early.play();
    early.stop();
    await early.ended;
    await wait(300);
    assert.ok(!media.calls.includes('play'));
    early.close();
  } finally {
    urls.restore();
  }
});

test('si el elemento no puede leer o reproducir el audio, la pista lo dice', async () => {
  const urls = trackUrls();
  try {
    const broken = new PlaybackTrack(/** @type {any} */ (fakeContext()), /** @type {any} */ (new FakeMedia({ failOnLoad: true })), new Blob([]), false);
    await assert.rejects(broken.ready(), /formato no soportado \(código 4\)/);
    broken.close();
    const blocked = new PlaybackTrack(/** @type {any} */ (fakeContext()), /** @type {any} */ (new FakeMedia({ failOnPlay: true })), new Blob([]), false);
    await blocked.ready();
    blocked.play();
    await blocked.ended;
    assert.equal(blocked.failure?.message, 'reproducción bloqueada');
    blocked.close();
    assert.equal(urls.live(), 0);
  } finally {
    urls.restore();
  }
});

/** Motor con reconocimiento local ya instalado que devuelve una frase por pista abierta. */
function localEngine() {
  class Local extends FakeRecognition {
    static async available() {
      return 'available';
    }
    static async install() {
      return true;
    }
    /** @param {any} track */
    start(track) {
      super.start(track);
      setTimeout(() => this.emit([['hola mundo', true]]), 20);
    }
  }
  return new SpeechEngine(/** @type {any} */ (Local));
}

test('el controlador transcribe en streaming: prepara, escucha y libera el contexto', async () => {
  const urls = trackUrls();
  try {
    const context = fakeContext();
    const media = new FakeMedia({ duration: 0.3 });
    const controller = new TranscriptionController(localEngine(), () => /** @type {any} */ (context), () => /** @type {any} */ (media));
    /** @type {string[]} */
    const phases = [];
    /** @type {number[]} */
    const positions = [];
    const transcript = await controller.transcribe(new Blob([new Uint8Array(16)]), { languageId: 'es', audible: false }, {
      onPhase: (phase) => phases.push(phase),
      onProgress: (position) => positions.push(position),
      onSegment: () => {},
      onInterim: () => {},
    });
    assert.deepEqual(phases, ['checking', 'preparing', 'listening']);
    assert.equal(transcript.toText(), 'Hola mundo');
    assert.equal(positions.at(-1), 0.3, 'el avance final llega al total');
    assert.ok(context.closed && context.track.stopped, 'contexto y pista cerrados');
    assert.equal(urls.live(), 0);
    assert.equal(controller.busy, false);
  } finally {
    urls.restore();
  }
});

test('el controlador informa de un audio que no se puede preparar y libera lo abierto', async () => {
  const urls = trackUrls();
  try {
    const context = fakeContext();
    const controller = new TranscriptionController(localEngine(), () => /** @type {any} */ (context), () => /** @type {any} */ (new FakeMedia({ failOnLoad: true })));
    const observer = { onPhase: () => {}, onProgress: () => {}, onSegment: () => {}, onInterim: () => {} };
    await assert.rejects(
      controller.transcribe(new Blob([]), { languageId: 'es', audible: false }, observer),
      (error) => error instanceof TranscriptionError && error.code === 'decode-failed',
    );
    assert.ok(context.closed);
    assert.equal(urls.live(), 0);
  } finally {
    urls.restore();
  }
});
