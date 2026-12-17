// @ts-check
import { MAX_WRITE_FRAMES } from '../segmenter.js';
/** @import { SampleBatch } from '../../media/audio-track.js' */
/** @import { BlockCodec } from '../../media/block-codec.js' */
/** @import { Backpressure, PcmSink } from './decoding-types.js' */

/**
 * @typedef {object} BlockDecoderOptions
 * @property {BlockCodec} codec
 * @property {number} sampleRate
 * @property {number} channels
 * @property {PcmSink} sink
 * @property {Backpressure} backpressure
 * @property {(bytePosition: number) => void} onProgress
 */

/**
 * Decodificación de los formatos por bloques que no necesitan WebCodecs: PCM (cada bloque
 * es un frame y basta convertir los bytes a flotante) y ADPCM (cada bloque, cientos de
 * frames).
 *
 * Los lotes llegan del demultiplexor como bytes de bloques completos (un trozo de un WAV,
 * de un fragmento de un MOV, un bloque de Matroska). Cada trozo se decodifica por tandas de
 * hasta MAX_WRITE_FRAMES frames directamente en los planos del segmento de destino
 * (`writable` + `commit`), sin búferes intermedios, y tras cada tanda se respeta la
 * contrapresión de los codificadores. Así la memoria no depende de la duración: una hora de
 * audio se procesa con unos pocos MiB.
 *
 * Si el último trozo del archivo termina a mitad de un bloque, ese resto se decodifica
 * aparte (un bloque de ADPCM incompleto aún da muestras; medio frame de PCM, no).
 */
export class BlockDecoder {
  /** @param {BlockDecoderOptions} options */
  constructor(options) {
    /** @private @readonly */
    this.options = options;
    /** @private @type {Float32Array[]} Planos para el bloque incompleto del final. */
    this.tailPlanes = [];
  }

  /**
   * @param {AsyncIterable<SampleBatch>} batches
   * @returns {Promise<void>}
   */
  async run(batches) {
    const { codec, sink, backpressure, onProgress } = this.options;
    const { blockAlign, framesPerBlock } = codec;
    // Bloques por tanda: los que quepan en MAX_WRITE_FRAMES (al menos uno, aunque sea mayor).
    const blocksPerWrite = Math.max(1, Math.floor(MAX_WRITE_FRAMES / framesPerBlock));
    for await (const batch of batches) {
      for (let piece = 0; piece < batch.sizes.length; piece++) {
        const start = batch.offsets[piece];
        const size = batch.sizes[piece];
        const blocks = Math.floor(size / blockAlign);
        for (let done = 0; done < blocks; ) {
          const count = Math.min(blocksPerWrite, blocks - done);
          const frames = count * framesPerBlock;
          this.ensureStarted();
          codec.decodeBlocks(batch.data, start + done * blockAlign, count, sink.writable(frames));
          sink.commit(frames);
          done += count;
          while (backpressure.saturated()) {
            await backpressure.pulse.wait();
          }
        }
        const rest = size - blocks * blockAlign;
        if (rest > 0) this.decodeTail(batch.data, start + blocks * blockAlign, rest);
      }
      onProgress(batch.bytePosition);
    }
  }

  /**
   * Un bloque incompleto (el final de un archivo cortado): se decodifica en planos propios y
   * se copian los frames que dé.
   * @private
   * @param {Uint8Array} bytes
   * @param {number} offset
   * @param {number} length
   */
  decodeTail(bytes, offset, length) {
    const { codec, channels, sink } = this.options;
    if (this.tailPlanes.length === 0) {
      this.tailPlanes = Array.from({ length: channels }, () => new Float32Array(codec.framesPerBlock));
    }
    const frames = codec.decodeTail(bytes, offset, length, this.tailPlanes);
    if (frames === 0) return;
    this.ensureStarted();
    sink.push(this.tailPlanes, frames);
  }

  /** @private */
  ensureStarted() {
    const { sink, sampleRate, channels } = this.options;
    if (!sink.started) sink.begin(sampleRate, channels);
  }
}
