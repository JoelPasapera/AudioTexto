// @ts-check
import { RingQueue } from '../shared/ring-queue.js';
import { transferables } from '../shared/transfer.js';
/** @import { EncodeEvent, EncodeJob, EncoderEngine } from '../workers/protocol.js' */

/**
 * @typedef {object} DispatcherListener
 * @property {(segmentIndex: number, bytes: Uint8Array<ArrayBuffer>, frameCount: number, engine: EncoderEngine) => void} onEncoded
 *   Un segmento terminó de codificarse (llegan en cualquier orden).
 * @property {(planes: Float32Array[]) => void} onPlanesReturned  Búferes de PCM que vuelven para reutilizarse.
 * @property {(detail: string) => void} onFailure  Un worker no pudo codificar su segmento.
 * @property {() => void} onSettled  Tras cada trabajo terminado: hay un hueco más en la cola.
 */

/**
 * Reparte segmentos de PCM entre workers de codificación a los que habla por MessagePort.
 *
 * Vive en el worker de decodificación: el PCM va de ahí a los codificadores sin pasar por
 * el hilo principal. Cola FIFO; cada worker tiene a lo sumo un trabajo, así que el primero
 * que queda libre recibe el siguiente. Los búferes viajan transferidos en los dos sentidos.
 */
export class EncodeDispatcher {
  /**
   * @param {ReadonlyArray<MessagePort>} ports  Uno por worker de codificación.
   * @param {DispatcherListener} listener
   */
  constructor(ports, listener) {
    if (ports.length === 0) throw new RangeError('Se necesita al menos un worker de codificación.');
    /** @private @readonly */
    this.ports = ports;
    /** @private @readonly */
    this.listener = listener;
    /** @private @type {MessagePort[]} */
    this.idle = [...ports];
    /** @private @type {RingQueue<EncodeJob>} */
    this.queue = new RingQueue();
    /** @private Frames de cada segmento en curso, por índice (para informar del avance). */
    this.frameCounts = new Map();
    /** @private */
    this.running = 0;
    for (const port of ports) {
      port.onmessage = (/** @type {MessageEvent<EncodeEvent>} */ event) => this.settle(port, event.data);
    }
  }

  /** Workers de codificación disponibles. */
  get size() {
    return this.ports.length;
  }

  /** Trabajos esperando un worker libre. */
  get queued() {
    return this.queue.size;
  }

  /** Trabajos en cola o en curso. */
  get outstanding() {
    return this.queue.size + this.running;
  }

  /** @param {EncodeJob} job */
  submit(job) {
    this.queue.push(job);
    this.pump();
  }

  /** Deja de escuchar y cierra los canales (al terminar o abandonar la conversión). */
  close() {
    for (const port of this.ports) {
      port.onmessage = null;
      port.close();
    }
  }

  /** @private */
  pump() {
    while (this.queue.size > 0 && this.idle.length > 0) {
      const port = /** @type {MessagePort} */ (this.idle.pop());
      const job = /** @type {EncodeJob} */ (this.queue.shift());
      this.frameCounts.set(job.segmentIndex, job.frameCount);
      this.running++;
      port.postMessage(job, transferables(job.planes));
    }
  }

  /**
   * @private
   * @param {MessagePort} port
   * @param {EncodeEvent} message
   */
  settle(port, message) {
    this.running--;
    this.idle.push(port);
    const frameCount = this.frameCounts.get(message.segmentIndex) ?? 0;
    this.frameCounts.delete(message.segmentIndex);
    this.listener.onPlanesReturned(message.planes);
    if (message.type === 'encoded') {
      this.listener.onEncoded(message.segmentIndex, message.bytes, frameCount, message.engine);
    } else {
      this.listener.onFailure(message.detail);
    }
    this.pump();
    this.listener.onSettled();
  }
}
