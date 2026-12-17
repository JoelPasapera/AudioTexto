// @ts-check
import { SequentialReader } from '../sequential-reader.js';
/** @import { SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */

/**
 * Recorrido por lotes de un flujo de frames que declaran su propio tamaño (MP3, AAC ADTS).
 *
 * @typedef {object} FrameSlice
 * @property {number} bytes  Bytes del frame completo (lo que se avanza).
 * @property {number} payloadOffset  Dónde empieza, dentro del frame, lo que se entrega.
 * @property {number} payloadBytes  Bytes que se entregan al decodificador.
 *
 * @callback FrameParser  El frame que empieza en `at`, o null si ahí no hay uno válido.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @returns {FrameSlice | null}
 *
 * @callback Resync  Primera posición desde `from` donde vuelve a haber frames, o -1.
 * @param {Uint8Array} bytes
 * @param {number} from
 * @param {boolean} endsFile  Si `bytes` llega hasta el final del archivo.
 * @returns {number}
 *
 * @typedef {object} FramedStreamOptions
 * @property {ByteSource} source
 * @property {number} start  Posición del primer frame.
 * @property {FrameParser} parse
 * @property {Resync} resync
 * @property {number} frameMicros  Duración de cada frame, para las marcas de tiempo.
 * @property {number} maxFrameBytes  Tamaño máximo posible de un frame.
 */

/** Bytes de frames que se juntan en cada lote. */
const BATCH_BYTES = 256 * 1024;
const EMPTY = new Uint8Array(0);

/**
 * Entrega los frames en lotes de unos 256 KiB, leyendo el archivo con una ventana deslizante
 * (la lectura de la siguiente se pide mientras se procesa la actual). Si aparece algo que no
 * es un frame (basura, una etiqueta ID3v1 o APE al final, un corte), busca dónde vuelven a
 * empezar los frames y sigue; un frame truncado al final del archivo se descarta.
 * @param {FramedStreamOptions} options
 * @returns {AsyncGenerator<SampleBatch, void, void>}
 */
export async function* readFramedStream(options) {
  const { source, parse, resync, frameMicros, maxFrameBytes } = options;
  const reader = new SequentialReader(source);
  reader.position = options.start;
  let frameIndex = 0;
  while (!reader.atEnd) {
    const available = await reader.ensure(BATCH_BYTES + maxFrameBytes);
    if (available === 0) break;
    const endsFile = reader.position + available >= reader.size;
    const bytes = reader.view(available);
    /** @type {SampleBatch} */
    const batch = { data: EMPTY, offsets: [], sizes: [], timestamps: [], bytePosition: 0 };
    let used = 0;
    while (used < BATCH_BYTES) {
      const frame = parse(bytes, used);
      if (frame === null || used + frame.bytes > available) break;
      batch.offsets.push(used + frame.payloadOffset);
      batch.sizes.push(frame.payloadBytes);
      batch.timestamps.push(Math.round(frameIndex * frameMicros));
      frameIndex++;
      used += frame.bytes;
    }
    if (used > 0) {
      // Copia propia: la vista deja de valer en cuanto la ventana se mueve.
      batch.data = await reader.take(used);
      batch.bytePosition = reader.position;
      yield batch;
      continue;
    }
    // En la posición actual no hay un frame completo.
    if (endsFile && parse(bytes, 0) !== null) break; // el último frame está truncado
    const next = resync(bytes, 1, endsFile);
    if (next > 0) {
      reader.skip(next);
    } else if (endsFile) {
      break;
    } else {
      // Nada en esta ventana: se salta casi entera (una cabecera puede quedar a caballo).
      reader.skip(Math.max(1, available - 8));
    }
  }
}
