// @ts-check
import { AttackDetector } from './attack-detector.js';
import { BitAllocator } from './bit-allocator.js';
import { BitWriter } from './bit-writer.js';
import { BlockPlanner } from './block-planner.js';
import { ByteSink } from './byte-sink.js';
import {
  BITRATES_KBPS,
  BLOCK_TYPE,
  CHANNEL_MODE,
  DECODER_BUFFER_BYTES,
  GRANULE_SIZE,
  MAX_MAIN_DATA_BEGIN,
  SAMPLES_PER_FRAME,
  SAMPLES_PER_SUBBAND,
  SAMPLE_RATE_CODES,
  SCALEFACTOR_BANDS_LONG,
  SCALEFACTOR_BANDS_SHORT,
  SUBBANDS,
} from './constants.js';
import { FrameAssembler } from './frame-assembler.js';
import { HEADER_BYTES, sideInfoBytes, writeFrameHeader, writeSideInfo } from './frame-header.js';
import { GranuleInfo } from './granule-info.js';
import { Lowpass, lowpassCutoff } from './lowpass.js';
import { HybridMdct } from './mdct.js';
import { MAX_OUTER_ITERATIONS, NoiseAllocator } from './noise-allocator.js';
import { sanitizeSamples } from './pcm-guard.js';
import { PolyphaseAnalysis } from './polyphase-filterbank.js';
import { PsychoacousticModel } from './psychoacoustic-model.js';
import { writeScalefactors } from './scalefactors.js';
import { accumulateStereoEnergy, applyMidSide, prefersMidSide } from './stereo-coding.js';

/**
 * @typedef {'joint' | 'stereo'} StereoMode
 *
 * Esfuerzo del bucle de ruido:
 *  - 'standard': bucle completo; amplifica las bandas con ruido audible hasta 18 vueltas.
 *  - 'fast': una sola vuelta, sin amplificar bandas: el paso global más fino que cabe. Va
 *    1.5–1.8 veces más rápido y, con el medidor de NMR del proyecto, no empeora el ruido;
 *    falta confirmarlo con escucha a ciegas, por eso no es el modo por defecto.
 * @typedef {'standard' | 'fast'} EncoderSpeed
 *
 * @typedef {object} Mp3EncoderOptions
 * @property {number} sampleRate  32000, 44100 o 48000.
 * @property {1 | 2} channels
 * @property {number} bitrateKbps  Uno de los bitrates de MPEG-1 Layer III (32..320).
 * @property {StereoMode} [stereoMode]  'joint' (M/S adaptativo, por defecto) o 'stereo'.
 * @property {EncoderSpeed} [speed]  'standard' por defecto.
 */

/** Vueltas del bucle de ruido según el esfuerzo. */
const NOISE_LOOP_ITERATIONS = Object.freeze({ standard: MAX_OUTER_ITERATIONS, fast: 1 });

/**
 * Contexto que `encode` necesita alrededor de los frames a codificar: dos frames antes (el
 * historial del detector de ataques; el segundo sirve también para cebar el banco de
 * filtros) y uno después (la anticipación del plan de bloques).
 */
export const CONTEXT_BEFORE_FRAMES = 2;
export const CONTEXT_AFTER_FRAMES = 1;

/** Huecos de umbral por gránulo y canal: 22 bandas largas o 13 × 3 cortas. */
const THRESHOLD_SLOTS = 39;

/**
 * Codificador MPEG-1 Layer III CBR (32, 44.1 y 48 kHz; mono o estéreo).
 *
 * Cadena por frame:
 *  1. Detección de ataques y plan de bloques (largo, inicio, corto, parada).
 *  2. Banco polifásico → MDCT híbrida con la ventana del plan → paso bajo según el bitrate.
 *  3. Modelo psicoacústico por canal: ruido permitido por banda y entropía perceptual.
 *  4. Decisión M/S (con umbrales conservadores para no destapar ruido entre canales).
 *  5. Reparto de bits por gránulo y canal según la entropía perceptual y el depósito.
 *  6. Bucle de ruido por canal (factores de escala + paso global) → Huffman.
 *  7. Cabecera, información lateral y depósito de bits.
 *
 * Pensado para codificar por segmentos en paralelo: `begin(n)` sitúa el codificador en el
 * frame global n, `prime` calienta el banco de filtros con el frame anterior y `encode`
 * mira hasta dos frames atrás y uno adelante en el PCM para planificar los bloques, de
 * forma que la secuencia de ventanas coincide en las fronteras entre segmentos.
 */
export class Mp3Encoder {
  /** @param {Mp3EncoderOptions} options */
  constructor(options) {
    const { sampleRate, channels, bitrateKbps } = options;
    const sampleRateCode = SAMPLE_RATE_CODES.get(sampleRate);
    const longBands = SCALEFACTOR_BANDS_LONG.get(sampleRate);
    const shortBands = SCALEFACTOR_BANDS_SHORT.get(sampleRate);
    if (sampleRateCode === undefined || longBands === undefined || shortBands === undefined) {
      throw new RangeError(`Frecuencia no soportada por MPEG-1 Layer III: ${sampleRate} Hz`);
    }
    const bitrateIndex = BITRATES_KBPS.indexOf(bitrateKbps);
    if (bitrateIndex < 1) throw new RangeError(`Bitrate no válido para MPEG-1 Layer III: ${bitrateKbps} kbps`);
    if (channels !== 1 && channels !== 2) throw new RangeError(`Solo se admiten 1 o 2 canales (recibido: ${channels})`);

    /** @readonly */
    this.sampleRate = sampleRate;
    /** @readonly */
    this.channels = channels;
    /** @readonly */
    this.bitrateKbps = bitrateKbps;
    /** @private @readonly */
    this.stereoMode = options.stereoMode ?? 'joint';
    /** @readonly */
    this.speed = options.speed ?? 'standard';
    const noiseLoopIterations = NOISE_LOOP_ITERATIONS[this.speed];
    if (noiseLoopIterations === undefined) throw new RangeError(`Esfuerzo desconocido: ${this.speed}`);
    /** @private @readonly */
    this.bitrateIndex = bitrateIndex;
    /** @private @readonly */
    this.sampleRateCode = sampleRateCode;
    /** @private @readonly */
    this.channelMode = channels === 1 ? CHANNEL_MODE.MONO : this.stereoMode === 'joint' ? CHANNEL_MODE.JOINT_STEREO : CHANNEL_MODE.STEREO;
    /** @private @readonly */
    this.sideInfoLength = sideInfoBytes(channels);

    const numerator = 144000 * bitrateKbps;
    /** @private @readonly */
    this.frameBytesBase = Math.floor(numerator / sampleRate);
    /** @private @readonly */
    this.paddingRemainder = numerator - this.frameBytesBase * sampleRate;
    /** @private */
    this.paddingAccumulator = 0;
    const largestFrame = this.frameBytesBase + (this.paddingRemainder > 0 ? 1 : 0);
    /** @private @readonly Límite del depósito en bytes (main_data_begin y búfer del decodificador). */
    this.reservoirLimit = Math.max(0, Math.min(MAX_MAIN_DATA_BEGIN, DECODER_BUFFER_BYTES - largestFrame));

    const perChannel = /** @template T @param {() => T} make @returns {T[]} */ (make) => Array.from({ length: channels }, make);
    /** @private */
    this.analysis = perChannel(() => new PolyphaseAnalysis());
    /** @private */
    this.detectors = perChannel(() => new AttackDetector());
    /** @private */
    this.psychoacoustics = perChannel(() => new PsychoacousticModel(sampleRate, longBands, shortBands));
    /** @private */
    this.quantizers = perChannel(() => new NoiseAllocator(longBands, shortBands, noiseLoopIterations));
    /** @private */
    this.mdct = new HybridMdct(shortBands);
    /** @private */
    this.lowpass = new Lowpass(lowpassCutoff(bitrateKbps, channels, sampleRate), sampleRate, shortBands);
    /** @private */
    this.bitAllocator = new BitAllocator(channels);
    /** @private Muestras de subbanda de dos gránulos por canal (anterior y actual, alternados). */
    this.subbands = perChannel(() => new Float64Array(2 * GRANULE_SIZE));
    /** @private */
    this.previousSlot = 0;
    /** @private */
    this.subbandBlock = new Float64Array(SUBBANDS);
    /** @private Líneas de frecuencia de los dos gránulos del frame, por canal. */
    this.xr = perChannel(() => new Float64Array(2 * GRANULE_SIZE));
    /** @private Ruido permitido [gránulo][canal]. */
    this.xmin = [0, 1].map(() => perChannel(() => new Float64Array(THRESHOLD_SLOTS)));
    /** @private Entropía perceptual [gránulo][canal]. */
    this.pe = [0, 1].map(() => new Float64Array(channels));
    /** @private */
    this.blockTypes = new Int32Array(2);
    /** @private */
    this.targets = new Int32Array(channels);
    /** @private */
    this.stereoEnergy = new Float64Array(4);
    /** @private [gránulo][canal] */
    this.granules = [0, 1].map(() => perChannel(() => new GranuleInfo()));
    /** @private 4 gránulo-canal × 4095 bits caben de sobra en 2 KiB. */
    this.mainData = new BitWriter(4096);
    /** @private */
    this.frameHead = new BitWriter(64);
    /** @private Campos de cabecera: se reutiliza el objeto y solo cambian padding y modeExtension. */
    this.headerFields = {
      bitrateIndex: this.bitrateIndex,
      sampleRateCode: this.sampleRateCode,
      padding: 0,
      channelMode: this.channelMode,
      modeExtension: 0,
    };
    /** @private */
    this.sink = new ByteSink();
    /** @private */
    this.assembler = new FrameAssembler(this.sink);
  }

  /**
   * Reinicia el estado para empezar un flujo (o un segmento) en el frame global indicado.
   * @param {number} [frameIndex]
   */
  begin(frameIndex = 0) {
    for (const filter of this.analysis) filter.reset();
    for (const buffer of this.subbands) buffer.fill(0);
    for (const model of this.psychoacoustics) model.reset();
    for (const quantizer of this.quantizers) quantizer.reset();
    this.bitAllocator.reset();
    this.previousSlot = 0;
    this.assembler.reset();
    this.sink.clear();
    this.paddingAccumulator = this.paddingRemainder === 0 ? 0 : (frameIndex * this.paddingRemainder) % this.sampleRate;
  }

  /**
   * Pasa un frame (1152 muestras por canal) por el banco de filtros sin codificarlo, para
   * que el siguiente frame tenga el mismo historial que en una codificación continua.
   * @param {ReadonlyArray<Float32Array>} pcm  Un arreglo por canal.
   * @param {number} offset
   */
  prime(pcm, offset) {
    for (let gr = 0; gr < 2; gr++) {
      const slot = 1 - this.previousSlot;
      for (let ch = 0; ch < this.channels; ch++) this.analyzeGranule(ch, pcm[ch], offset + gr * GRANULE_SIZE, slot);
      this.previousSlot = slot;
    }
  }

  /**
   * Codifica `frameCount` frames completos a partir de `offset`. El planificador de bloques
   * lee además hasta dos frames antes y uno después; fuera del arreglo se asume silencio.
   * @param {ReadonlyArray<Float32Array>} pcm  Un arreglo por canal, valores en [-1, 1].
   * @param {number} offset
   * @param {number} frameCount
   */
  encode(pcm, offset, frameCount) {
    const planner = new BlockPlanner((granule) => this.hasAttack(pcm, offset + granule * GRANULE_SIZE));
    for (let f = 0; f < frameCount; f++) this.encodeFrame(pcm, offset + f * SAMPLES_PER_FRAME, planner, 2 * f);
  }

  /**
   * Cierra el flujo y devuelve los bytes MP3 producidos desde `begin`.
   * @returns {Uint8Array<ArrayBuffer>}
   */
  end() {
    this.assembler.finish();
    return this.sink.take();
  }

  /**
   * Codifica un segmento completo: los planos traen CONTEXT_BEFORE_FRAMES frames de contexto
   * previo, `frameCount` frames a codificar y CONTEXT_AFTER_FRAMES de anticipación. Es la
   * misma operación que `mp3_encode_segment` de la versión WebAssembly.
   *
   * Sanea la entrada en su sitio (ver pcm-guard.js): los planos quedan modificados.
   * @param {ReadonlyArray<Float32Array>} pcm  Un plano por canal.
   * @param {number} startFrame  Índice global del primer frame codificado.
   * @param {number} frameCount
   * @returns {Uint8Array<ArrayBuffer>}
   */
  encodeSegment(pcm, startFrame, frameCount) {
    const samples = (CONTEXT_BEFORE_FRAMES + frameCount + CONTEXT_AFTER_FRAMES) * SAMPLES_PER_FRAME;
    for (let ch = 0; ch < this.channels; ch++) {
      sanitizeSamples(pcm[ch], 0, Math.min(samples, pcm[ch].length));
    }
    this.begin(startFrame);
    this.prime(pcm, (CONTEXT_BEFORE_FRAMES - 1) * SAMPLES_PER_FRAME);
    this.encode(pcm, CONTEXT_BEFORE_FRAMES * SAMPLES_PER_FRAME, frameCount);
    return this.end();
  }

  /**
   * @private
   * @param {ReadonlyArray<Float32Array>} pcm
   * @param {number} granuleStart
   * @returns {boolean}
   */
  hasAttack(pcm, granuleStart) {
    for (let ch = 0; ch < this.channels; ch++) {
      if (this.detectors[ch].hasAttack(pcm[ch], granuleStart)) return true;
    }
    return false;
  }

  /**
   * @private
   * @param {number} ch
   * @param {Float32Array} samples
   * @param {number} offset
   * @param {number} slot  0 o 1.
   */
  analyzeGranule(ch, samples, offset, slot) {
    const filter = this.analysis[ch];
    const out = this.subbands[ch];
    const block = this.subbandBlock;
    const base = slot * GRANULE_SIZE;
    for (let t = 0; t < SAMPLES_PER_SUBBAND; t++) {
      filter.analyze(samples, offset + t * SUBBANDS, block);
      // Compensa la inversión espectral del banco: subbandas impares, instantes impares.
      if ((t & 1) === 0) {
        for (let sb = 0; sb < SUBBANDS; sb++) out[base + sb * SAMPLES_PER_SUBBAND + t] = block[sb];
      } else {
        for (let sb = 0; sb < SUBBANDS; sb += 2) {
          out[base + sb * SAMPLES_PER_SUBBAND + t] = block[sb];
          out[base + (sb + 1) * SAMPLES_PER_SUBBAND + t] = -block[sb + 1];
        }
      }
    }
  }

  /**
   * @private
   * @returns {number}
   */
  nextPadding() {
    if (this.paddingRemainder === 0) return 0;
    const acc = this.paddingAccumulator + this.paddingRemainder;
    if (acc >= this.sampleRate) {
      this.paddingAccumulator = acc - this.sampleRate;
      return 1;
    }
    this.paddingAccumulator = acc;
    return 0;
  }

  /**
   * @private
   * @param {ReadonlyArray<Float32Array>} pcm
   * @param {number} offset
   * @param {BlockPlanner} planner
   * @param {number} granuleBase  Índice del primer gránulo del frame dentro de `encode`.
   */
  encodeFrame(pcm, offset, planner, granuleBase) {
    const nch = this.channels;

    // 1–2. Banco híbrido con la ventana planificada y paso bajo. La MDCT se salta las
    // subbandas cuyas líneas anula el paso bajo.
    for (let gr = 0; gr < 2; gr++) {
      const blockType = planner.typeOf(granuleBase + gr);
      const isShort = blockType === BLOCK_TYPE.SHORT;
      const subbandCount = this.lowpass.subbands(isShort);
      this.blockTypes[gr] = blockType;
      const slot = 1 - this.previousSlot;
      for (let ch = 0; ch < nch; ch++) {
        this.analyzeGranule(ch, pcm[ch], offset + gr * GRANULE_SIZE, slot);
        const sb = this.subbands[ch];
        this.mdct.transform(sb, this.previousSlot * GRANULE_SIZE, sb, slot * GRANULE_SIZE, this.xr[ch], gr * GRANULE_SIZE, blockType, subbandCount);
        this.lowpass.apply(this.xr[ch], gr * GRANULE_SIZE, isShort);
        this.granules[gr][ch].blockType = blockType;
      }
      this.previousSlot = slot;
    }

    // 3. Modelo psicoacústico sobre L/R, solo hasta la última línea que deja el paso bajo.
    const longStop = this.lowpass.stop(false);
    for (let gr = 0; gr < 2; gr++) {
      for (let ch = 0; ch < nch; ch++) {
        this.pe[gr][ch] = this.psychoacoustics[ch].analyze(this.xr[ch], gr * GRANULE_SIZE, this.blockTypes[gr], this.xmin[gr][ch], longStop);
      }
    }

    // 4. Estéreo M/S. El ruido de M y S se reparte por igual en L y R, así que cada banda
    // admite como mucho el menor de los dos umbrales.
    let modeExtension = 0;
    if (nch === 2 && this.stereoMode === 'joint') {
      const energy = this.stereoEnergy;
      energy.fill(0);
      accumulateStereoEnergy(this.xr[0], this.xr[1], 0, 2 * GRANULE_SIZE, energy);
      if (prefersMidSide(energy)) {
        modeExtension = 2;
        applyMidSide(this.xr[0], this.xr[1], 0, 2 * GRANULE_SIZE);
        for (let gr = 0; gr < 2; gr++) {
          const left = this.xmin[gr][0];
          const right = this.xmin[gr][1];
          for (let t = 0; t < THRESHOLD_SLOTS; t++) {
            const m = Math.min(left[t], right[t]);
            left[t] = m;
            right[t] = m;
          }
          for (let ch = 0; ch < 2; ch++) {
            this.pe[gr][ch] = this.psychoacoustics[ch].entropy(this.xr[ch], gr * GRANULE_SIZE, this.blockTypes[gr], this.xmin[gr][ch]);
          }
        }
      }
    }

    // 5. Tamaño del frame y depósito.
    const padding = this.nextPadding();
    const frameBytes = this.frameBytesBase + padding;
    const slotBytes = frameBytes - HEADER_BYTES - this.sideInfoLength;
    const assembler = this.assembler;
    assembler.limitReservoir(this.reservoirLimit);
    const reservoir = assembler.reservoirBytes;

    // 6. Reparto de bits, bucle de ruido y escritura de part2 + part3.
    let reservoirBits = reservoir * 8;
    const meanGranuleBits = (slotBytes * 8) >> 1;
    const reservoirMaxBits = this.reservoirLimit * 8;
    const main = this.mainData;
    main.reset();
    for (let gr = 0; gr < 2; gr++) {
      this.bitAllocator.allocate(meanGranuleBits, reservoirBits, reservoirMaxBits, this.pe[gr], this.targets);
      let used = 0;
      for (let ch = 0; ch < nch; ch++) {
        const info = this.granules[gr][ch];
        const quantizer = this.quantizers[ch];
        const spectrumEnd = this.lowpass.stop(this.blockTypes[gr] === BLOCK_TYPE.SHORT);
        used += quantizer.quantize(this.xr[ch], gr * GRANULE_SIZE, this.xmin[gr][ch], info, this.targets[ch], spectrumEnd);
        writeScalefactors(main, info);
        quantizer.writeHuffman(this.xr[ch], gr * GRANULE_SIZE, info, main);
      }
      reservoirBits += meanGranuleBits - used;
    }
    main.alignToByte();

    // 7. Cabecera, información lateral y depósito.
    const head = this.frameHead;
    head.reset();
    const fields = this.headerFields;
    fields.padding = padding;
    fields.modeExtension = modeExtension;
    writeFrameHeader(head, fields);
    writeSideInfo(head, reservoir, nch, this.granules);
    assembler.pushFrame(head.bytes, head.bytePos, frameBytes);
    assembler.writeMainData(main.bytes, main.bytePos);
    assembler.emitCompleted();
  }
}

export { SAMPLES_PER_FRAME };
