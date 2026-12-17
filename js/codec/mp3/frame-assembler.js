// @ts-check
/** @import { ByteSink } from './byte-sink.js' */

/** Frames pendientes como máximo: el depósito (≤ 511 bytes) nunca abarca tantos. */
const QUEUE_CAPACITY = 32;

/** Frame más grande posible: 320 kbps a 32 kHz con byte de relleno. */
const MAX_FRAME_BYTES = 1441;

/**
 * Ensamblador de frames con depósito de bits.
 *
 * En Layer III los datos principales forman un flujo continuo repartido entre las
 * "ranuras" de los frames (lo que queda tras cabecera e información lateral). Un frame
 * puede empezar sus datos en ranuras de frames anteriores que quedaron sin usar: ese
 * espacio es el depósito y `main_data_begin` dice cuántos bytes hacia atrás empiezan.
 *
 * Por eso un frame no puede emitirse hasta que su ranura está completa. Esta clase guarda
 * los frames pendientes en una cola circular de búferes reutilizados, vierte el flujo de
 * datos principales en sus ranuras y emite cada frame en cuanto se llena. El relleno
 * (stuffing) son ceros: cada ranura se pone a cero al entrar en la cola.
 */
export class FrameAssembler {
  /** @param {ByteSink} sink */
  constructor(sink) {
    /** @private */
    this.sink = sink;
    /** @private */
    this.buffers = Array.from({ length: QUEUE_CAPACITY }, () => new Uint8Array(MAX_FRAME_BYTES));
    /** @private */
    this.frameSize = new Int32Array(QUEUE_CAPACITY);
    /** @private Desplazamiento de la ranura dentro del frame (cabecera + info lateral). */
    this.slotOffset = new Int32Array(QUEUE_CAPACITY);
    /** @private Posición absoluta del inicio de la ranura en el flujo de datos principales. */
    this.slotStart = new Float64Array(QUEUE_CAPACITY);
    /** @private */
    this.head = 0;
    /** @private */
    this.count = 0;
    /** @private Bytes del flujo ya ocupados (datos o relleno). */
    this.streamPos = 0;
    /** @private Fin absoluto de la última ranura en cola. */
    this.capacityEnd = 0;
  }

  reset() {
    this.head = 0;
    this.count = 0;
    this.streamPos = 0;
    this.capacityEnd = 0;
  }

  /** Bytes libres en ranuras pendientes: el depósito disponible para el próximo frame. */
  get reservoirBytes() {
    return this.capacityEnd - this.streamPos;
  }

  /**
   * Rellena con ceros lo que exceda `maxBytes` para respetar el límite del depósito.
   * @param {number} maxBytes
   */
  limitReservoir(maxBytes) {
    const excess = this.reservoirBytes - maxBytes;
    if (excess > 0) this.streamPos += excess;
  }

  /**
   * Encola un frame con su cabecera e información lateral ya escritas.
   * @param {Uint8Array} head
   * @param {number} headLength
   * @param {number} frameSize  Tamaño total del frame en bytes.
   */
  pushFrame(head, headLength, frameSize) {
    if (this.count === QUEUE_CAPACITY) throw new Error('Cola de frames llena: el depósito de bits está mal acotado.');
    const idx = (this.head + this.count) % QUEUE_CAPACITY;
    const buf = this.buffers[idx];
    for (let i = 0; i < headLength; i++) buf[i] = head[i];
    buf.fill(0, headLength, frameSize);
    this.frameSize[idx] = frameSize;
    this.slotOffset[idx] = headLength;
    this.slotStart[idx] = this.capacityEnd;
    this.capacityEnd += frameSize - headLength;
    this.count++;
  }

  /**
   * Vierte datos principales en las ranuras pendientes, a partir de la posición actual.
   * @param {Uint8Array} data
   * @param {number} length
   */
  writeMainData(data, length) {
    if (this.streamPos + length > this.capacityEnd) {
      throw new Error('Los datos principales exceden el espacio disponible del frame.');
    }
    let written = 0;
    let rel = 0;
    while (written < length) {
      const idx = (this.head + rel) % QUEUE_CAPACITY;
      const slotLength = this.frameSize[idx] - this.slotOffset[idx];
      const within = this.streamPos - this.slotStart[idx];
      if (within >= slotLength) {
        rel++;
        continue;
      }
      const n = Math.min(slotLength - within, length - written);
      const target = this.buffers[idx];
      const base = this.slotOffset[idx] + within - written;
      for (let i = written, end = written + n; i < end; i++) target[base + i] = data[i];
      written += n;
      this.streamPos += n;
    }
  }

  /** Emite, en orden, los frames cuya ranura ya está completa. */
  emitCompleted() {
    while (this.count > 0) {
      const idx = this.head;
      const end = this.slotStart[idx] + (this.frameSize[idx] - this.slotOffset[idx]);
      if (end > this.streamPos) break;
      this.sink.append(this.buffers[idx], 0, this.frameSize[idx]);
      this.head = (this.head + 1) % QUEUE_CAPACITY;
      this.count--;
    }
  }

  /** Cierra el flujo: completa con relleno las ranuras pendientes y emite todo. */
  finish() {
    this.streamPos = this.capacityEnd;
    this.emitCompleted();
  }
}
