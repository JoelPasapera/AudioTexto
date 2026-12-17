// Codificador MPEG-1 Layer III CBR (32, 44.1 y 48 kHz; mono o estéreo).
// Traducción de mp3-encoder.js y block-planner.js: misma cadena por frame y mismas
// decisiones, de modo que un segmento codificado aquí encaja con los de la versión JS.
#pragma once

#include "analysis.h"
#include "bitstream.h"
#include "common.h"
#include "psycho.h"
#include "quantize.h"

namespace mp3 {

constexpr int CONTEXT_BEFORE_FRAMES = 2;
constexpr int CONTEXT_AFTER_FRAMES = 1;

/** PCM de un segmento: un plano float32 por canal, con `length` muestras válidas. */
struct PcmView {
  const float* planes[MAX_CHANNELS] = {nullptr, nullptr};
  int length = 0;
};

class Mp3Encoder {
 public:
  /** @returns 0 si la configuración es válida; negativo si no. */
  int configure(int sampleRate_, int channels_, int bitrateKbps, bool joint, bool fast) {
    int code = -1;
    if (sampleRate_ == 44100) code = 0;
    if (sampleRate_ == 48000) code = 1;
    if (sampleRate_ == 32000) code = 2;
    if (code < 0) return -1;
    int index = -1;
    for (int i = 1; i < 15; i++) {
      if (BITRATES_KBPS[i] == bitrateKbps) index = i;
    }
    if (index < 0) return -2;
    if (channels_ != 1 && channels_ != 2) return -3;

    sampleRate = sampleRate_;
    channels = channels_;
    stereoJoint = joint;
    bitrateIndex = index;
    sampleRateCode = code;
    channelMode = channels == 1 ? CHANNEL_MODE_MONO : joint ? CHANNEL_MODE_JOINT : CHANNEL_MODE_STEREO;
    sideInfoLength = sideInfoBytes(channels);
    const int numerator = 144000 * bitrateKbps;
    frameBytesBase = numerator / sampleRate;
    paddingRemainder = numerator - frameBytesBase * sampleRate;
    const int largestFrame = frameBytesBase + (paddingRemainder > 0 ? 1 : 0);
    reservoirLimit = max_of(0, min_of(MAX_MAIN_DATA_BEGIN, DECODER_BUFFER_BYTES - largestFrame));

    const uint16_t* longBands = longBandsFor(sampleRate);
    const uint16_t* shortBands = shortBandsFor(sampleRate);
    for (int ch = 0; ch < channels; ch++) {
      psychoacoustics[ch].configure(sampleRate);
      quantizers[ch].configure(longBands, shortBands, fast ? 1 : MAX_OUTER_ITERATIONS);
    }
    mdct.configure(shortBands);
    lowpass.configure(lowpassCutoff(bitrateKbps, channels, sampleRate), sampleRate, shortBands);
    bitAllocator.channels = channels;
    mainData.attach(mainDataBytes);
    frameHead.attach(frameHeadBytes);
    assembler.sink = &sink;
    return 0;
  }

  /** Reinicia el estado para empezar un segmento en el frame global indicado. */
  void begin(int frameIndex) {
    for (int ch = 0; ch < channels; ch++) {
      analysis[ch].reset();
      zero(subbands[ch], 2 * GRANULE_SIZE);
      psychoacoustics[ch].reset();
      quantizers[ch].reset();
      detectors[ch].reset();
    }
    bitAllocator.reset();
    previousSlot = 0;
    assembler.reset();
    sink.length = 0;
    sink.overflow = false;
    paddingAccumulator = paddingRemainder == 0 ? 0 : (int)(((int64_t)frameIndex * paddingRemainder) % sampleRate);
  }

  /** Pasa un frame por el banco de filtros sin codificarlo (cebado del segmento). */
  void prime(const PcmView& pcm, int offset) {
    for (int gr = 0; gr < 2; gr++) {
      const int slot = 1 - previousSlot;
      for (int ch = 0; ch < channels; ch++) analyzeGranule(ch, pcm.planes[ch] + offset + gr * GRANULE_SIZE, slot);
      previousSlot = slot;
    }
  }

  /** Codifica `frameCount` frames desde `offset`; el plan de bloques mira dos frames atrás y uno adelante. */
  void encode(const PcmView& pcm, int offset, int frameCount) {
    plannerReset(pcm, offset);
    for (int f = 0; f < frameCount; f++) encodeFrame(pcm, offset + f * SAMPLES_PER_FRAME, 2 * f);
  }

  /** Cierra el segmento. @returns bytes escritos en el destino, o negativo si algo falló. */
  int end() {
    assembler.finish();
    if (assembler.failed) return -10;
    if (sink.overflow) return -11;
    return sink.length;
  }

  /** Canales configurados (1 o 2). */
  int channelCount() const {
    return channels;
  }

  void setOutput(uint8_t* data, int capacity) {
    sink.data = data;
    sink.capacity = capacity;
  }

 private:
  int sampleRate = 44100;
  int channels = 2;
  bool stereoJoint = true;
  int bitrateIndex = 9;
  int sampleRateCode = 0;
  int channelMode = CHANNEL_MODE_JOINT;
  int sideInfoLength = 32;
  int frameBytesBase = 0;
  int paddingRemainder = 0;
  int paddingAccumulator = 0;
  int reservoirLimit = 0;

  PolyphaseAnalysis analysis[MAX_CHANNELS];
  AttackDetector detectors[MAX_CHANNELS];
  PsychoacousticModel psychoacoustics[MAX_CHANNELS];
  NoiseAllocator quantizers[MAX_CHANNELS];
  HybridMdct mdct;
  Lowpass lowpass;
  BitAllocator bitAllocator;
  /** Muestras de subbanda de dos gránulos por canal (anterior y actual, alternados). */
  ALIGNED real subbands[MAX_CHANNELS][2 * GRANULE_SIZE] = {};
  int previousSlot = 0;
  ALIGNED real subbandBlock[SUBBANDS] = {};
  /** Líneas de frecuencia de los dos gránulos del frame, por canal. */
  ALIGNED real xr[MAX_CHANNELS][2 * GRANULE_SIZE] = {};
  /** Ruido permitido [gránulo][canal]. */
  real xmin[2][MAX_CHANNELS][SLOTS] = {};
  /** Entropía perceptual [gránulo][canal]. */
  double pe[2][MAX_CHANNELS] = {};
  int blockTypes[2] = {};
  int targets[MAX_CHANNELS] = {};
  real stereoEnergy[4] = {};
  GranuleInfo granules[2][MAX_CHANNELS];
  uint8_t mainDataBytes[4096] = {};
  uint8_t frameHeadBytes[64] = {};
  BitWriter mainData;
  BitWriter frameHead;
  ByteSink sink;
  FrameAssembler assembler;

  // Plan de bloques del segmento en curso (block-planner.js): marcas de ataque por gránulo.
  static constexpr int PLANNER_CACHE = 16;
  static constexpr int NO_GRANULE = -0x7fffffff;
  int plannerKeys[PLANNER_CACHE] = {};
  uint8_t plannerFlags[PLANNER_CACHE] = {};
  PcmView plannerPcm;
  int plannerOffset = 0;

  void plannerReset(const PcmView& pcm, int offset) {
    for (int i = 0; i < PLANNER_CACHE; i++) plannerKeys[i] = NO_GRANULE;
    plannerPcm = pcm;
    plannerOffset = offset;
  }

  bool attack(int granule) {
    const int slot = granule & (PLANNER_CACHE - 1);
    if (plannerKeys[slot] != granule) {
      plannerKeys[slot] = granule;
      bool found = false;
      for (int ch = 0; ch < channels && !found; ch++) {
        found = detectors[ch].hasAttack(plannerPcm.planes[ch], plannerPcm.length, plannerOffset + granule * GRANULE_SIZE);
      }
      plannerFlags[slot] = found ? 1 : 0;
    }
    return plannerFlags[slot] == 1;
  }

  bool isShort(int granule) {
    return attack(granule) || (attack(granule - 1) && attack(granule + 1));
  }

  int blockTypeOf(int granule) {
    if (isShort(granule)) return BLOCK_SHORT;
    if (isShort(granule + 1)) return BLOCK_START;
    if (isShort(granule - 1)) return BLOCK_STOP;
    return BLOCK_NORMAL;
  }

  void analyzeGranule(int ch, const float* samples, int slot) {
    PolyphaseAnalysis& filter = analysis[ch];
    real* out = subbands[ch] + slot * GRANULE_SIZE;
    real* block = subbandBlock;
    for (int t = 0; t < SAMPLES_PER_SUBBAND; t++) {
      filter.analyze(samples + t * SUBBANDS, block);
      // Compensa la inversión espectral del banco: subbandas impares, instantes impares.
      if ((t & 1) == 0) {
        for (int sb = 0; sb < SUBBANDS; sb++) out[sb * SAMPLES_PER_SUBBAND + t] = block[sb];
      } else {
        for (int sb = 0; sb < SUBBANDS; sb += 2) {
          out[sb * SAMPLES_PER_SUBBAND + t] = block[sb];
          out[(sb + 1) * SAMPLES_PER_SUBBAND + t] = -block[sb + 1];
        }
      }
    }
  }

  int nextPadding() {
    if (paddingRemainder == 0) return 0;
    const int acc = paddingAccumulator + paddingRemainder;
    if (acc >= sampleRate) {
      paddingAccumulator = acc - sampleRate;
      return 1;
    }
    paddingAccumulator = acc;
    return 0;
  }

  void encodeFrame(const PcmView& pcm, int offset, int granuleBase) {
    const int nch = channels;

    // 1–2. Banco híbrido con la ventana planificada y paso bajo.
    for (int gr = 0; gr < 2; gr++) {
      const int blockType = blockTypeOf(granuleBase + gr);
      const bool isShortBlock = blockType == BLOCK_SHORT;
      const int subbandCount = lowpass.subbands(isShortBlock);
      blockTypes[gr] = blockType;
      const int slot = 1 - previousSlot;
      for (int ch = 0; ch < nch; ch++) {
        analyzeGranule(ch, pcm.planes[ch] + offset + gr * GRANULE_SIZE, slot);
        real* sb = subbands[ch];
        mdct.transform(sb + previousSlot * GRANULE_SIZE, sb + slot * GRANULE_SIZE, xr[ch] + gr * GRANULE_SIZE, blockType, subbandCount);
        lowpass.apply(xr[ch] + gr * GRANULE_SIZE, isShortBlock);
        granules[gr][ch].blockType = blockType;
      }
      previousSlot = slot;
    }

    // 3. Modelo psicoacústico sobre L/R.
    const int longStop = lowpass.stop(false);
    for (int gr = 0; gr < 2; gr++) {
      for (int ch = 0; ch < nch; ch++) {
        pe[gr][ch] = psychoacoustics[ch].analyze(xr[ch] + gr * GRANULE_SIZE, blockTypes[gr], xmin[gr][ch], longStop);
      }
    }

    // 4. Estéreo M/S: cada banda admite como mucho el menor de los dos umbrales.
    int modeExtension = 0;
    if (nch == 2 && stereoJoint) {
      zero(stereoEnergy, 4);
      accumulateStereoEnergy(xr[0], xr[1], 2 * GRANULE_SIZE, stereoEnergy);
      if (prefersMidSide(stereoEnergy)) {
        modeExtension = 2;
        applyMidSide(xr[0], xr[1], 2 * GRANULE_SIZE);
        for (int gr = 0; gr < 2; gr++) {
          real* left = xmin[gr][0];
          real* right = xmin[gr][1];
          for (int t = 0; t < SLOTS; t++) {
            const real m = min_of(left[t], right[t]);
            left[t] = m;
            right[t] = m;
          }
          for (int ch = 0; ch < 2; ch++) {
            pe[gr][ch] = psychoacoustics[ch].entropy(xr[ch] + gr * GRANULE_SIZE, blockTypes[gr], xmin[gr][ch]);
          }
        }
      }
    }

    // 5. Tamaño del frame y depósito.
    const int padding = nextPadding();
    const int frameBytes = frameBytesBase + padding;
    const int slotBytes = frameBytes - HEADER_BYTES - sideInfoLength;
    assembler.limitReservoir(reservoirLimit);
    const int reservoir = assembler.reservoirBytes();

    // 6. Reparto de bits, bucle de ruido y escritura de part2 + part3.
    int reservoirBits = reservoir * 8;
    const int meanGranuleBits = (slotBytes * 8) >> 1;
    const int reservoirMaxBits = reservoirLimit * 8;
    mainData.reset();
    for (int gr = 0; gr < 2; gr++) {
      bitAllocator.allocate(meanGranuleBits, reservoirBits, reservoirMaxBits, pe[gr], targets);
      int used = 0;
      for (int ch = 0; ch < nch; ch++) {
        GranuleInfo& info = granules[gr][ch];
        const int spectrumEnd = lowpass.stop(blockTypes[gr] == BLOCK_SHORT);
        used += quantizers[ch].quantize(xr[ch] + gr * GRANULE_SIZE, xmin[gr][ch], info, targets[ch], spectrumEnd);
        writeScalefactors(mainData, info);
        quantizers[ch].writeHuffman(xr[ch] + gr * GRANULE_SIZE, info, mainData);
      }
      reservoirBits += meanGranuleBits - used;
    }
    mainData.alignToByte();

    // 7. Cabecera, información lateral y depósito.
    frameHead.reset();
    writeFrameHeader(frameHead, bitrateIndex, sampleRateCode, padding, channelMode, modeExtension);
    writeSideInfo(frameHead, reservoir, nch, granules);
    assembler.pushFrame(frameHead.bytes, frameHead.bytePos, frameBytes);
    assembler.writeMainData(mainData.bytes, mainData.bytePos);
    assembler.emitCompleted();
  }
};

}  // namespace mp3
