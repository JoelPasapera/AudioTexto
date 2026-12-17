// @ts-check
import { detectContainer } from './container-sniffer.js';
import { AdtsDemuxer } from './elementary/adts-demuxer.js';
import { FlacDemuxer } from './elementary/flac-demuxer.js';
import { findFrameRun } from './elementary/frame-sync.js';
import { skipId3v2 } from './elementary/id3.js';
import { Mp3Demuxer } from './elementary/mp3-demuxer.js';
import { Mp4Demuxer } from './mp4/mp4-demuxer.js';
import { OggDemuxer } from './ogg/ogg-demuxer.js';
import { AiffDemuxer } from './pcm/aiff-demuxer.js';
import { WavDemuxer } from './pcm/wav-demuxer.js';
import { WebmDemuxer } from './webm/webm-demuxer.js';
/** @import { AudioDemuxer } from './audio-track.js' */
/** @import { ByteSource } from './byte-source.js' */
/** @import { DetectedContainer } from './container-sniffer.js' */

/** Bytes que se miran tras las etiquetas ID3v2 buscando dónde empieza el audio. */
const AFTER_TAGS_BYTES = 64 * 1024;

/**
 * Abre el demultiplexor que corresponde al contenedor reconocido (ver container-sniffer.js).
 *
 * Si el archivo empieza con etiquetas ID3v2, se saltan y se mira qué hay detrás: un FLAC, o
 * frames de MP3 o de AAC en ADTS (a veces tras unos bytes de relleno).
 * @param {DetectedContainer} kind
 * @param {ByteSource} reader
 * @returns {Promise<AudioDemuxer>}  Rechaza si el archivo no se puede leer como ese contenedor.
 */
export async function openDemuxer(kind, reader) {
  switch (kind) {
    case 'mp4':
      return Mp4Demuxer.open(reader);
    case 'webm':
      return WebmDemuxer.open(reader);
    case 'wav':
      return WavDemuxer.open(reader);
    case 'aiff':
      return AiffDemuxer.open(reader);
    case 'ogg':
      return OggDemuxer.open(reader);
    case 'flac':
      return FlacDemuxer.open(reader, 0);
    case 'mp3':
      return Mp3Demuxer.open(reader, 0);
    case 'adts':
      return AdtsDemuxer.open(reader, 0);
    case 'id3':
      return openAfterTags(reader);
    default:
      // `asf`, `amr` y `unknown`: aquí no hay lector para ellos.
      throw new Error(`Contenedor sin lector propio: ${kind}`);
  }
}

/**
 * @param {ByteSource} reader
 * @returns {Promise<AudioDemuxer>}
 */
async function openAfterTags(reader) {
  const start = await skipId3v2(reader, 0);
  const head = await reader.read(start, AFTER_TAGS_BYTES);
  if (detectContainer(head.subarray(0, 4)) === 'flac') return FlacDemuxer.open(reader, start);
  const match = findFrameRun(head, 0, start + head.length >= reader.size);
  if (match === null) throw new Error('Tras las etiquetas ID3 no hay audio reconocible.');
  return match.kind === 'mp3' ? Mp3Demuxer.open(reader, start + match.offset) : AdtsDemuxer.open(reader, start + match.offset);
}
