// @ts-check
import { BinaryCursor } from '../binary-cursor.js';
import { parseAudioSpecificConfig } from '../codecs/aac-config.js';
import { describeAdpcm } from '../adpcm/adpcm-format.js';
import { positionsFromCoreAudioLayout } from '../channel-layout.js';
import { opusHeadFromDops, opusHeadPreSkip } from '../codecs/opus-head.js';
import { describePcm } from '../pcm/pcm-format.js';
import { ADPCM_SAMPLE_ENTRIES, adpcmFromSoundEntry } from './adpcm-entry.js';
import { findBox, findPath, listBoxes, readTopLevelHeader } from './boxes.js';
import { PCM_SAMPLE_ENTRIES, pcmFromSoundEntry } from './pcm-entry.js';
import { planReads } from './read-plan.js';
import { buildBlockChunkTable, buildSampleTable, readTableHints } from './sample-table.js';
/** @import { AudioDemuxer, AudioTrackInfo, FrameTrim, SampleBatch } from '../audio-track.js' */
/** @import { ByteSource } from '../byte-source.js' */
/** @import { Box } from './boxes.js' */
/** @import { SoundFields, TableHints } from './pcm-entry.js' */
/** @import { SampleTable } from './sample-table.js' */

/**
 * Límites de lectura de las muestras: un hueco de hasta 512 KiB de otras pistas se lee para
 * unir dos trozos de audio (cuesta menos que otra llamada asíncrona) y cada lectura abarca
 * como mucho 4 MiB; la primera, 256 KiB, para empezar a decodificar cuanto antes.
 */
const READ_LIMITS = Object.freeze({ maxGap: 512 * 1024, maxSpan: 4 * 1024 * 1024, firstSpan: 256 * 1024 });

/**
 * @typedef {object} TrackDefaults
 * @property {number} duration
 * @property {number} size
 *
 * @typedef {object} ParsedTrack
 * @property {number} trackId
 * @property {number} timescale
 * @property {AudioTrackInfo} info
 * @property {SampleTable} table
 * @property {TrackDefaults} defaults
 */

/**
 * Demultiplexor ISO BMFF (MP4, M4A, MOV) para la primera pista de audio.
 *
 * Lee solo lo necesario: las cabeceras de las cajas de nivel superior, la caja `moov`
 * completa y, después, los bytes de las muestras de audio agrupadas en tramos contiguos.
 * Admite archivos progresivos (tabla de muestras en `moov`, esté al principio o al final)
 * y fragmentados (`moof` + `mdat`), que recorre de forma perezosa mientras decodifica.
 *
 * Con PCM (`sowt`, `in24`, `lpcm`, `ipcm`…) y ADPCM (`ima4`, `ms\0\x02`, `ms\0\x11`) la tabla
 * no se expande por muestra, porque cada muestra es un frame o un bloque: se recorre por
 * trozos de fragmento (ver buildBlockChunkTable) y los lotes traen bytes de bloques completos.
 * @implements {AudioDemuxer}
 */
export class Mp4Demuxer {
  /**
   * @param {ByteSource} reader
   * @param {ParsedTrack | null} track
   * @param {number} firstFragment  Posición del primer `moof`, o -1.
   */
  constructor(reader, track, firstFragment) {
    /** @private */
    this.reader = reader;
    /** @private */
    this.track = track;
    /** @private */
    this.firstFragment = firstFragment;
    /** @type {AudioTrackInfo | null} */
    this.audioTrack = track?.info ?? null;
  }

  /**
   * @param {ByteSource} reader
   * @returns {Promise<Mp4Demuxer>}
   */
  static async open(reader) {
    let offset = 0;
    /** @type {Uint8Array | null} */
    let moov = null;
    let firstFragment = -1;
    while (offset + 8 <= reader.size) {
      const header = await readTopLevelHeader(reader, offset);
      if (header === null) break;
      if (header.type === 'moov' && moov === null) moov = await reader.read(offset, header.size);
      else if (header.type === 'moof' && firstFragment < 0) firstFragment = offset;
      offset += header.size;
      if (moov !== null && firstFragment >= 0) break;
    }
    if (moov === null) throw new Error('El archivo MP4 no tiene la caja moov (¿está incompleto?).');
    const track = parseAudioTrack(moov);
    // El total sale de la tabla de muestras de moov y los fragmentos añaden más audio: de la
    // edición solo vale el recorte del principio. parseAudioTrack ya lo deja así cuando moov
    // anuncia fragmentos (mvex); esto cubre los archivos con fragmentos que no lo anuncian.
    const trim = track?.info.trim;
    if (trim !== undefined && firstFragment >= 0) trim.totalFrames = null;
    return new Mp4Demuxer(reader, track, firstFragment);
  }

  /**
   * Recorre las muestras de audio en orden de decodificación, agrupadas en lotes.
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  async *samples() {
    const track = this.track;
    if (track === null) return;
    const { table, timescale } = track;
    yield* this.readRuns(table.offsets, table.sizes, table.times, table.count, timescale);
    if (this.firstFragment >= 0) yield* this.fragmentSamples(track);
  }

  /**
   * @private
   * @param {ParsedTrack} track
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  async *fragmentSamples(track) {
    const reader = this.reader;
    let offset = this.firstFragment;
    let nextTime = track.table.count > 0 ? track.table.times[track.table.count - 1] : 0;
    while (offset + 8 <= reader.size) {
      const header = await readTopLevelHeader(reader, offset);
      if (header === null) break;
      if (header.type === 'moof') {
        const moof = await reader.read(offset, header.size);
        const run = parseFragment(moof, offset, track, nextTime);
        nextTime = run.endTime;
        if (run.offsets.length > 0) {
          yield* this.readRuns(run.offsets, run.sizes, run.times, run.offsets.length, track.timescale);
        }
      }
      offset += header.size;
    }
  }

  /**
   * Lee las muestras según el plan de lecturas: cada lote abarca varios trozos de audio y
   * salta el video intermedio. El tramo siguiente se pide al entregar cada lote (lectura
   * anticipada): así la lectura del archivo se solapa con la decodificación del lote.
   * @private
   * @param {ArrayLike<number>} offsets
   * @param {ArrayLike<number>} sizes
   * @param {ArrayLike<number>} times
   * @param {number} count
   * @param {number} timescale
   * @returns {AsyncGenerator<SampleBatch, void, void>}
   */
  async *readRuns(offsets, sizes, times, count, timescale) {
    const toMicros = 1e6 / timescale;
    const bounds = planReads(offsets, sizes, count, READ_LIMITS);
    /**
     * @param {number} g
     * @returns {Promise<Uint8Array<ArrayBuffer>>}
     */
    const readGroup = (g) => {
      const start = offsets[bounds[g]];
      const last = bounds[g + 1] - 1;
      const pending = this.reader.read(start, offsets[last] + sizes[last] - start);
      // Si el consumidor abandona antes de esperarla, que su fallo no quede sin atender.
      pending.catch(() => {});
      return pending;
    };
    let ahead = bounds.length > 1 ? readGroup(0) : null;
    for (let g = 0; g + 1 < bounds.length; g++) {
      const i = bounds[g];
      const j = bounds[g + 1];
      const start = offsets[i];
      const end = offsets[j - 1] + sizes[j - 1];
      const data = await /** @type {Promise<Uint8Array<ArrayBuffer>>} */ (ahead);
      ahead = g + 2 < bounds.length ? readGroup(g + 1) : null;
      /** @type {SampleBatch} */
      const batch = { data, offsets: [], sizes: [], timestamps: [], bytePosition: end };
      for (let k = i; k < j; k++) {
        const rel = offsets[k] - start;
        if (rel + sizes[k] > data.length) break;
        batch.offsets.push(rel);
        batch.sizes.push(sizes[k]);
        batch.timestamps.push(Math.round(times[k] * toMicros));
      }
      yield batch;
    }
  }
}

/**
 * Busca la primera pista de audio con su descripción de códec y tabla de muestras.
 * @param {Uint8Array} moov
 * @returns {ParsedTrack | null}
 */
function parseAudioTrack(moov) {
  const root = listBoxes(moov, 0, moov.length).find((box) => box.type === 'moov');
  if (root === undefined) return null;
  const children = listBoxes(moov, root.contentStart, root.end);
  const trex = readTrexDefaults(moov, children);
  // mvex anuncia fragmentos (moof) detrás de moov: su tabla de muestras no es toda la pista.
  const fragmented = children.some((box) => box.type === 'mvex');
  const movie = readMovieHeader(moov, children);
  const movieDuration = movie.timescale > 0 && movie.duration > 0 && movie.duration < 0xffffffff ? movie.duration / movie.timescale : null;

  for (const trak of children.filter((box) => box.type === 'trak')) {
    const hdlr = findPath(moov, trak, ['mdia', 'hdlr']);
    if (hdlr === null) continue;
    const handler = new BinaryCursor(moov, hdlr.contentStart + 8).fourcc();
    if (handler !== 'soun') continue;

    const mdhd = findPath(moov, trak, ['mdia', 'mdhd']);
    const stbl = findPath(moov, trak, ['mdia', 'minf', 'stbl']);
    const tkhd = findBox(moov, trak.contentStart, trak.end, 'tkhd');
    if (mdhd === null || stbl === null || tkhd === null) continue;

    const head = new BinaryCursor(moov, tkhd.contentStart);
    const tkhdVersion = head.u8();
    head.skip(3 + (tkhdVersion === 1 ? 16 : 8));
    const trackId = head.u32();

    const m = new BinaryCursor(moov, mdhd.contentStart);
    const mdhdVersion = m.u8();
    m.skip(3 + (mdhdVersion === 1 ? 16 : 8));
    const timescale = m.u32() || 1;
    const duration = mdhdVersion === 1 ? m.u64() : m.u32();

    const stsd = findBox(moov, stbl.contentStart, stbl.end, 'stsd');
    if (stsd === null) continue;
    const entry = listBoxes(moov, stsd.contentStart + 8, stsd.end)[0];
    if (entry === undefined) continue;

    const durationSeconds = duration > 0 && duration < 0xffffffff ? duration / timescale : movieDuration;
    const hints = readTableHints(moov, stbl);
    const info = describeSampleEntry(moov, entry, durationSeconds, timescale, hints);
    // El retardo del codificador y el relleno final, según la lista de ediciones (ver
    // readEditTrim). En AAC-LC el decodificador entrega el retardo (priming) como audio;
    // en Opus ya descarta él solo su pre-skip, así que solo queda lo que la edición pida de más.
    if ((info.codec === 'mp4a.40.2' || info.codec === 'opus') && timescale === info.sampleRate) {
      const trim = readEditTrim(moov, trak, movie.timescale, timescale, fragmented ? null : hints.totalDuration);
      if (trim !== null) {
        if (info.codec === 'opus') trim.skipFrames = Math.max(0, trim.skipFrames - opusHeadPreSkip(info.description));
        info.trim = trim;
        if (trim.totalFrames !== null) info.durationSeconds = trim.totalFrames / timescale;
      }
    }
    const block = info.pcm ?? info.adpcm;
    const framesPerBlock = info.adpcm?.framesPerBlock ?? 1;
    const table = block === undefined ? buildSampleTable(moov, stbl) : buildBlockChunkTable(moov, stbl, block.blockAlign, framesPerBlock);
    // MP3: lo que ocupan de verdad sus frames, para decidir si se copia (puede ser variable).
    if (info.codec === 'mp3' && durationSeconds !== null && durationSeconds > 0 && table.count > 0) {
      let bytes = 0;
      for (let i = 0; i < table.count; i++) bytes += table.sizes[i];
      info.averageBitrateKbps = (bytes * 8) / durationSeconds / 1000;
    }
    const defaults = trex.get(trackId) ?? { duration: 0, size: 0 };
    return { trackId, timescale, info, table, defaults };
  }
  return null;
}

/**
 * Escala de tiempo y duración de la película (mvhd).
 * @param {Uint8Array} moov
 * @param {Box[]} children
 * @returns {{ timescale: number, duration: number }}
 */
function readMovieHeader(moov, children) {
  const mvhd = children.find((box) => box.type === 'mvhd');
  if (mvhd === undefined) return { timescale: 0, duration: 0 };
  const c = new BinaryCursor(moov, mvhd.contentStart);
  const version = c.u8();
  c.skip(3 + (version === 1 ? 16 : 8));
  const timescale = c.u32();
  const duration = version === 1 ? c.u64() : c.u32();
  return { timescale, duration };
}

/**
 * Recorte según la lista de ediciones (edts/elst) de una pista de audio: la edición dice
 * desde qué instante de la pista se presenta el audio (media_time, lo que el codificador
 * puso delante) y cuánto dura (en la escala de la película). Solo se usa el caso habitual:
 * una edición con audio a velocidad normal (las vacías del principio, que retrasan la pista
 * respecto al video, no cambian el audio).
 *
 * En un MP4 fragmentado la tabla de moov no es toda la pista y la duración de la edición suele
 * faltar (FFmpeg escribe 0, «hasta el final»): ahí solo se recorta el principio.
 * @param {Uint8Array} moov
 * @param {Box} trak
 * @param {number} movieTimescale
 * @param {number} mediaTimescale  Escala de la pista (en audio, la frecuencia).
 * @param {number | null} mediaDuration  Suma de stts, en la escala de la pista; null si la
 *   pista sigue en fragmentos.
 * @returns {FrameTrim | null}
 */
function readEditTrim(moov, trak, movieTimescale, mediaTimescale, mediaDuration) {
  const elst = findPath(moov, trak, ['edts', 'elst']);
  if (elst === null || (mediaDuration !== null && mediaDuration <= 0)) return null;
  const c = new BinaryCursor(moov, elst.contentStart);
  const version = c.u8();
  c.skip(3);
  const count = c.u32();
  /** @type {Array<{ duration: number, mediaTime: number, rate: number }>} */
  const edits = [];
  for (let i = 0; i < count && c.position + (version === 1 ? 20 : 12) <= elst.end; i++) {
    const duration = version === 1 ? c.u64() : c.u32();
    let mediaTime = 0;
    if (version === 1) {
      const high = c.i32();
      const low = c.u32();
      mediaTime = high * 4294967296 + low;
    } else {
      mediaTime = c.i32();
    }
    const rate = c.i16() + c.u16() / 65536;
    if (mediaTime !== -1) edits.push({ duration, mediaTime, rate });
  }
  if (edits.length !== 1) return null;
  const [edit] = edits;
  if (edit.rate !== 1 || edit.mediaTime < 0) return null;
  if (mediaDuration === null) return { skipFrames: edit.mediaTime, totalFrames: null };
  if (edit.mediaTime >= mediaDuration) return null;
  let totalFrames = mediaDuration - edit.mediaTime;
  if (edit.duration > 0 && movieTimescale > 0) {
    // Lo que queda en stts tras la edición (FFmpeg acorta ahí el último paquete) y lo que
    // dice la edición (Apple la escribe exacta; otros, redondeada a milisegundos): el menor.
    totalFrames = Math.min(totalFrames, Math.round((edit.duration * mediaTimescale) / movieTimescale));
  }
  return { skipFrames: edit.mediaTime, totalFrames };
}

/**
 * Valores por defecto de las muestras de fragmentos (mvex/trex), por pista.
 * @param {Uint8Array} moov
 * @param {Box[]} children
 * @returns {Map<number, TrackDefaults>}
 */
function readTrexDefaults(moov, children) {
  /** @type {Map<number, TrackDefaults>} */
  const defaults = new Map();
  const mvex = children.find((box) => box.type === 'mvex');
  if (mvex === undefined) return defaults;
  for (const trex of listBoxes(moov, mvex.contentStart, mvex.end)) {
    if (trex.type !== 'trex') continue;
    const c = new BinaryCursor(moov, trex.contentStart + 4);
    const trackId = c.u32();
    c.skip(4); // default_sample_description_index
    const duration = c.u32();
    const size = c.u32();
    defaults.set(trackId, { duration, size });
  }
  return defaults;
}

/**
 * Lee los campos de la descripción de sonido: los de la parte v0 y, según la versión de
 * QuickTime, los de la v1 (16 bytes más) o la v2 (36 bytes más, con frecuencia y canales).
 * @param {Uint8Array} bytes
 * @param {Box} entry
 * @returns {SoundFields}
 */
function readSoundFields(bytes, entry) {
  const c = new BinaryCursor(bytes, entry.contentStart);
  c.skip(8); // reservado + data_reference_index
  const version = c.u16();
  c.skip(6); // revisión + fabricante
  let channels = c.u16();
  const sampleBits = c.u16();
  c.skip(4); // compression_id + tamaño de paquete
  let sampleRate = c.u32() >>> 16;
  let childrenStart = entry.contentStart + 28;
  /** @type {SoundFields['v1']} */
  let v1 = null;
  /** @type {SoundFields['v2']} */
  let v2 = null;
  if (version === 1) {
    v1 = { samplesPerPacket: c.u32(), bytesPerPacket: c.u32(), bytesPerFrame: c.u32() };
    childrenStart += 16;
  } else if (version === 2) {
    c.skip(4); // tamaño de la estructura
    sampleRate = Math.round(c.float(8));
    channels = c.u32();
    c.skip(4); // siempre 0x7F000000
    v2 = { bitsPerChannel: c.u32(), flags: c.u32(), bytesPerPacket: c.u32(), framesPerPacket: c.u32() };
    childrenStart += 36;
  }
  const children = listBoxes(bytes, childrenStart, entry.end);
  return { type: entry.type, version, channels, sampleBits, sampleRate, v1, v2, children };
}

/**
 * Traduce la entrada de muestra de audio (stsd) a la configuración de WebCodecs, o a un
 * PcmFormat si el audio va sin comprimir.
 * @param {Uint8Array} bytes
 * @param {Box} entry
 * @param {number | null} durationSeconds
 * @param {number} timescale  Escala de la pista (en audio, la frecuencia).
 * @param {TableHints} hints
 * @returns {AudioTrackInfo}
 */
function describeSampleEntry(bytes, entry, durationSeconds, timescale, hints) {
  const sound = readSoundFields(bytes, entry);
  const { sampleRate, channels, children } = sound;

  /** @type {AudioTrackInfo} */
  const info = { container: 'mp4', codecName: entry.type, codec: null, description: undefined, sampleRate, channels, durationSeconds };

  if (PCM_SAMPLE_ENTRIES.has(entry.type)) {
    const pcm = pcmFromSoundEntry(bytes, sound, timescale, hints);
    if (pcm === null) return { ...info, codecName: `PCM «${entry.type.trim()}» con un formato que no se admite` };
    return withPositions({ ...info, codecName: describePcm(pcm), pcm, sampleRate: pcm.sampleRate, channels: pcm.channels }, bytes, sound);
  }
  if (ADPCM_SAMPLE_ENTRIES.has(entry.type)) {
    const adpcm = adpcmFromSoundEntry(bytes, sound, timescale);
    if (adpcm === null) return { ...info, codecName: 'ADPCM con un formato que no se admite' };
    /** @type {AudioTrackInfo} */
    const track = { ...info, codecName: describeAdpcm(adpcm), adpcm, sampleRate: adpcm.sampleRate, channels: adpcm.channels };
    // stts dice cuántos frames vale de verdad cada bloque: el último suele ir con relleno.
    if (timescale === adpcm.sampleRate && hints.totalDuration > 0) track.trim = { skipFrames: 0, totalFrames: hints.totalDuration };
    return withPositions(track, bytes, sound);
  }

  switch (entry.type) {
    case 'mp4a': {
      const esds = findEsds(bytes, children);
      if (esds === null) return { ...info, codecName: 'AAC' };
      const descriptor = parseEsds(bytes, esds);
      if (descriptor === null) return { ...info, codecName: 'AAC' };
      if (descriptor.objectType === 0x6b || descriptor.objectType === 0x69) {
        return { ...info, codecName: 'MP3', codec: 'mp3' };
      }
      const asc = descriptor.specificInfo;
      const aac = asc === null ? null : parseAudioSpecificConfig(asc);
      if (aac === null || asc === null) return { ...info, codecName: 'AAC' };
      return {
        ...info,
        codecName: aac.name,
        codec: aac.codec,
        description: asc,
        sampleRate: aac.sampleRate || sampleRate,
        channels: aac.channels || channels,
      };
    }
    case 'Opus': {
      const dOps = children.find((box) => box.type === 'dOps');
      const head = dOps === undefined ? null : opusHeadFromDops(bytes.subarray(dOps.contentStart, dOps.end));
      return { ...info, codecName: 'Opus', codec: 'opus', description: head ?? undefined, sampleRate: 48000 };
    }
    case 'fLaC': {
      const dfLa = children.find((box) => box.type === 'dfLa');
      if (dfLa === undefined) return { ...info, codecName: 'FLAC' };
      const blocks = bytes.subarray(dfLa.contentStart + 4, dfLa.end);
      const description = new Uint8Array(4 + blocks.length);
      description.set([0x66, 0x4c, 0x61, 0x43], 0); // "fLaC"
      description.set(blocks, 4);
      return { ...info, codecName: 'FLAC', codec: 'flac', description };
    }
    case '.mp3':
    case 'mp3 ':
      return { ...info, codecName: 'MP3', codec: 'mp3' };
    case 'ac-3':
      return { ...info, codecName: 'AC-3 (Dolby Digital)' };
    case 'ec-3':
      return { ...info, codecName: 'E-AC-3 (Dolby Digital Plus)' };
    case 'alac':
      return { ...info, codecName: 'ALAC' };
    // AMR de los .3gp de los móviles: siempre a 8 kHz (banda estrecha) o 16 kHz (ancha).
    case 'samr':
      return { ...info, codecName: 'AMR-NB', sampleRate: 8000, channels: 1 };
    case 'sawb':
      return { ...info, codecName: 'AMR-WB', sampleRate: 16000, channels: 1 };
    default:
      return { ...info, codecName: `«${entry.type.trim()}»` };
  }
}

/**
 * Altavoces de los canales según la caja `chan` (AudioChannelLayout de Core Audio). Solo se
 * aplica a lo que se decodifica aquí (PCM y ADPCM), cuyos canales van en el orden del archivo:
 * los decodificadores de WebCodecs ya entregan los suyos en el orden de WAVE.
 * @param {AudioTrackInfo} track
 * @param {Uint8Array} bytes
 * @param {SoundFields} sound
 * @returns {AudioTrackInfo}
 */
function withPositions(track, bytes, sound) {
  const chan = sound.children.find((box) => box.type === 'chan');
  // Caja completa: versión y banderas (4 bytes) y la estructura de Core Audio.
  const positions = chan === undefined ? undefined : positionsFromCoreAudioLayout(bytes.subarray(chan.contentStart + 4, chan.end), track.channels);
  return positions === undefined ? track : { ...track, channelPositions: positions };
}

/**
 * La caja esds puede estar directamente en la entrada o dentro de `wave` (QuickTime).
 * @param {Uint8Array} bytes
 * @param {Box[]} children
 * @returns {Box | null}
 */
function findEsds(bytes, children) {
  for (const box of children) {
    if (box.type === 'esds') return box;
    if (box.type === 'wave') {
      const inner = findBox(bytes, box.contentStart, box.end, 'esds');
      if (inner !== null) return inner;
    }
  }
  return null;
}

/**
 * Lee ES_Descriptor → DecoderConfigDescriptor → DecoderSpecificInfo.
 * @param {Uint8Array} bytes
 * @param {Box} esds
 * @returns {{ objectType: number, specificInfo: Uint8Array | null } | null}
 */
function parseEsds(bytes, esds) {
  const c = new BinaryCursor(bytes, esds.contentStart + 4);
  const end = esds.end;
  /** @returns {{ tag: number, size: number }} */
  const descriptor = () => {
    const tag = c.u8();
    let size = 0;
    for (let i = 0; i < 4; i++) {
      const b = c.u8();
      size = (size << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return { tag, size };
  };
  if (c.position >= end || descriptor().tag !== 0x03) return null;
  c.skip(2); // ES_ID
  const flags = c.u8();
  if (flags & 0x80) c.skip(2);
  if (flags & 0x40) c.skip(c.u8());
  if (flags & 0x20) c.skip(2);
  if (c.position >= end || descriptor().tag !== 0x04) return null;
  const objectType = c.u8();
  c.skip(12);
  /** @type {Uint8Array | null} */
  let specificInfo = null;
  if (c.position < end) {
    const d = descriptor();
    if (d.tag === 0x05 && c.position + d.size <= end) specificInfo = bytes.slice(c.position, c.position + d.size);
  }
  return { objectType, specificInfo };
}

/**
 * Muestras de nuestra pista dentro de un fragmento (moof).
 * @param {Uint8Array} moof  La caja completa.
 * @param {number} moofOffset  Posición absoluta del moof en el archivo.
 * @param {ParsedTrack} track
 * @param {number} startTime  Tiempo de continuación si el fragmento no trae tfdt.
 * @returns {{ offsets: number[], sizes: number[], times: number[], endTime: number }}
 */
function parseFragment(moof, moofOffset, track, startTime) {
  /** @type {number[]} */
  const offsets = [];
  /** @type {number[]} */
  const sizes = [];
  /** @type {number[]} */
  const times = [];
  let time = startTime;
  const root = listBoxes(moof, 0, moof.length)[0];
  if (root === undefined) return { offsets, sizes, times, endTime: time };

  for (const traf of listBoxes(moof, root.contentStart, root.end)) {
    if (traf.type !== 'traf') continue;
    const parts = listBoxes(moof, traf.contentStart, traf.end);
    const tfhd = parts.find((box) => box.type === 'tfhd');
    if (tfhd === undefined) continue;
    const h = new BinaryCursor(moof, tfhd.contentStart);
    const tfhdFlags = h.u32() & 0xffffff;
    if (h.u32() !== track.trackId) continue;
    let base = moofOffset;
    if (tfhdFlags & 0x01) base = h.u64();
    if (tfhdFlags & 0x02) h.skip(4);
    const defaultDuration = tfhdFlags & 0x08 ? h.u32() : track.defaults.duration;
    const defaultSize = tfhdFlags & 0x10 ? h.u32() : track.defaults.size;

    const tfdt = parts.find((box) => box.type === 'tfdt');
    if (tfdt !== undefined) {
      const t = new BinaryCursor(moof, tfdt.contentStart);
      const version = t.u8();
      t.skip(3);
      time = version === 1 ? t.u64() : t.u32();
    }

    let dataPosition = base;
    for (const trun of parts) {
      if (trun.type !== 'trun') continue;
      const r = new BinaryCursor(moof, trun.contentStart);
      const flags = r.u32() & 0xffffff;
      const count = r.u32();
      if (flags & 0x01) dataPosition = base + r.i32();
      if (flags & 0x04) r.skip(4);
      for (let i = 0; i < count; i++) {
        const duration = flags & 0x100 ? r.u32() : defaultDuration;
        const size = flags & 0x200 ? r.u32() : defaultSize;
        if (flags & 0x400) r.skip(4);
        if (flags & 0x800) r.skip(4);
        offsets.push(dataPosition);
        sizes.push(size);
        times.push(time);
        dataPosition += size;
        time += duration;
      }
    }
  }
  return { offsets, sizes, times, endTime: time };
}
