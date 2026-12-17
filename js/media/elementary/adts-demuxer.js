// @ts-check
import { parseAudioSpecificConfig } from '../codecs/aac-config.js';
import { audioSpecificConfigFor, parseAdtsHeader } from './adts-header.js';
import { findFrameRun } from './frame-sync.js';
import { readFramedStream } from './framed-stream.js';
/** @import { AudioDemuxer, AudioTrackInfo, SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */
/** @import { AdtsHeader } from './adts-header.js' */

/** Bytes que se examinan, tras las etiquetas, buscando el primer frame (y estimando la duración). */
const SEARCH_BYTES = 64 * 1024;
/** El campo de longitud de ADTS tiene 13 bits. */
const MAX_FRAME_BYTES = 8192;
/** Muestras por frame de AAC (a la frecuencia del núcleo, antes de SBR). */
const SAMPLES_PER_FRAME = 1024;

/**
 * Demultiplexor de AAC en ADTS (.aac): cada frame lleva una cabecera de 7 o 9 bytes.
 *
 * Al decodificador le llegan los paquetes sin cabecera y, como `description`, el
 * AudioSpecificConfig equivalente: igual que desde un MP4, así que también vale la
 * decodificación en paralelo por tramos de AAC-LC. No se admiten los frames con varios
 * bloques AAC (raros) ni la configuración de canales dentro del flujo (PCE).
 * @implements {AudioDemuxer}
 */
export class AdtsDemuxer {
  /**
   * @param {ByteSource} source
   * @param {AudioTrackInfo} track
   * @param {AdtsHeader} first
   * @param {number} audioStart
   */
  constructor(source, track, first, audioStart) {
    /** @private */
    this.source = source;
    /** @private */
    this.first = first;
    /** @private */
    this.audioStart = audioStart;
    /** @type {AudioTrackInfo | null} */
    this.audioTrack = track;
  }

  /**
   * @param {ByteSource} source
   * @param {number} start  Posición tras las etiquetas ID3v2.
   * @returns {Promise<AdtsDemuxer>}
   */
  static async open(source, start) {
    const head = await source.read(start, SEARCH_BYTES);
    const endsFile = start + head.length >= source.size;
    const match = findFrameRun(head, 0, endsFile, 'adts');
    const first = match === null ? null : parseAdtsHeader(head, match.offset);
    if (match === null || first === null) throw new Error('No se encontró ningún frame AAC (ADTS).');
    const description = audioSpecificConfigFor(first);
    const config = parseAudioSpecificConfig(description);
    const audioStart = start + match.offset;
    const supported = config !== null && first.channelConfiguration > 0 && first.rawBlocks === 1;

    /** @type {AudioTrackInfo} */
    const track = {
      container: 'adts',
      codecName: config?.name ?? 'AAC',
      codec: supported ? config.codec : null,
      description: supported ? description : undefined,
      sampleRate: first.sampleRate,
      channels: config?.channels ?? 0,
      durationSeconds: estimateDuration(head, match.offset, source.size - audioStart, first.sampleRate),
    };
    return new AdtsDemuxer(source, track, first, audioStart);
  }

  /**
   * Los paquetes AAC sin cabecera ADTS, en lotes.
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  samples() {
    const first = this.first;
    return readFramedStream({
      source: this.source,
      start: this.audioStart,
      parse: (bytes, at) => {
        const header = parseAdtsHeader(bytes, at);
        if (
          header === null ||
          header.rawBlocks !== 1 ||
          header.objectType !== first.objectType ||
          header.sampleRateIndex !== first.sampleRateIndex ||
          header.channelConfiguration !== first.channelConfiguration
        ) {
          return null;
        }
        return { bytes: header.frameBytes, payloadOffset: header.headerBytes, payloadBytes: header.frameBytes - header.headerBytes };
      },
      resync: (bytes, from, endsFile) => findFrameRun(bytes, from, endsFile, 'adts')?.offset ?? -1,
      frameMicros: (SAMPLES_PER_FRAME / first.sampleRate) * 1e6,
      maxFrameBytes: MAX_FRAME_BYTES,
    });
  }
}

/**
 * ADTS no guarda la duración: se estima con el tamaño medio de los frames del principio.
 * @param {Uint8Array} head
 * @param {number} offset  Primer frame dentro de `head`.
 * @param {number} streamBytes  Bytes desde el primer frame hasta el final del archivo.
 * @param {number} sampleRate
 * @returns {number}
 */
function estimateDuration(head, offset, streamBytes, sampleRate) {
  let frames = 0;
  let bytes = 0;
  let at = offset;
  for (let header = parseAdtsHeader(head, at); header !== null && at + header.frameBytes <= head.length; header = parseAdtsHeader(head, at)) {
    frames++;
    bytes += header.frameBytes;
    at += header.frameBytes;
  }
  if (frames === 0) return 0;
  return ((streamBytes / (bytes / frames)) * SAMPLES_PER_FRAME) / sampleRate;
}
