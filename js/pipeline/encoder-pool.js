// @ts-check
import { RingQueue } from '../shared/ring-queue.js';
import { transferables } from '../shared/transfer.js';
/** @import { EncodeEvent, EncodeJob, EncodedEvent, EncoderRequest } from '../workers/protocol.js' */

/**
 * @typedef {object} PendingJob
 * @property {EncodeJob} job
 * @property {(result: EncodedEvent) => void} resolve
 * @property {(error: Error) => void} reject
 */

/**
 * Pool de workers de codificación con cola FIFO, que dura entre conversiones.
 *
 * Crea los workers de forma perezosa hasta `size` (o por adelantado con `warm`) y reparte
 * los trabajos al primero libre. Los resultados llegan en cualquier orden; quien los recibe
 * los recoloca por índice. Los workers libres se conservan para la siguiente conversión
 * hasta que se llama a `release`.
 *
 * En una conversión normal el pool no reparte nada: presta sus workers (`lend`) al worker de
 * decodificación, que les habla directamente por un MessagePort cada uno, y los recupera al
 * terminar (`reclaim`). `submit` queda para el camino de respaldo con Web Audio.
 */
export class EncoderPool {
  /**
   * @param {() => Worker} createWorker
   * @param {number} size
   */
  constructor(createWorker, size) {
    /** @private */
    this.createWorker = createWorker;
    /** @readonly */
    this.size = Math.max(1, size);
    /** @private @type {Worker[]} */
    this.workers = [];
    /** @private @type {Worker[]} */
    this.idle = [];
    /** @private @type {RingQueue<PendingJob>} */
    this.queue = new RingQueue();
    /** @private @type {Map<Worker, PendingJob>} */
    this.running = new Map();
    /** @private @type {Worker[]} Prestados a una conversión. */
    this.lent = [];
    /** @private @type {((detail: string) => void) | null} */
    this.onLentFailure = null;
  }

  /** Trabajos esperando un worker libre. */
  get queued() {
    return this.queue.size;
  }

  /** Trabajos en curso o en cola. */
  get outstanding() {
    return this.queue.size + this.running.size;
  }

  /**
   * @param {EncodeJob} job
   * @returns {Promise<EncodedEvent>}
   */
  submit(job) {
    return new Promise((resolve, reject) => {
      this.queue.push({ job, resolve, reject });
      this.pump();
    });
  }

  /**
   * Arranca workers libres por adelantado, hasta `count` en total.
   * @param {number} count
   */
  warm(count) {
    while (this.workers.length < Math.min(count, this.size)) {
      const worker = this.spawn();
      if (worker === null) break;
      this.idle.push(worker);
    }
  }

  /**
   * Presta todos los workers (arrancando los que falten) con un canal directo cada uno.
   * @param {(detail: string) => void} onFailure  Si un worker prestado falla sin responder.
   * @returns {MessagePort[]} El otro extremo de cada canal, para el worker de decodificación.
   */
  lend(onFailure) {
    if (this.lent.length > 0) throw new Error('Los workers ya están prestados.');
    this.warm(this.size);
    /** @type {MessagePort[]} */
    const ports = [];
    for (const worker of this.idle) {
      const channel = new MessageChannel();
      /** @type {EncoderRequest} */
      const connect = { type: 'connect', port: channel.port2 };
      worker.postMessage(connect, [channel.port2]);
      ports.push(channel.port1);
    }
    this.lent = this.idle;
    this.idle = [];
    this.onLentFailure = onFailure;
    return ports;
  }

  /**
   * Recupera los workers prestados.
   * @param {boolean} interrupted  Si la conversión se abandonó: los que sigan ocupados se
   *   detienen al instante (su trabajo ya no sirve) y se arrancarán otros cuando hagan falta.
   */
  reclaim(interrupted) {
    for (const worker of this.lent) {
      if (interrupted) {
        this.discard(worker);
      } else {
        /** @type {EncoderRequest} */
        const disconnect = { type: 'disconnect' };
        worker.postMessage(disconnect);
        this.idle.push(worker);
      }
    }
    this.lent = [];
    this.onLentFailure = null;
  }

  /**
   * Rechaza lo pendiente y detiene al instante los workers ocupados (su trabajo ya no sirve);
   * los libres se conservan.
   */
  cancel() {
    const error = new Error('Codificación cancelada.');
    for (const pending of this.queue.drain()) pending.reject(error);
    for (const [worker, pending] of this.running) {
      pending.reject(error);
      this.discard(worker);
    }
    this.running.clear();
  }

  /** Termina los workers libres para devolver su memoria. */
  release() {
    for (const worker of this.idle) this.discard(worker);
    this.idle = [];
  }

  /** @private */
  pump() {
    while (this.queue.size > 0) {
      const worker = this.idle.pop() ?? this.spawn();
      if (worker === null) return;
      const pending = /** @type {PendingJob} */ (this.queue.shift());
      this.running.set(worker, pending);
      worker.postMessage(pending.job, transferables(pending.job.planes));
    }
  }

  /**
   * @private
   * @returns {Worker | null}
   */
  spawn() {
    if (this.workers.length >= this.size) return null;
    const worker = this.createWorker();
    worker.onmessage = (/** @type {MessageEvent<EncodeEvent>} */ event) => this.settle(worker, event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      const detail = event.message || 'Error en el worker de codificación.';
      const pending = this.running.get(worker);
      this.running.delete(worker);
      this.idle = this.idle.filter((w) => w !== worker);
      if (this.lent.includes(worker)) {
        this.lent = this.lent.filter((w) => w !== worker);
        this.onLentFailure?.(detail);
      }
      this.discard(worker);
      pending?.reject(new Error(detail));
    };
    this.workers.push(worker);
    return worker;
  }

  /**
   * Termina un worker y lo saca del pool.
   * @private
   * @param {Worker} worker
   */
  discard(worker) {
    worker.terminate();
    this.workers = this.workers.filter((w) => w !== worker);
  }

  /**
   * @private
   * @param {Worker} worker
   * @param {EncodeEvent} message
   */
  settle(worker, message) {
    const pending = this.running.get(worker);
    if (pending === undefined) return;
    this.running.delete(worker);
    this.idle.push(worker);
    if (message.type === 'encoded') pending.resolve(message);
    else pending.reject(new Error(message.detail));
    this.pump();
  }
}
