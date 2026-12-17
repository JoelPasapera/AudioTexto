// @ts-check
import { fourccAt } from '../pcm/chunk-reading.js';
import { SequentialReader } from '../sequential-reader.js';
/** @import { AudioDemuxer, AudioTrackInfo, SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */

/** Bytes de frames que se juntan en cada lote. */
const BATCH_BYTES = 256 * 1024;
/**
 * Tamaño máximo de frame si STREAMINFO no lo dice: el peor caso del formato (65 535
 * muestras × 8 canales × 4 bytes, sin comprimir) cabe de sobra.
 */
const DEFAULT_MAX_FRAME_BYTES = 2304 * 1024;
/** Bloques de metadatos que se recorren como mucho. */
const MAX_METADATA_BLOCKS = 1024;
const EMPTY = new Uint8Array(0);

/**
 * @typedef {object} StreamInfo
 * @property {number} blockSize  Tamaño de bloque nominal (el máximo).
 * @property {number} minFrameBytes  0 si no se sabe.
 * @property {number} maxFrameBytes  0 si no se sabe.
 * @property {number} sampleRate
 * @property {number} channels
 * @property {number} totalSamples  0 si no se sabe.
 *
 * @typedef {object} FrameHeader
 * @property {boolean} variableBlocking
 * @property {number} blockSize
 * @property {number} number  Número de frame (bloques fijos) o de la primera muestra (variables).
 * @property {number} headerBytes
 */

/** CRC-8 de las cabeceras de frame: polinomio x⁸ + x² + x + 1, valor inicial 0. */
const CRC8 = buildCrc8Table();

/**
 * Demultiplexor de FLAC nativo (.flac).
 *
 * Los frames de FLAC no dicen cuánto miden: un frame termina donde empieza el siguiente.
 * Para no confundir con una cabecera un 0xFF de los datos comprimidos, el siguiente frame
 * se acepta solo si su cabecera es válida, su CRC-8 cuadra, tiene los canales del flujo y
 * lleva justo el número que toca (frame + 1, o muestra + tamaño de bloque). Si un frame
 * llega dañado y la numeración se rompe, se acepta la siguiente cabecera válida.
 *
 * Al decodificador (WebCodecs) le llega cada frame como un paquete y, como `description`,
 * la marca «fLaC» con el bloque STREAMINFO, igual que desde un MP4.
 * @implements {AudioDemuxer}
 */
export class FlacDemuxer {
  /**
   * @param {ByteSource} source
   * @param {AudioTrackInfo} track
   * @param {StreamInfo} info
   * @param {number} framesStart
   * @param {number} streamEnd  Fin de los frames (antes de una etiqueta ID3v1, si la hay).
   */
  constructor(source, track, info, framesStart, streamEnd) {
    /** @private */
    this.source = source;
    /** @private */
    this.info = info;
    /** @private */
    this.framesStart = framesStart;
    /** @private */
    this.streamEnd = streamEnd;
    /** @type {AudioTrackInfo | null} */
    this.audioTrack = track;
  }

  /**
   * @param {ByteSource} source
   * @param {number} start  Posición de la marca «fLaC» (tras las etiquetas ID3v2).
   * @returns {Promise<FlacDemuxer>}
   */
  static async open(source, start) {
    const marker = await source.read(start, 4);
    if (marker.length < 4 || fourccAt(marker, 0) !== 'fLaC') throw new Error('No es un archivo FLAC.');
    let position = start + 4;
    /** @type {Uint8Array | null} */
    let streamInfo = null;
    for (let n = 0; n < MAX_METADATA_BLOCKS; n++) {
      const header = await source.read(position, 4);
      if (header.length < 4) throw new Error('El FLAC termina dentro de sus metadatos.');
      const last = (header[0] & 0x80) !== 0;
      const type = header[0] & 0x7f;
      const length = (header[1] << 16) | (header[2] << 8) | header[3];
      if (type === 0 && length >= 34) streamInfo = await source.read(position + 4, 34);
      position += 4 + length;
      if (last) break;
    }
    if (streamInfo === null || streamInfo.length < 34) throw new Error('El FLAC no tiene STREAMINFO.');
    const info = parseStreamInfo(streamInfo);

    // Una etiqueta ID3v1 al final no es parte del último frame.
    const tail = await source.read(source.size - 128, 3);
    const streamEnd = tail.length === 3 && tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47 ? source.size - 128 : source.size;

    const description = new Uint8Array(4 + 4 + 34);
    description.set([0x66, 0x4c, 0x61, 0x43], 0); // «fLaC»
    description.set([0x80, 0x00, 0x00, 34], 4); // STREAMINFO, último bloque, 34 bytes
    description.set(streamInfo, 8);
    /** @type {AudioTrackInfo} */
    const track = {
      container: 'flac',
      codecName: 'FLAC',
      codec: 'flac',
      description,
      sampleRate: info.sampleRate,
      channels: info.channels,
      durationSeconds: info.totalSamples > 0 ? info.totalSamples / info.sampleRate : null,
    };
    return new FlacDemuxer(source, track, info, position, streamEnd);
  }

  /**
   * Los frames, uno por paquete, en lotes.
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  async *samples() {
    const info = this.info;
    const maxFrameBytes = info.maxFrameBytes > 0 ? info.maxFrameBytes : DEFAULT_MAX_FRAME_BYTES;
    const minFrameBytes = Math.max(info.minFrameBytes, 8);
    const reader = new SequentialReader(this.source);
    reader.position = this.framesStart;
    const toMicros = 1e6 / info.sampleRate;
    while (reader.position < this.streamEnd) {
      const available = Math.min(await reader.ensure(BATCH_BYTES + maxFrameBytes), this.streamEnd - reader.position);
      if (available <= 0) break;
      const endsStream = reader.position + available >= this.streamEnd;
      const bytes = reader.view(available);
      let header = parseFrameHeader(bytes, 0, info.channels);
      if (header === null) {
        // No empieza un frame aquí: se busca la siguiente cabecera válida.
        const next = findHeader(bytes, 1, info.channels, null);
        if (next < 0) {
          if (endsStream) break;
          reader.skip(Math.max(1, available - 16));
        } else {
          reader.skip(next);
        }
        continue;
      }
      /** @type {SampleBatch} */
      const batch = { data: EMPTY, offsets: [], sizes: [], timestamps: [], bytePosition: 0 };
      let start = 0;
      while (header !== null && start < BATCH_BYTES) {
        const expected = header.variableBlocking ? header.number + header.blockSize : header.number + 1;
        const searchFrom = start + Math.max(header.headerBytes + 2, minFrameBytes);
        let end = findHeader(bytes, searchFrom, info.channels, expected);
        if (end < 0 && (endsStream || available - start > maxFrameBytes)) {
          // La numeración se rompió (frame dañado o perdido): vale la siguiente cabecera válida.
          end = findHeader(bytes, searchFrom, info.channels, null);
        }
        if (end < 0) {
          if (!endsStream) break; // el frame sigue en la próxima ventana
          end = available; // último frame del archivo
        }
        const firstSample = header.variableBlocking ? header.number : header.number * info.blockSize;
        batch.offsets.push(start);
        batch.sizes.push(end - start);
        batch.timestamps.push(Math.round(firstSample * toMicros));
        start = end;
        header = start < available ? parseFrameHeader(bytes, start, info.channels) : null;
      }
      if (start === 0) {
        if (endsStream) break;
        // Un frame mayor que la ventana: no debería pasar con un tamaño máximo válido.
        throw new Error('Frame FLAC demasiado grande o archivo dañado.');
      }
      batch.data = await reader.take(start);
      batch.bytePosition = reader.position;
      yield batch;
    }
  }
}

/**
 * @param {Uint8Array} bytes  Los 34 bytes de STREAMINFO.
 * @returns {StreamInfo}
 */
function parseStreamInfo(bytes) {
  const u24 = (/** @type {number} */ at) => (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2];
  const sampleRate = (bytes[10] << 12) | (bytes[11] << 4) | (bytes[12] >> 4);
  const totalHigh = bytes[13] & 0x0f;
  const totalLow = ((bytes[14] << 24) | (bytes[15] << 16) | (bytes[16] << 8) | bytes[17]) >>> 0;
  return {
    blockSize: (bytes[2] << 8) | bytes[3],
    minFrameBytes: u24(4),
    maxFrameBytes: u24(7),
    sampleRate,
    channels: ((bytes[12] >> 1) & 7) + 1,
    totalSamples: totalHigh * 4294967296 + totalLow,
  };
}

/**
 * Lee la cabecera de frame en `at`; null si no es válida o su CRC-8 no cuadra.
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {number} streamChannels  Canales del flujo (STREAMINFO).
 * @returns {FrameHeader | null}
 */
function parseFrameHeader(bytes, at, streamChannels) {
  if (at + 6 > bytes.length || bytes[at] !== 0xff || (bytes[at + 1] & 0xfe) !== 0xf8) return null;
  const blockCode = bytes[at + 2] >> 4;
  const rateCode = bytes[at + 2] & 0x0f;
  const channelCode = bytes[at + 3] >> 4;
  const sizeCode = (bytes[at + 3] >> 1) & 7;
  if (blockCode === 0 || rateCode === 15 || channelCode > 10 || sizeCode === 3 || (bytes[at + 3] & 1) !== 0) return null;
  if ((channelCode < 8 ? channelCode + 1 : 2) !== streamChannels) return null;

  // Número de frame o de muestra, con la codificación de longitud variable de UTF-8.
  let p = at + 4;
  const shape = utf8Shape(bytes[p]);
  if (shape === null || p + 1 + shape.extra + 3 > bytes.length) return null;
  let number = bytes[p] & shape.mask;
  p++;
  for (let k = 0; k < shape.extra; k++) {
    const byte = bytes[p];
    if ((byte & 0xc0) !== 0x80) return null;
    number = number * 64 + (byte & 0x3f);
    p++;
  }

  let blockSize = 0;
  if (blockCode === 1) {
    blockSize = 192;
  } else if (blockCode <= 5) {
    blockSize = 576 << (blockCode - 2);
  } else if (blockCode === 6) {
    blockSize = bytes[p] + 1;
    p += 1;
  } else if (blockCode === 7) {
    blockSize = ((bytes[p] << 8) | bytes[p + 1]) + 1;
    p += 2;
  } else {
    blockSize = 256 << (blockCode - 8);
  }
  // La frecuencia, si va aparte, ocupa 1 o 2 bytes que solo hay que saltar.
  if (rateCode === 12) {
    p += 1;
  } else if (rateCode === 13 || rateCode === 14) {
    p += 2;
  }
  if (p >= bytes.length) return null;

  let crc = 0;
  for (let i = at; i < p; i++) crc = CRC8[crc ^ bytes[i]];
  if (crc !== bytes[p]) return null;
  return { variableBlocking: (bytes[at + 1] & 1) === 1, blockSize, number, headerBytes: p + 1 - at };
}

/**
 * Primera cabecera de frame válida desde `from`, con el número `expected` (o cualquiera si es null).
 * @param {Uint8Array} bytes
 * @param {number} from
 * @param {number} streamChannels
 * @param {number | null} expected
 * @returns {number} Posición, o -1.
 */
function findHeader(bytes, from, streamChannels, expected) {
  for (let at = from; at + 6 <= bytes.length; at++) {
    if (bytes[at] !== 0xff || (bytes[at + 1] & 0xfe) !== 0xf8) continue;
    const header = parseFrameHeader(bytes, at, streamChannels);
    if (header !== null && (expected === null || header.number === expected)) return at;
  }
  return -1;
}

/**
 * Bytes de continuación y bits útiles del primer byte en la codificación tipo UTF-8 que usa
 * FLAC para el número de frame (hasta 36 bits, 7 bytes).
 * @param {number} lead
 * @returns {{ extra: number, mask: number } | null}  null si no puede empezar un número.
 */
function utf8Shape(lead) {
  if (lead < 0x80) return { extra: 0, mask: 0x7f };
  if (lead < 0xc0) return null; // byte de continuación
  if (lead < 0xe0) return { extra: 1, mask: 0x1f };
  if (lead < 0xf0) return { extra: 2, mask: 0x0f };
  if (lead < 0xf8) return { extra: 3, mask: 0x07 };
  if (lead < 0xfc) return { extra: 4, mask: 0x03 };
  if (lead < 0xfe) return { extra: 5, mask: 0x01 };
  if (lead === 0xfe) return { extra: 6, mask: 0x00 };
  return null;
}

/** @returns {Uint8Array} */
function buildCrc8Table() {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 0x80) !== 0 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
    table[i] = c;
  }
  return table;
}
