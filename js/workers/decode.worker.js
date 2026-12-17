// @ts-check
import { BlobReader } from '../media/blob-reader.js';
import { blockCodecFor } from '../media/block-codec.js';
import { parseMp3FrameHeader } from '../media/codecs/mp3-header.js';
import { SNIFF_BYTES, amrStreamInfo, detectContainer } from '../media/container-sniffer.js';
import { openDemuxer } from '../media/open-demuxer.js';
import { ReadAheadReader } from '../media/read-ahead-reader.js';
import { BlockDecoder } from '../pipeline/decoding/block-decoder.js';
import { planDecoding } from '../pipeline/decoding/decode-plan.js';
import { ParallelDecoder } from '../pipeline/decoding/parallel-decoder.js';
import { LinkSink } from '../pipeline/decoding/link-sink.js';
import { SequentialDecoder } from '../pipeline/decoding/sequential-decoder.js';
import { NO_TRIM, TrimmingSink, limitAtStreamEnd } from '../pipeline/decoding/trimming-sink.js';
import { EncodeDispatcher } from '../pipeline/encode-dispatcher.js';
import { EncodingRoute } from '../pipeline/encoding-route.js';
import { fallbackHint } from '../pipeline/fallback-hint.js';
import { Mp3CopyTally, mp3CopyBitrate, openingBatches } from '../pipeline/mp3-copy.js';
import { Pulse } from '../shared/pulse.js';
/** @import { AudioDemuxer, AudioTrackInfo, SampleBatch } from '../media/audio-track.js' */
/** @import { ByteSource } from '../media/byte-source.js' */
/** @import { DetectedContainer } from '../media/container-sniffer.js' */
/** @import { Mp3FrameHeader } from '../media/codecs/mp3-header.js' */
/** @import { Backpressure, ChunkFactory, DecoderFactory } from '../pipeline/decoding/decoding-types.js' */
/** @import { DecodeEvent, DecodeRequest, DecodeStartMessage, DecoderKind } from './protocol.js' */

/**
 * Lo que necesita quien entrega PCM al camino de codificación.
 * @typedef {object} DecodeStage
 * @property {TrimmingSink} sink  El camino de codificación, con el recorte de la pista.
 * @property {EncodingRoute} route  El camino sin recorte (para las pistas encadenadas).
 * @property {Backpressure} backpressure
 * @property {(bytePosition: number) => void} onProgress
 */

/**
 * Worker de decodificación: lleva la conversión desde el archivo hasta los codificadores.
 *
 * Demultiplexa el contenedor, decodifica con el AudioDecoder nativo (WebCodecs), mezcla los
 * canales a los de salida, corta el PCM en segmentos y los reparte entre los workers de
 * codificación por sus MessagePort. Al hilo principal solo le llegan avisos de avance y los
 * segmentos MP3 ya codificados: el PCM nunca pasa por él.
 *
 * Con AAC-LC y Opus, y núcleos de sobra, decodifica por tramos con varios AudioDecoder a
 * la vez (ver decode-plan.js); si el navegador no se comporta como se espera, sigue de
 * corrido desde donde se quedó.
 *
 * Si el audio ya es MP3 y la copia cumple los ajustes pedidos, no decodifica nada: envía los
 * frames originales tal cual (sin pérdida adicional y a la velocidad de lectura).
 *
 * Si el audio es PCM sin comprimir (WAV, AIFF, o dentro de MOV/MP4 o Matroska) o ADPCM (de
 * Microsoft o IMA, en WAV, AIFF-C, MOV o Matroska), se decodifica aquí mismo por bloques
 * (BlockDecoder) y sigue el mismo camino, con la misma contrapresión. No hace falta WebCodecs.
 *
 * Si el contenedor dice cuánto audio sobra al principio o al final (el retardo del
 * codificador, el relleno del último paquete), se recorta (TrimmingSink): la duración sale
 * exacta. Si el archivo encadena varias pistas (Ogg), se decodifican todas, una tras otra,
 * cada una con su configuración, hacia el mismo MP3.
 *
 * Lee MP4/MOV, WebM/Matroska, Ogg, WAV, AIFF y los flujos sin contenedor de MP3, AAC (ADTS)
 * y FLAC. Si el contenedor o el códec no se pueden tratar aquí, o el decodificador rechaza
 * el audio antes de dar una sola muestra, responde `unsupported` y el hilo principal
 * recurre a Web Audio.
 *
 * Atiende una conversión a la vez. Tras una que termina limpia (`done` o `unsupported`)
 * acepta otra: reutilizar el worker ahorra arrancarlo y, sobre todo, conserva el código ya
 * optimizado por el compilador JIT. Si algo falla, el hilo principal lo termina.
 */

/** Segmentos en cola por worker de codificación a partir de los cuales se frena la decodificación. */
const QUEUE_PER_ENCODER = 2;
/** Intervalo mínimo entre avisos de avance de lectura. */
const PROGRESS_INTERVAL_MS = 50;

const scope = /** @type {DedicatedWorkerGlobalScope} */ (/** @type {unknown} */ (self));

/**
 * @param {DecodeEvent} message
 * @param {Transferable[]} [transfer]
 */
function post(message, transfer = []) {
  scope.postMessage(message, transfer);
}

/** @type {DecoderFactory} */
const createDecoder = (callbacks) => new AudioDecoder(callbacks);

/** @type {ChunkFactory} */
const createChunk = (timestamp, data) => new EncodedAudioChunk({ type: 'key', timestamp, data });

/**
 * Devuelve primero los lotes ya leídos y después el resto.
 * @param {ReadonlyArray<SampleBatch>} read
 * @param {AsyncGenerator<SampleBatch, void, void>} rest
 * @returns {AsyncGenerator<SampleBatch, void, void>}
 */
async function* prepend(read, rest) {
  yield* read;
  yield* rest;
}

/**
 * Configuración de WebCodecs para una pista, o null si su códec no tiene correspondencia.
 * @param {AudioTrackInfo} track
 * @returns {AudioDecoderConfig | null}
 */
function webCodecsConfig(track) {
  if (track.codec === null) return null;
  /** @type {AudioDecoderConfig} */
  const config = { codec: track.codec, sampleRate: track.sampleRate, numberOfChannels: track.channels };
  if (track.description !== undefined) config.description = track.description;
  return config;
}

/**
 * Copia las muestras de un lote, una tras otra, en un búfer propio transferible.
 * @param {SampleBatch} batch
 * @returns {Uint8Array<ArrayBuffer>}
 */
function gatherSamples(batch) {
  let total = 0;
  for (const size of batch.sizes) total += size;
  const bytes = new Uint8Array(total);
  let at = 0;
  for (let i = 0; i < batch.sizes.length; i++) {
    bytes.set(batch.data.subarray(batch.offsets[i], batch.offsets[i] + batch.sizes[i]), at);
    at += batch.sizes[i];
  }
  return bytes;
}

class DecodeTask {
  /** @param {DecodeStartMessage} request */
  constructor(request) {
    /** @private @readonly */
    this.request = request;
    /** @private */
    this.lastProgressAt = 0;
    /** @private @type {EncodingRoute | null} Camino del PCM, para informar de las muestras de salida. */
    this.route = null;
  }

  async run() {
    const request = this.request;
    const reader = new ReadAheadReader(new BlobReader(request.file));
    const head = await reader.read(0, SNIFF_BYTES);
    const kind = detectContainer(head);
    if (kind === 'unknown' || kind === 'asf' || kind === 'amr') {
      // Sin lector propio. De AMR se sabe al menos el códec y la frecuencia por su firma.
      const amr = amrStreamInfo(head);
      const codecName = kind === 'asf' ? 'WMA (Windows Media)' : (amr?.codecName ?? null);
      post({ type: 'unsupported', codecName, sampleRate: amr?.sampleRate ?? null, fallback: fallbackHint(kind, null) });
      return;
    }

    /** @type {AudioDemuxer} */
    let demuxer;
    try {
      demuxer = await openDemuxer(kind, reader);
    } catch {
      post({ type: 'unsupported', codecName: null, sampleRate: null, fallback: fallbackHint(kind, null) });
      return;
    }

    const track = demuxer.audioTrack;
    if (track === null) {
      post({ type: 'error', code: 'no-audio', detail: 'El contenedor no tiene pistas de audio.' });
      return;
    }
    post({
      type: 'track',
      track: {
        container: track.container,
        codecName: track.codecName,
        sampleRate: track.sampleRate,
        channels: track.channels,
        durationSeconds: track.durationSeconds,
      },
    });
    const codec = blockCodecFor(track);
    if (codec !== null) {
      await this.encodeFrom(kind, track, reader, track.adpcm !== undefined ? 'ADPCM' : 'PCM', async (stage) => {
        await new BlockDecoder({ codec, sampleRate: track.sampleRate, channels: track.channels, ...stage }).run(demuxer.samples());
        return 1;
      });
      return;
    }
    if (track.codec === null) {
      this.postUnsupported(kind, track);
      return;
    }

    let batches = demuxer.samples();
    if (track.codec === 'mp3') {
      const opening = await openingBatches(batches, track);
      batches = prepend(opening, batches);
      const head = opening[0];
      const header = head === undefined ? null : parseMp3FrameHeader(head.data, head.offsets[0]);
      const bitrateKbps = header === null ? 0 : mp3CopyBitrate(track, header, request, opening);
      if (header !== null && bitrateKbps > 0) {
        await this.copy(header, track, bitrateKbps, batches, reader);
        return;
      }
    }
    // La copia de un MP3 no decodifica nada; para lo demás hace falta WebCodecs.
    if (typeof AudioDecoder === 'undefined') {
      this.postUnsupported(kind, track);
      return;
    }

    const config = /** @type {AudioDecoderConfig} */ (webCodecsConfig(track));
    const support = await AudioDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
    if (!support.supported) {
      this.postUnsupported(kind, track);
      return;
    }
    const firstBatches = batches;
    await this.encodeFrom(kind, track, reader, 'WebCodecs', (stage) => this.decodeWithWebCodecs(config, demuxer, firstBatches, stage));
  }

  /**
   * Avisa de que el worker no puede con el archivo y de cómo puede seguir Web Audio.
   * @private
   * @param {DetectedContainer} kind
   * @param {AudioTrackInfo} track
   */
  postUnsupported(kind, track) {
    post({ type: 'unsupported', codecName: track.codecName, sampleRate: track.sampleRate > 0 ? track.sampleRate : null, fallback: fallbackHint(kind, track) });
  }

  /**
   * Monta el camino del PCM hasta los codificadores, lo alimenta con `decode` y espera a que
   * se codifiquen todos los segmentos.
   * @private
   * @param {DetectedContainer} kind
   * @param {AudioTrackInfo} track
   * @param {ByteSource} reader
   * @param {DecoderKind} decoderKind
   * @param {(stage: DecodeStage) => Promise<number>} decode  Entrega todo el PCM y devuelve
   *   cuántos decodificadores trabajaron a la vez.
   */
  async encodeFrom(kind, track, reader, decoderKind, decode) {
    const request = this.request;
    const pulse = new Pulse();
    /** @type {EncodingRoute | null} */
    let route = null;
    const dispatcher = new EncodeDispatcher(request.encoders, {
      onEncoded: (segmentIndex, bytes, frames, engine) => post({ type: 'part', segmentIndex, bytes, frames, engine }, [bytes.buffer]),
      onPlanesReturned: (planes) => route?.recycle(planes),
      // El hilo principal termina la conversión (y este worker) al recibir el error.
      onFailure: (detail) => post({ type: 'error', code: 'encode-failed', detail }),
      onSettled: () => pulse.notify(),
    });
    const encodingRoute = new EncodingRoute({
      request,
      encoders: dispatcher.size,
      durationSeconds: track.durationSeconds,
      channelPositions: track.channelPositions,
      submit: (job) => dispatcher.submit(job),
      onFormat: (format, sourceSampleRate, sourceChannels) => post({ type: 'format', format, sourceSampleRate, sourceChannels }),
    });
    route = encodingRoute;
    this.route = encodingRoute;
    /** @type {Backpressure} */
    const backpressure = {
      saturated: () => dispatcher.queued >= dispatcher.size * QUEUE_PER_ENCODER,
      pulse,
    };
    /** @param {number} bytePosition */
    const onProgress = (bytePosition) => this.reportProgress(bytePosition, reader.size, false);
    const sink = new TrimmingSink(encodingRoute, track.trim ?? NO_TRIM);
    let decoders = 0;
    try {
      decoders = await decode({ sink, route: encodingRoute, backpressure, onProgress });
    } catch (error) {
      // Si falla antes de dar una sola muestra (un archivo que el decodificador rechaza de
      // entrada), Web Audio aún puede leerlo: se responde `unsupported` en lugar de un error.
      if (!encodingRoute.started) {
        dispatcher.close();
        this.postUnsupported(kind, track);
        return;
      }
      throw error;
    }

    if (!encodingRoute.started) {
      post({ type: 'error', code: 'no-audio', detail: 'La pista de audio no produjo muestras.' });
      return;
    }
    encodingRoute.finish();
    this.reportProgress(reader.size, reader.size, true);
    while (dispatcher.outstanding > 0) {
      await pulse.wait();
    }
    dispatcher.close();
    post({ type: 'done', outputSamples: encodingRoute.outputSamples, segments: encodingRoute.segments, decoders, decoder: decoderKind });
  }

  /**
   * Decodifica con WebCodecs: por tramos con varios decodificadores si el plan lo permite y,
   * si no (o si el navegador no se comporta como se espera), de corrido.
   * @private
   * @param {AudioDecoderConfig} config
   * @param {AudioDemuxer} demuxer
   * @param {AsyncGenerator<SampleBatch, void, void>} firstBatches
   * @param {DecodeStage} stage
   * @returns {Promise<number>} Decodificadores que trabajaron a la vez.
   */
  async decodeWithWebCodecs(config, demuxer, firstBatches, stage) {
    const { sink, backpressure, onProgress } = stage;
    const plan = planDecoding(config.codec, this.request.cores);
    let batches = limitAtStreamEnd(firstBatches, sink);
    let skipFrames = 0;
    let decoders = 1;
    if (plan.decoders > 1) {
      const parallel = new ParallelDecoder({ config, plan, createDecoder, createChunk, sink, backpressure, onProgress });
      const outcome = await parallel.run(batches);
      if (outcome.kind === 'complete') {
        decoders = plan.decoders;
      } else {
        // Se retoma de corrido desde el principio, sin volver a entregar lo ya entregado.
        skipFrames = outcome.emittedFrames;
        batches = limitAtStreamEnd(demuxer.samples(), sink);
      }
    }
    if (decoders === 1) {
      const decoder = new SequentialDecoder({ config, createDecoder, createChunk, sink, backpressure, onProgress, skipFrames });
      await decoder.run(batches);
    }
    await this.decodeChainedLinks(demuxer, stage);
    return decoders;
  }

  /**
   * Las pistas encadenadas tras la primera (Ogg): cada una con su decodificador, su
   * configuración y su recorte, de corrido, hacia el mismo camino de codificación.
   * @private
   * @param {AudioDemuxer} demuxer
   * @param {DecodeStage} stage
   */
  async decodeChainedLinks(demuxer, stage) {
    if (demuxer.nextLink === undefined) return;
    const { backpressure, onProgress } = stage;
    for (let link = await demuxer.nextLink(); link !== null; link = await demuxer.nextLink()) {
      const config = webCodecsConfig(link.track);
      const support = config === null ? { supported: false } : await AudioDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
      if (config === null || !support.supported) {
        throw new Error(`El archivo encadena una pista en ${link.track.codecName} que este navegador no decodifica.`);
      }
      const sink = new TrimmingSink(new LinkSink(stage.route), link.track.trim ?? NO_TRIM);
      const decoder = new SequentialDecoder({ config, createDecoder, createChunk, sink, backpressure, onProgress, skipFrames: 0 });
      await decoder.run(limitAtStreamEnd(link.samples(), sink));
    }
  }

  /**
   * Envía los frames MP3 originales sin decodificarlos, con su cabecera Xing/Info/VBRI
   * delante si la tenían (la duración exacta, la tabla para saltar en un VBR y los datos de
   * LAME para reproducir sin huecos siguen valiendo: los frames son los mismos). Si no la
   * tenían y el bitrate resulta variable, al final se escribe una (`mp3-header`).
   * @private
   * @param {Mp3FrameHeader} header  Cabecera del primer frame de audio.
   * @param {AudioTrackInfo} track
   * @param {number} bitrateKbps  Bitrate (la media, si es variable).
   * @param {AsyncGenerator<SampleBatch, void, void>} batches
   * @param {ByteSource} reader
   */
  async copy(header, track, bitrateKbps, batches, reader) {
    const leading = track.leadingFrame;
    post({
      type: 'copy',
      source: {
        sampleRate: header.sampleRate,
        channels: header.channels,
        bitrateKbps: Math.round(bitrateKbps),
        variableBitrate: track.variableBitrate === true,
        stereoMode: header.channelMode === 'joint' ? 'joint' : 'stereo',
        samplesPerFrame: header.samplesPerFrame,
        exactSamples: leading !== undefined ? (track.trim?.totalFrames ?? null) : null,
      },
    });
    if (leading !== undefined) {
      const bytes = leading.slice();
      post({ type: 'mp3', bytes, frames: 0 }, [bytes.buffer]);
    }
    // Sin cabecera de origen se cuentan los frames, por si el flujo resulta variable.
    const tally = leading === undefined ? new Mp3CopyTally() : null;
    for await (const batch of batches) {
      tally?.add(batch);
      const bytes = gatherSamples(batch);
      post({ type: 'mp3', bytes, frames: batch.sizes.length }, [bytes.buffer]);
      this.reportProgress(batch.bytePosition, reader.size, false);
    }
    const written = tally?.leadingFrame(header.sampleRate, header.samplesPerFrame) ?? null;
    if (written !== null) {
      post({ type: 'mp3-header', bytes: written.bytes, averageBitrateKbps: written.averageBitrateKbps }, [written.bytes.buffer]);
    }
    this.reportProgress(reader.size, reader.size, true);
    post({ type: 'done', outputSamples: 0, segments: 0, decoders: 0, decoder: null });
  }

  /**
   * Avisa del avance, como mucho cada PROGRESS_INTERVAL_MS salvo que se fuerce.
   * @private
   * @param {number} bytesRead
   * @param {number} totalBytes
   * @param {boolean} force
   */
  reportProgress(bytesRead, totalBytes, force) {
    const now = performance.now();
    if (!force && now - this.lastProgressAt < PROGRESS_INTERVAL_MS) return;
    this.lastProgressAt = now;
    post({ type: 'progress', bytesRead, totalBytes, outputSamples: this.route?.outputSamples ?? 0 });
  }
}

/** @type {DecodeTask | null} */
let task = null;

/** @param {MessageEvent<DecodeRequest>} event */
scope.onmessage = (event) => {
  const message = event.data;
  if (message.type !== 'start' || task !== null) return;
  const current = new DecodeTask(message);
  task = current;
  current.run().then(
    () => {
      if (task === current) task = null;
    },
    (error) => {
      post({ type: 'error', code: 'decode-failed', detail: error instanceof Error ? error.message : String(error) });
    },
  );
};
