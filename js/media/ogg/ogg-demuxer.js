// @ts-check
import { SequentialReader } from '../sequential-reader.js';
import { opusPacketSamples } from '../codecs/opus-packet.js';
import { descriptionFor, identifyStream, otherAudioCodec } from './ogg-codecs.js';
import { OggPageReader, PAGE_CONTINUED, PAGE_FIRST, lastGranule, lastPageSerial } from './ogg-page.js';
/** @import { AudioDemuxer, AudioLink, AudioTrackInfo, SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */
/** @import { OggStreamInfo } from './ogg-codecs.js' */
/** @import { OggPage } from './ogg-page.js' */

/** Bytes de paquetes que se juntan en cada lote. */
const BATCH_BYTES = 128 * 1024;
/** Final del archivo que se lee para saber la duración (cabe al menos una página entera). */
const TAIL_BYTES = 80 * 1024;
/** Páginas del flujo elegido que se recorren como mucho buscando sus cabeceras. */
const MAX_HEADER_PAGES = 256;
/** Bit de tipo de página: última del flujo lógico. */
const PAGE_LAST = 4;

/**
 * Un flujo de audio de una de las pistas de un Ogg (encadenadas una tras otra).
 * @typedef {object} OggLink
 * @property {number} start  Byte desde el que se leen sus páginas (sus páginas iniciales).
 * @property {number} serial
 * @property {OggStreamInfo} info
 * @property {AudioTrackInfo} track
 * @property {number | null} end  Byte tras su última página, sabido al recorrerla entera
 *   (-1 si el archivo terminó con ella).
 */

/**
 * Demultiplexor de Ogg (.ogg, .opus, .oga): el primer flujo de audio Opus o Vorbis de cada
 * pista, que es lo que traen las notas de voz de WhatsApp y Telegram, los audios de Firefox
 * y las grabaciones de radios por Internet.
 *
 * Reconstruye los paquetes a través de las páginas, salta los paquetes de cabecera (que van
 * en la `description`) y entrega el audio por lotes. Las marcas de tiempo de Opus salen de
 * la duración de cada paquete (su byte TOC), así que la decodificación en paralelo por
 * tramos también vale aquí; las de Vorbis se reparten entre las posiciones de gránulo de
 * las páginas.
 *
 * Un Ogg puede encadenar varias pistas, cada una con su códec, frecuencia y canales (una
 * radio grabada canción a canción, o archivos pegados): `samples` recorre la primera y
 * `nextLink` da cada una de las siguientes. La última página de cada flujo dice cuántas
 * muestras valen (su posición de gránulo): ese total viaja en el último lote, para recortar
 * el relleno del último paquete.
 * @implements {AudioDemuxer}
 */
export class OggDemuxer {
  /**
   * @param {ByteSource} source
   * @param {OggLink} first
   */
  constructor(source, first) {
    /** @private */
    this.source = source;
    /** @private */
    this.first = first;
    /** @private La última pista entregada (con `samples` o con `nextLink`). */
    this.current = first;
    /** @type {AudioTrackInfo | null} */
    this.audioTrack = first.track;
  }

  /**
   * @param {ByteSource} source
   * @returns {Promise<OggDemuxer>}
   */
  static async open(source) {
    const first = await findLink(source, 0);
    if (first === null) throw new Error('El Ogg no tiene audio Opus ni Vorbis.');
    first.track.durationSeconds = await totalDuration(source, first);
    return new OggDemuxer(source, first);
  }

  /**
   * Los paquetes de audio de la primera pista, en lotes.
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  samples() {
    this.current = this.first;
    return linkSamples(this.source, this.first);
  }

  /**
   * La pista encadenada tras la última recorrida, o null si no hay más.
   * @returns {Promise<AudioLink | null>}
   */
  async nextLink() {
    const previous = this.current;
    if (previous.end === null) throw new Error('Hay que recorrer una pista entera antes de pedir la siguiente.');
    if (previous.end < 0) return null;
    const link = await findLink(this.source, previous.end);
    if (link === null) return null;
    this.current = link;
    return { track: link.track, samples: () => linkSamples(this.source, link) };
  }
}

/**
 * Busca desde `from` la siguiente pista con audio que se sepa leer: su primera página de un
 * flujo Opus o Vorbis y sus paquetes de cabecera.
 * @param {ByteSource} source
 * @param {number} from
 * @returns {Promise<OggLink | null>}  null si no queda ninguna.
 */
async function findLink(source, from) {
  const reader = new SequentialReader(source);
  reader.position = from;
  const pages = new OggPageReader(reader);
  const assembler = new PacketAssembler();
  /** @type {OggStreamInfo | null} */
  let info = null;
  let serial = -1;
  let start = from;
  /** Si se está en las páginas iniciales de una pista, y qué audio no legible traían. */
  let opening = false;
  /** @type {string | null} */
  let unreadable = null;
  /** @type {Uint8Array[]} */
  const headers = [];
  let headerPages = 0;
  for (;;) {
    const before = pages.position;
    const page = await pages.next();
    if (page === null) break;
    const firstPage = (page.headerType & PAGE_FIRST) !== 0;
    if (info === null) {
      if (!firstPage) {
        // Terminaron las páginas iniciales de una pista sin audio que se sepa leer.
        if (opening && unreadable !== null) throw new Error(`El Ogg encadena una pista en ${unreadable}, que aquí no se lee.`);
        opening = false;
        continue;
      }
      if (!opening) {
        opening = true;
        unreadable = null;
        start = before;
      }
      // El primer paquete de un flujo va solo en su primera página: ahí se ve el códec.
      const packet = page.body.subarray(0, page.lacing[0] ?? 0);
      const candidate = identifyStream(packet);
      if (candidate === null) {
        unreadable ??= otherAudioCodec(packet);
        continue;
      }
      info = candidate;
      serial = page.serial;
    }
    if (page.serial !== serial) continue;
    for (const packet of assembler.add(page)) {
      if (headers.length < info.headerPackets) headers.push(packet.slice());
    }
    if (headers.length >= info.headerPackets || ++headerPages >= MAX_HEADER_PAGES) break;
  }
  if (info === null) {
    if (opening && unreadable !== null) throw new Error(`El Ogg encadena una pista en ${unreadable}, que aquí no se lee.`);
    return null;
  }
  if (headers.length < info.headerPackets) throw new Error('El Ogg termina dentro de sus cabeceras.');
  /** @type {AudioTrackInfo} */
  const track = {
    container: 'ogg',
    codecName: info.codecName,
    codec: info.codec,
    description: descriptionFor(info, headers),
    sampleRate: info.sampleRate,
    channels: info.channels,
    durationSeconds: null,
  };
  return { start, serial, info, track, end: null };
}

/**
 * Duración total. Si la última página del archivo es de la primera pista, su posición de
 * gránulo da la duración sin recorrer nada más. Si no, detrás hay otras pistas encadenadas
 * (u otro flujo, como un video, que termina después): se recorre el archivo entero sumando
 * las de todas. Un archivo pequeño se recorre siempre (cuesta menos que dudar).
 * @param {ByteSource} source
 * @param {OggLink} first
 * @returns {Promise<number | null>}
 */
async function totalDuration(source, first) {
  if (source.size > TAIL_BYTES) {
    const tail = await source.read(source.size - TAIL_BYTES, TAIL_BYTES);
    const granule = lastPageSerial(tail) === first.serial ? lastGranule(tail, first.serial) : -1;
    if (granule > 0) return streamFrames(first.info, granule) / first.info.sampleRate;
  }
  return chainedDuration(source);
}

/**
 * Suma de las duraciones de las pistas encadenadas, recorriendo todas las páginas.
 * @param {ByteSource} source
 * @returns {Promise<number | null>}
 */
async function chainedDuration(source) {
  const pages = new OggPageReader(new SequentialReader(source));
  /** @type {{ serial: number, info: OggStreamInfo, granule: number } | null} */
  let stream = null;
  let opening = false;
  let seconds = 0;
  const close = () => {
    if (stream !== null && stream.granule > 0) seconds += streamFrames(stream.info, stream.granule) / stream.info.sampleRate;
    stream = null;
  };
  for (;;) {
    const page = await pages.next();
    if (page === null) break;
    if ((page.headerType & PAGE_FIRST) !== 0) {
      // Las páginas iniciales de otra pista, tras datos: la anterior terminó.
      if (!opening) close();
      opening = true;
      if (stream === null) {
        const info = identifyStream(page.body.subarray(0, page.lacing[0] ?? 0));
        if (info !== null) stream = { serial: page.serial, info, granule: -1 };
      }
    } else {
      opening = false;
    }
    if (stream !== null && page.serial === stream.serial && page.granule >= 0) stream.granule = page.granule;
  }
  close();
  return seconds > 0 ? seconds : null;
}

/**
 * Muestras válidas de un flujo cuya última página tiene la posición de gránulo `granule`:
 * en Opus, sin las que el decodificador descarta al principio (pre-skip).
 * @param {OggStreamInfo} info
 * @param {number} granule
 * @returns {number}
 */
function streamFrames(info, granule) {
  return Math.max(0, granule - info.preSkip);
}

/**
 * Los paquetes de audio de una pista, en lotes. Al terminar deja anotado en `link.end` dónde
 * acaba (para buscar la siguiente).
 * @param {ByteSource} source
 * @param {OggLink} link
 * @returns {AsyncGenerator<SampleBatch, void, void>}
 */
async function* linkSamples(source, link) {
  const { info, serial } = link;
  const reader = new SequentialReader(source);
  reader.position = link.start;
  const pages = new OggPageReader(reader);
  const assembler = new PacketAssembler();
  const toMicros = 1e6 / info.sampleRate;
  let headersLeft = info.headerPackets;
  /** Muestras antes del siguiente paquete (Opus) o gránulo de la página anterior (Vorbis). */
  let position = 0;
  /** Si ya pasaron las páginas iniciales de la pista. */
  let pastOpening = false;
  let batch = new BatchBuilder();
  for (;;) {
    const before = pages.position;
    const page = await pages.next();
    if (page === null) {
      link.end = -1;
      break;
    }
    const firstPage = (page.headerType & PAGE_FIRST) !== 0;
    if (firstPage && pastOpening) {
      // Empieza otra pista sin que esta cerrara su flujo (archivo pegado o cortado).
      link.end = before;
      break;
    }
    if (!firstPage) pastOpening = true;
    if (page.serial !== serial) continue;
    const packets = assembler.add(page);
    const skipped = Math.min(headersLeft, packets.length);
    headersLeft -= skipped;
    const audio = packets.slice(skipped);
    if (info.codec === 'opus') {
      for (const packet of audio) {
        batch.add(packet, Math.round(position * toMicros));
        position += opusPacketSamples(packet);
      }
    } else {
      // Vorbis: los paquetes que terminan en la página se reparten hasta su gránulo.
      const end = page.granule >= 0 ? page.granule : position;
      for (let i = 0; i < audio.length; i++) {
        batch.add(audio[i], Math.round((position + ((end - position) * i) / audio.length) * toMicros));
      }
      position = Math.max(position, end);
    }
    if ((page.headerType & PAGE_LAST) !== 0) {
      link.end = pages.position;
      if (page.granule >= 0) batch.streamFrames = streamFrames(info, page.granule);
      break;
    }
    if (batch.bytes >= BATCH_BYTES) {
      yield batch.seal(pages.position);
      batch = new BatchBuilder();
    }
  }
  // El último lote va aunque esté vacío si lleva el total de muestras.
  if (batch.count > 0 || batch.streamFrames !== undefined) yield batch.seal(pages.position);
}

/**
 * Reconstruye paquetes a partir de las páginas de un flujo: un paquete sigue mientras sus
 * segmentos miden 255 y puede cruzar páginas. Si una página dice continuar un paquete del
 * que no se tiene el principio (se perdió una página), ese trozo se descarta.
 */
class PacketAssembler {
  constructor() {
    /** @private @type {Uint8Array[]} Principio de un paquete que sigue en la página siguiente (copias). */
    this.parts = [];
  }

  /**
   * Paquetes que terminan en esta página. Pueden ser vistas de la página: hay que copiarlos
   * antes de pedir la siguiente.
   * @param {OggPage} page
   * @returns {Uint8Array[]}
   */
  add(page) {
    const continued = (page.headerType & PAGE_CONTINUED) !== 0;
    if (!continued) this.parts = [];
    let orphan = continued && this.parts.length === 0;
    /** @type {Uint8Array[]} */
    const packets = [];
    let start = 0;
    let at = 0;
    for (const size of page.lacing) {
      at += size;
      if (size === 255) continue;
      if (orphan) {
        orphan = false;
      } else if (this.parts.length > 0) {
        packets.push(concat([...this.parts, page.body.subarray(start, at)]));
        this.parts = [];
      } else {
        packets.push(page.body.subarray(start, at));
      }
      start = at;
    }
    if (start < at && !orphan) this.parts.push(page.body.slice(start, at));
    return packets;
  }
}

/** Junta paquetes en un búfer propio con sus posiciones y marcas de tiempo. */
class BatchBuilder {
  constructor() {
    /** @private */
    this.buffer = new Uint8Array(BATCH_BYTES + 64 * 1024);
    this.bytes = 0;
    /** @private @type {number[]} */
    this.offsets = [];
    /** @private @type {number[]} */
    this.sizes = [];
    /** @private @type {number[]} */
    this.timestamps = [];
    /** @type {number | undefined} Muestras válidas del flujo, si este es su último lote. */
    this.streamFrames = undefined;
  }

  get count() {
    return this.sizes.length;
  }

  /**
   * @param {Uint8Array} packet
   * @param {number} timestampMicros
   */
  add(packet, timestampMicros) {
    if (this.bytes + packet.length > this.buffer.length) {
      const grown = new Uint8Array(Math.max(this.buffer.length * 2, this.bytes + packet.length));
      grown.set(this.buffer.subarray(0, this.bytes));
      this.buffer = grown;
    }
    this.buffer.set(packet, this.bytes);
    this.offsets.push(this.bytes);
    this.sizes.push(packet.length);
    this.timestamps.push(timestampMicros);
    this.bytes += packet.length;
  }

  /**
   * @param {number} bytePosition
   * @returns {SampleBatch}
   */
  seal(bytePosition) {
    /** @type {SampleBatch} */
    const batch = { data: this.buffer.subarray(0, this.bytes), offsets: this.offsets, sizes: this.sizes, timestamps: this.timestamps, bytePosition };
    if (this.streamFrames !== undefined) batch.streamFrames = this.streamFrames;
    return batch;
  }
}

/**
 * @param {ReadonlyArray<Uint8Array>} pieces
 * @returns {Uint8Array}
 */
function concat(pieces) {
  let total = 0;
  for (const piece of pieces) total += piece.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
  }
  return out;
}
