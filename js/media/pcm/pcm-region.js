// @ts-check
/** @import { SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */

/** La primera lectura es pequeña para que la conversión empiece enseguida. */
const FIRST_READ_BYTES = 256 * 1024;
/**
 * Después, bloques de 2 MiB: en el navegador cada lectura es una llamada al proceso del
 * navegador (~1 ms), así que conviene pocas y grandes, pero sin pasar de unos pocos MiB en
 * memoria (el bloque que se convierte y el siguiente, que ya se está leyendo).
 */
const READ_BYTES = 2 * 1024 * 1024;

/**
 * @param {number} bytes
 * @param {number} blockAlign
 * @returns {number} `bytes` redondeado hacia abajo a bloques completos.
 */
function wholeBlocks(bytes, blockAlign) {
  return bytes - (bytes % blockAlign);
}

/**
 * Lee por partes una zona contigua de bloques de audio: frames PCM (el `data` de un WAV, el
 * `SSND` de un AIFF) o bloques de ADPCM.
 *
 * Cada lote es un trozo de bloques completos; mientras se procesa, el siguiente ya se está
 * leyendo, así que la lectura del archivo se solapa con el resto del trabajo. En memoria
 * nunca hay más de dos trozos, dure lo que dure el audio. Si la zona termina (o el archivo
 * se corta) a mitad de un bloque, ese resto se entrega solo si `keepTail`: un bloque de
 * ADPCM incompleto aún da muestras; medio frame de PCM, no.
 * @param {ByteSource} reader
 * @param {number} start  Byte del primer bloque.
 * @param {number} length  Bytes de la zona.
 * @param {number} blockAlign  Bytes de un bloque.
 * @param {boolean} [keepTail]
 * @returns {AsyncGenerator<SampleBatch, void, void>}
 */
export async function* readPcmRegion(reader, start, length, blockAlign, keepTail = false) {
  const end = start + length;
  let position = start;
  let size = Math.min(Math.max(blockAlign, wholeBlocks(FIRST_READ_BYTES, blockAlign)), end - position);
  /** @type {Promise<Uint8Array<ArrayBuffer>> | null} */
  let pending = size > 0 ? reader.read(position, size) : null;
  const step = Math.max(blockAlign, wholeBlocks(READ_BYTES, blockAlign));
  while (pending !== null) {
    const data = await pending;
    const readEnd = position + data.length;
    const complete = data.length === size;
    const nextSize = Math.min(step, end - readEnd);
    pending = complete && nextSize > 0 ? reader.read(readEnd, nextSize) : null;
    // Si el consumidor abandona antes de esperarla, que su fallo no quede sin atender.
    pending?.catch(() => {});
    // Todas las lecturas salvo la última abarcan bloques completos.
    const usable = keepTail && pending === null ? data.length : wholeBlocks(data.length, blockAlign);
    if (usable > 0) {
      yield { data, offsets: [0], sizes: [usable], timestamps: [0], bytePosition: readEnd };
    }
    position = readEnd;
    size = nextSize;
  }
}
