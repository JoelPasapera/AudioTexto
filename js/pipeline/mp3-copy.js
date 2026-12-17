// @ts-check
import { canCopyMp3 } from '../codec/mp3/output-format.js';
import { parseMp3FrameHeader } from '../media/codecs/mp3-header.js';
import { XingTally, buildXingFrame } from '../media/codecs/xing-frame.js';
/** @import { ChannelPreference, SampleRatePreference } from '../codec/mp3/output-format.js' */
/** @import { AudioTrackInfo, SampleBatch } from '../media/audio-track.js' */
/** @import { Mp3FrameHeader } from '../media/codecs/mp3-header.js' */

/** Audio del principio con el que se estima la media de un MP3 que no la dice. */
export const OPENING_SECONDS = 30;

/**
 * Lotes del principio de un MP3 con los que decidir si se copia: el primero si la media se
 * conoce (cabecera Xing, Info o VBRI, o la tabla de muestras de un MP4) y, si no, los que
 * cubran OPENING_SECONDS de audio (o todo, si dura menos). Quien los pide los entrega después,
 * antes que el resto.
 * @param {AsyncIterator<SampleBatch, void, void>} batches
 * @param {AudioTrackInfo} track
 * @returns {Promise<SampleBatch[]>}
 */
export async function openingBatches(batches, track) {
  /** @type {SampleBatch[]} */
  const opening = [];
  const first = await batches.next();
  if (first.done === true) return opening;
  opening.push(first.value);
  if (averageIsKnown(track)) return opening;
  const header = parseMp3FrameHeader(first.value.data, first.value.offsets[0]);
  if (header === null) return opening;
  const wanted = Math.ceil((OPENING_SECONDS * header.sampleRate) / header.samplesPerFrame);
  let frames = first.value.sizes.length;
  while (frames < wanted) {
    const next = await batches.next();
    if (next.done === true) break;
    opening.push(next.value);
    frames += next.value.sizes.length;
  }
  return opening;
}

/**
 * Si un audio que ya es MP3 se copia tal cual y con qué bitrate se presenta.
 *
 * Lo que cuenta es lo que ocupa el flujo: en uno de bitrate variable, su media. La dicen la
 * cabecera Xing o VBRI (que se copia delante) o, en MP4, la tabla de muestras. Si nada la
 * dice (Matroska, WAV, un .mp3 sin cabecera), se estima con el principio (ver
 * `openingBatches`): si todos sus frames tienen el mismo bitrate, ese; si no, su media.
 * @param {AudioTrackInfo} track
 * @param {Mp3FrameHeader} header  Cabecera del primer frame de audio.
 * @param {{ ratePreference: SampleRatePreference, channelPreference: ChannelPreference, bitrateKbps: number }} request
 * @param {ReadonlyArray<SampleBatch>} opening  Los lotes del principio.
 * @returns {number}  El bitrate (la media, si es variable), o 0 si no se copia.
 */
export function mp3CopyBitrate(track, header, request, opening) {
  const bitrateKbps = sourceBitrate(track, header, opening);
  if (bitrateKbps <= 0) return 0;
  return canCopyMp3({ sampleRate: header.sampleRate, channels: header.channels, bitrateKbps }, request) ? bitrateKbps : 0;
}

/**
 * @param {AudioTrackInfo} track
 * @returns {boolean}  Si la cabecera de origen o el contenedor dicen cuánto ocupa el flujo.
 */
function averageIsKnown(track) {
  return track.leadingFrame !== undefined || track.averageBitrateKbps !== undefined;
}

/**
 * @param {AudioTrackInfo} track
 * @param {Mp3FrameHeader} header
 * @param {ReadonlyArray<SampleBatch>} opening
 * @returns {number}  0 si no se sabe lo suficiente para copiarlo.
 */
function sourceBitrate(track, header, opening) {
  if (track.variableBitrate === true) return track.averageBitrateKbps ?? 0;
  if (track.leadingFrame !== undefined) return header.bitrateKbps;
  if (track.averageBitrateKbps !== undefined) return track.averageBitrateKbps;
  return openingBitrate(opening, header);
}

/**
 * Bitrate del principio: el de sus frames si es el mismo en todos; si no, su media.
 * @param {ReadonlyArray<SampleBatch>} opening
 * @param {Mp3FrameHeader} header
 * @returns {number}
 */
function openingBitrate(opening, header) {
  const firstIndex = bitrateIndexAt(opening[0].data, opening[0].offsets[0]);
  let variable = false;
  let frames = 0;
  let bytes = 0;
  for (const batch of opening) {
    for (let i = 0; i < batch.offsets.length; i++) {
      if (bitrateIndexAt(batch.data, batch.offsets[i]) !== firstIndex) variable = true;
      bytes += batch.sizes[i];
    }
    frames += batch.offsets.length;
  }
  if (!variable) return header.bitrateKbps;
  return (bytes * 8) / ((frames * header.samplesPerFrame) / header.sampleRate) / 1000;
}

/**
 * Cuenta de lo que se copia de un MP3 que no traía cabecera Xing/VBRI: si al final resulta de
 * bitrate variable, se le escribe una (sin ella, los reproductores calcularían la duración
 * con el bitrate del primer frame). Es el caso de un MP3 variable dentro de MP4 o Matroska, o
 * el de un .mp3 que no la tenía.
 */
export class Mp3CopyTally {
  constructor() {
    /** @private */
    this.tally = new XingTally();
    /** @private @type {Uint8Array | null} Cabecera del primer frame. */
    this.firstHeader = null;
    /** @private */
    this.firstIndex = -1;
    /** Si algún frame tiene otro bitrate que el primero. */
    this.variable = false;
  }

  /**
   * Cuenta los frames de un lote (antes de entregarlo).
   * @param {SampleBatch} batch
   */
  add(batch) {
    const { data, offsets, sizes } = batch;
    for (let i = 0; i < offsets.length; i++) {
      const index = bitrateIndexAt(data, offsets[i]);
      if (this.firstHeader === null) {
        this.firstHeader = data.slice(offsets[i], offsets[i] + 4);
        this.firstIndex = index;
      } else if (index !== this.firstIndex) {
        this.variable = true;
      }
      this.tally.add(sizes[i]);
    }
  }

  /**
   * La cabecera que hay que anteponer, si el flujo resultó variable, y su media real.
   * @param {number} sampleRate
   * @param {number} samplesPerFrame
   * @returns {{ bytes: Uint8Array<ArrayBuffer>, averageBitrateKbps: number } | null}
   */
  leadingFrame(sampleRate, samplesPerFrame) {
    if (!this.variable || this.firstHeader === null) return null;
    const bytes = buildXingFrame(this.firstHeader, this.tally);
    if (bytes === null) return null;
    const seconds = (this.tally.frames * samplesPerFrame) / sampleRate;
    return { bytes, averageBitrateKbps: (this.tally.bytes * 8) / seconds / 1000 };
  }
}

/**
 * @param {Uint8Array} data
 * @param {number} offset  Principio del frame.
 * @returns {number}  Índice de bitrate de su cabecera (los 4 bits altos del tercer byte).
 */
function bitrateIndexAt(data, offset) {
  return data[offset + 2] >> 4;
}
