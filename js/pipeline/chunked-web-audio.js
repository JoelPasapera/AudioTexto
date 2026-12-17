// @ts-check
import { BlobReader } from '../media/blob-reader.js';
import { parseMp3FrameHeader } from '../media/codecs/mp3-header.js';
import { SNIFF_BYTES, detectContainer } from '../media/container-sniffer.js';
import { adtsHeaderWriter } from '../media/elementary/adts-header.js';
import { openDemuxer } from '../media/open-demuxer.js';
import { ReadAheadReader } from '../media/read-ahead-reader.js';
/** @import { AudioDemuxer, AudioTrackInfo, FrameTrim, SampleBatch } from '../media/audio-track.js' */

/**
 * Web Audio por trozos, para los navegadores sin WebCodecs (Safari antes de la 26, Firefox
 * para Android): en lugar de cargar el archivo entero y decodificarlo de una vez, el lector
 * propio extrae los paquetes y Web Audio decodifica trozos de unos segundos, cada uno
 * envuelto como un archivo que sabe leer (los frames MP3 tal cual; el AAC-LC con cabeceras
 * ADTS). La memoria ya no depende de la duración.
 *
 * Cada trozo lleva delante unos paquetes del anterior (pre-roll), cuya salida se descarta:
 * el decodificador llega al primer paquete del trozo con el mismo estado que si viniera de
 * corrido (solape de la MDCT, banco de filtros y, en MP3, la reserva de bits). Se decodifica
 * a la frecuencia de origen, sin remuestreo, para que cada paquete dé exactamente sus
 * muestras. El primer trozo lo comprueba: si el navegador no da paquetes × muestras por
 * paquete (porque recorta o remuestrea), se abandona y se vuelve al archivo entero.
 *
 * @typedef {object} DecodedPiece  PCM de un trozo, ya sin el pre-roll ni lo que recorta el contenedor.
 * @property {Float32Array[]} planes
 * @property {number} frames
 * @property {number} bytePosition  Posición alcanzada en el archivo (para el progreso).
 */

/** Audio de cada trozo, en segundos (unos cientos de KiB comprimidos, unos MiB decodificados). */
const CHUNK_SECONDS = 15;
/** Pre-roll de AAC-LC: el solape de la MDCT es de un paquete; dos dan margen. */
const AAC_PREROLL_PACKETS = 2;
/** Pre-roll de MP3: al menos estos paquetes (banco de filtros y solape)… */
const MP3_PREROLL_PACKETS = 3;
/** …y al menos estos bytes, que cubren la reserva de bits (hasta 511 bytes hacia atrás). */
const MP3_PREROLL_BYTES = 1024;
/** Tope del pre-roll de MP3 (con bitrates muy bajos los frames son diminutos). */
const MP3_MAX_PREROLL_PACKETS = 64;

/** El navegador no decodificó el primer trozo como se esperaba: hay que leer el archivo entero. */
export class ChunkMismatchError extends Error {}

/**
 * @typedef {object} ChunkCodec  Cómo se envuelve cada paquete y cuánto audio da.
 * @property {number} samplesPerPacket
 * @property {(packets: ReadonlyArray<Uint8Array>) => number} preRollFor  Paquetes de pre-roll a tomar del final de `packets`.
 * @property {(packets: ReadonlyArray<Uint8Array>) => Uint8Array<ArrayBuffer>} wrap  Los paquetes como un
 *   archivo, en un búfer propio.
 */

export class ChunkedWebAudio {
  /**
   * @param {AudioDemuxer} demuxer
   * @param {AudioTrackInfo} track
   * @param {ChunkCodec} codec
   */
  constructor(demuxer, track, codec) {
    /** @private @readonly */
    this.demuxer = demuxer;
    /** @private @readonly */
    this.codec = codec;
    /** @readonly */
    this.sampleRate = track.sampleRate;
    /** @readonly */
    this.channels = track.channels;
    /** @readonly */
    this.durationSeconds = track.durationSeconds;
    /** @readonly */
    this.codecName = track.codecName;
    /** @private @readonly @type {FrameTrim | undefined} */
    this.trim = track.trim;
  }

  /**
   * Abre el archivo con el lector propio si su audio se puede decodificar por trozos con Web
   * Audio (MP3 o AAC-LC, en cualquier contenedor que se lea aquí).
   * @param {Blob} file
   * @returns {Promise<ChunkedWebAudio | null>}
   */
  static async open(file) {
    const reader = new ReadAheadReader(new BlobReader(file));
    const kind = detectContainer(await reader.read(0, SNIFF_BYTES));
    if (kind === 'unknown' || kind === 'asf' || kind === 'amr') return null;
    const demuxer = await openDemuxer(kind, reader);
    const track = demuxer.audioTrack;
    if (track === null || !canDecodeAt(track.sampleRate)) return null;
    const codec = await chunkCodecFor(demuxer, track);
    return codec === null ? null : new ChunkedWebAudio(demuxer, track, codec);
  }

  /**
   * El PCM, trozo a trozo. Rechaza con ChunkMismatchError en el primero si el navegador no
   * decodifica como se espera (antes de entregar nada).
   * @returns {AsyncGenerator<DecodedPiece, void, void>}
   */
  async *pieces() {
    const { codec } = this;
    const packetsPerChunk = Math.max(1, Math.round((CHUNK_SECONDS * this.sampleRate) / codec.samplesPerPacket));
    const skip = this.trim?.skipFrames ?? 0;
    const end = this.trim?.totalFrames === null || this.trim?.totalFrames === undefined ? Number.POSITIVE_INFINITY : skip + this.trim.totalFrames;
    /** @type {Uint8Array[]} */
    let pending = [];
    /** @type {Uint8Array[]} Paquetes del trozo anterior (para el pre-roll del siguiente). */
    let previous = [];
    let produced = 0;
    let first = true;
    let bytePosition = 0;
    /**
     * @param {Uint8Array[]} packets
     * @returns {Promise<DecodedPiece | null>}
     */
    const decodeChunk = async (packets) => {
      const preRoll = first ? 0 : codec.preRollFor(previous);
      const input = preRoll === 0 ? packets : [...previous.slice(previous.length - preRoll), ...packets];
      const planes = await this.decode(codec.wrap(input), preRoll, packets.length, first);
      first = false;
      // Recorte del contenedor (retardo del codificador, relleno final) sobre el total.
      const frames = packets.length * codec.samplesPerPacket;
      const from = Math.min(frames, Math.max(0, skip - produced));
      const to = Math.min(frames, Math.max(0, end - produced));
      produced += frames;
      if (to <= from) return null;
      return { planes: planes.map((plane) => plane.subarray(from, to)), frames: to - from, bytePosition };
    };
    for await (const batch of this.demuxer.samples()) {
      for (let i = 0; i < batch.sizes.length; i++) pending.push(batch.data.subarray(batch.offsets[i], batch.offsets[i] + batch.sizes[i]));
      bytePosition = batch.bytePosition;
      while (pending.length >= packetsPerChunk) {
        const packets = pending.slice(0, packetsPerChunk);
        pending = pending.slice(packetsPerChunk);
        const piece = await decodeChunk(packets);
        previous = packets;
        if (piece !== null) yield piece;
      }
    }
    if (pending.length > 0) {
      const piece = await decodeChunk(pending);
      if (piece !== null) yield piece;
    }
  }

  /**
   * Decodifica un trozo y devuelve las muestras de sus paquetes (sin las del pre-roll).
   * @private
   * @param {Uint8Array<ArrayBuffer>} bytes  Un búfer propio entero (decodeAudioData se lo queda).
   * @param {number} preRoll  Paquetes de pre-roll al principio.
   * @param {number} packets  Paquetes del trozo.
   * @param {boolean} first
   * @returns {Promise<Float32Array[]>}
   */
  async decode(bytes, preRoll, packets, first) {
    const spp = this.codec.samplesPerPacket;
    const context = new OfflineAudioContext(1, 1, this.sampleRate);
    const buffer = await context.decodeAudioData(bytes.buffer);
    const expected = (preRoll + packets) * spp;
    const exact = buffer.length === expected && buffer.sampleRate === this.sampleRate && buffer.numberOfChannels === this.channels;
    if (!exact && first) throw new ChunkMismatchError(`Web Audio dio ${buffer.length} muestras en lugar de ${expected}.`);
    const wanted = packets * spp;
    /** @type {Float32Array[]} */
    const planes = [];
    for (let c = 0; c < this.channels; c++) {
      const data = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1));
      const part = data.subarray(Math.min(data.length, preRoll * spp), Math.min(data.length, preRoll * spp + wanted));
      if (part.length === wanted) {
        planes.push(part);
      } else {
        // Un trozo dañado que da menos: se completa con silencio para no perder la sincronía.
        const padded = new Float32Array(wanted);
        padded.set(part);
        planes.push(padded);
      }
    }
    return planes;
  }
}

/**
 * Si este navegador crea un contexto a esa frecuencia (sin él habría remuestreo).
 * @param {number} sampleRate
 * @returns {boolean}
 */
function canDecodeAt(sampleRate) {
  try {
    return new OfflineAudioContext(1, 1, sampleRate).sampleRate === sampleRate;
  } catch {
    return false;
  }
}

/**
 * La envoltura de la pista, o null si su códec no se decodifica por trozos.
 * @param {AudioDemuxer} demuxer
 * @param {AudioTrackInfo} track
 * @returns {Promise<ChunkCodec | null>}
 */
async function chunkCodecFor(demuxer, track) {
  if (track.codec === 'mp4a.40.2' && track.description !== undefined) {
    const header = adtsHeaderWriter(track.description);
    if (header === null) return null;
    return {
      samplesPerPacket: 1024,
      preRollFor: (packets) => Math.min(AAC_PREROLL_PACKETS, packets.length),
      wrap: (packets) => concat(packets.flatMap((packet) => [header(packet.length), packet])),
    };
  }
  if (track.codec === 'mp3') {
    const spf = await mp3SamplesPerFrame(demuxer.samples());
    if (spf === 0) return null;
    return {
      samplesPerPacket: spf,
      preRollFor: (packets) => {
        let count = 0;
        let bytes = 0;
        while (count < packets.length && count < MP3_MAX_PREROLL_PACKETS && (count < MP3_PREROLL_PACKETS || bytes < MP3_PREROLL_BYTES)) {
          bytes += packets[packets.length - 1 - count].length;
          count++;
        }
        return count;
      },
      wrap: concat,
    };
  }
  return null;
}

/**
 * Muestras por frame del primer frame MP3 (1152 en MPEG-1; 576 en MPEG-2 y 2.5).
 * @param {AsyncGenerator<SampleBatch, void, void>} batches
 * @returns {Promise<number>}
 */
async function mp3SamplesPerFrame(batches) {
  const first = await batches.next();
  await batches.return(undefined);
  if (first.done) return 0;
  const batch = first.value;
  return parseMp3FrameHeader(batch.data, batch.offsets[0])?.samplesPerFrame ?? 0;
}

/**
 * @param {ReadonlyArray<Uint8Array>} pieces
 * @returns {Uint8Array<ArrayBuffer>}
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
