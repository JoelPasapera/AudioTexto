// Análisis: banco polifásico, MDCT híbrida, paso bajo y detector de ataques.
// Traducción de polyphase-filterbank.js, mdct.js, lowpass.js y attack-detector.js.
#pragma once

#include "common.h"
#include "dct32.generated.h"
#include "math.h"
#include "tables.generated.h"

namespace mp3 {

/**
 * Banco de filtros polifásico de análisis (pseudo-QMF de 32 bandas). Por cada 32 muestras:
 * ventana de 512 coeficientes sobre el historial (búfer circular duplicado, siempre
 * contiguo), sumas parciales de 8 términos, plegado por simetría y DCT-III de 32 en línea recta.
 */
class PolyphaseAnalysis {
 public:
  void reset() {
    zero(history, 1024);
    head = 0;
  }

  /** Consume 32 muestras (de la más antigua a la más reciente) y deja 32 de subbanda en `out`. */
  inline void analyze(const float* __restrict input, real* __restrict out) {
    real* h = history;
    int pos = head;
    for (int i = 0; i < 32; i++) {
      pos = (pos - 1) & 511;
      const real s = (real)input[i];
      h[pos] = s;
      h[pos + 512] = s;
    }
    head = pos;
    const real* __restrict c = ANALYSIS_WINDOW;
    const real* __restrict b = h + pos;
    real* __restrict y = partial;
    for (int k = 0; k < 64; k++) {
      y[k] = c[k] * b[k] + c[k + 64] * b[k + 64] + c[k + 128] * b[k + 128] + c[k + 192] * b[k + 192] + c[k + 256] * b[k + 256] +
             c[k + 320] * b[k + 320] + c[k + 384] * b[k + 384] + c[k + 448] * b[k + 448];
    }
    real* a = folded;
    a[0] = y[16];
    for (int j = 1; j <= 16; j++) a[j] = y[16 + j] + y[16 - j];
    for (int j = 17; j < 32; j++) a[j] = y[16 + j] - y[80 - j];
    dct32(a, out);
  }

 private:
  ALIGNED real history[1024] = {};
  int head = 0;
  ALIGNED real partial[64] = {};
  ALIGNED real folded[32] = {};
};

constexpr int M = SAMPLES_PER_SUBBAND;
constexpr int HALF = M / 2;

/**
 * DCT-IV de 18 puntos normalizada por medio de una FFT compleja de 9 puntos (3 × 3).
 * Mismas operaciones, en el mismo orden, que dct4Length18 de mdct.js.
 */
static inline void dct4Length18(const real* __restrict u, real* __restrict out) {
  real re[HALF];
  real im[HALF];
  real are[HALF];
  real aim[HALF];
  for (int m = 0; m < HALF; m++) {
    const real xr = u[2 * m];
    const real xi = u[M - 1 - 2 * m];
    re[m] = xr * MDCT_PRE_COS[m] + xi * MDCT_PRE_SIN[m];
    im[m] = xi * MDCT_PRE_COS[m] - xr * MDCT_PRE_SIN[m];
  }
  for (int n2 = 0; n2 < 3; n2++) {
    const real r0 = re[n2];
    const real i0 = im[n2];
    const real tr = re[n2 + 3] + re[n2 + 6];
    const real ti = im[n2 + 3] + im[n2 + 6];
    const real dr = re[n2 + 3] - re[n2 + 6];
    const real di = im[n2 + 3] - im[n2 + 6];
    const real mr = r0 - R(0.5) * tr;
    const real mi = i0 - R(0.5) * ti;
    are[n2] = r0 + tr;
    aim[n2] = i0 + ti;
    are[3 + n2] = mr + MDCT_SQRT3_HALF * di;
    aim[3 + n2] = mi - MDCT_SQRT3_HALF * dr;
    are[6 + n2] = mr - MDCT_SQRT3_HALF * di;
    aim[6 + n2] = mi + MDCT_SQRT3_HALF * dr;
  }
  // Giros por W9^p de las posiciones 4, 5, 7 y 8.
  const int rotateIndex[4] = {4, 5, 7, 8};
  const int rotatePower[4] = {1, 2, 2, 4};
  for (int r = 0; r < 4; r++) {
    const int i = rotateIndex[r];
    const int p = rotatePower[r];
    const real a = are[i];
    const real b = aim[i];
    are[i] = a * MDCT_W9_COS[p] + b * MDCT_W9_SIN[p];
    aim[i] = b * MDCT_W9_COS[p] - a * MDCT_W9_SIN[p];
  }
  for (int k1 = 0; k1 < 3; k1++) {
    const int base = 3 * k1;
    const real r0 = are[base];
    const real i0 = aim[base];
    const real tr = are[base + 1] + are[base + 2];
    const real ti = aim[base + 1] + aim[base + 2];
    const real dr = are[base + 1] - are[base + 2];
    const real di = aim[base + 1] - aim[base + 2];
    const real mr = r0 - R(0.5) * tr;
    const real mi = i0 - R(0.5) * ti;
    re[k1] = r0 + tr;
    im[k1] = i0 + ti;
    re[k1 + 3] = mr + MDCT_SQRT3_HALF * di;
    im[k1 + 3] = mi - MDCT_SQRT3_HALF * dr;
    re[k1 + 6] = mr - MDCT_SQRT3_HALF * di;
    im[k1 + 6] = mi + MDCT_SQRT3_HALF * dr;
  }
  for (int k = 0; k < HALF; k++) {
    const real zr = re[k] * MDCT_POST_COS[k] + im[k] * MDCT_POST_SIN[k];
    const real zi = im[k] * MDCT_POST_COS[k] - re[k] * MDCT_POST_SIN[k];
    out[2 * k] = zr;
    out[M - 1 - 2 * k] = -zi;
  }
}

/** Parte MDCT del banco híbrido (ver mdct.js). */
class HybridMdct {
 public:
  /** @param shortBands límites de las bandas cortas (14 valores). */
  void configure(const uint16_t* shortBands) {
    for (int b = 0; b < 13; b++) {
      const int lo = shortBands[b];
      const int width = shortBands[b + 1] - lo;
      for (int k = 0; k < 3; k++) {
        for (int f = lo; f < lo + width; f++) shortPosition[k * SHORT_WINDOW_LINES + f] = (uint16_t)(3 * lo + k * width + (f - lo));
      }
    }
  }

  /**
   * @param prev subbanda del gránulo anterior, [sb · 18 + t]
   * @param cur subbanda del gránulo actual
   * @param out 576 líneas de frecuencia
   * @param subbandCount subbandas que se transforman; las demás salen a cero
   */
  void transform(const real* prev, const real* cur, real* out, int blockType, int subbandCount) {
    if (blockType == BLOCK_SHORT) {
      if (subbandCount < SUBBANDS) zero(out, GRANULE_SIZE);
      transformShort(prev, cur, out, subbandCount);
    } else {
      transformLong(prev, cur, out, MDCT_LONG_WINDOWS + 2 * M * blockType, subbandCount);
      zero(out + subbandCount * M, GRANULE_SIZE - subbandCount * M);
      reduceAliasing(out, subbandCount);
    }
  }

 private:
  uint16_t shortPosition[3 * SHORT_WINDOW_LINES] = {};

  void transformLong(const real* prev, const real* cur, real* out, const real* window, int subbandCount) {
    ALIGNED real z[2 * M];
    ALIGNED real u[M];
    for (int sb = 0; sb < subbandCount; sb++) {
      const real* p = prev + sb * M;
      const real* c = cur + sb * M;
      for (int n = 0; n < M; n++) {
        z[n] = window[n] * p[n];
        z[n + M] = window[n + M] * c[n];
      }
      for (int n = 0; n < HALF; n++) {
        u[n] = -z[3 * HALF - 1 - n] - z[3 * HALF + n];
        u[n + HALF] = z[n] - z[M - 1 - n];
      }
      dct4Length18(u, out + sb * M);
    }
  }

  void transformShort(const real* prev, const real* cur, real* out, int subbandCount) {
    real x[2 * M];
    real seg[12];
    for (int sb = 0; sb < subbandCount; sb++) {
      const real* p = prev + sb * M;
      const real* c = cur + sb * M;
      for (int n = 0; n < M; n++) {
        x[n] = p[n];
        x[n + M] = c[n];
      }
      for (int k = 0; k < 3; k++) {
        const int base = 6 + 6 * k;
        for (int i = 0; i < 12; i++) seg[i] = MDCT_SHORT_WINDOW[i] * x[base + i];
        for (int m = 0; m < 6; m++) {
          const real* row = MDCT_SHORT_COS + m * 12;
          real s = 0;
          for (int i = 0; i < 12; i++) s += row[i] * seg[i];
          out[shortPosition[k * SHORT_WINDOW_LINES + 6 * sb + m]] = s;
        }
      }
    }
  }

  /** Mariposas de reducción de aliasing entre subbandas transformadas. */
  static void reduceAliasing(real* out, int subbandCount) {
    for (int sb = 0; sb < subbandCount - 1; sb++) {
      real* upper = out + sb * M + (M - 1);
      real* lower = out + (sb + 1) * M;
      for (int i = 0; i < 8; i++) {
        const real bu = upper[-i];
        const real bd = lower[i];
        upper[-i] = bu * MDCT_CS[i] + bd * MDCT_CA[i];
        lower[i] = bd * MDCT_CS[i] - bu * MDCT_CA[i];
      }
    }
  }
};

/** Frecuencia de corte (Hz) según el bitrate y los canales (ver lowpassCutoff en lowpass.js). */
static inline double lowpassCutoff(int bitrateKbps, int channels, int sampleRate) {
  const double effective = min_of(320.0, channels == 1 ? bitrateKbps * 1.5 : (double)bitrateKbps);
  const int pairs = (int)(sizeof(CUTOFF_BY_BITRATE) / sizeof(CUTOFF_BY_BITRATE[0])) / 2;
  double cutoff = CUTOFF_BY_BITRATE[1];
  for (int i = 1; i < pairs; i++) {
    const double k0 = CUTOFF_BY_BITRATE[2 * (i - 1)];
    const double h0 = CUTOFF_BY_BITRATE[2 * (i - 1) + 1];
    const double k1 = CUTOFF_BY_BITRATE[2 * i];
    const double h1 = CUTOFF_BY_BITRATE[2 * i + 1];
    if (effective <= k1) {
      cutoff = effective <= k0 ? h0 : h0 + ((h1 - h0) * (effective - k0)) / (k1 - k0);
      break;
    }
    cutoff = h1;
  }
  return min_of(cutoff, 0.95 * (sampleRate / 2.0));
}

/** Ganancia en coseno alzado entre el 95 % y el 103 % del corte. */
static inline double lowpassGainAt(double frequency, double cutoff) {
  const double start = cutoff * 0.95;
  const double end = cutoff * 1.03;
  if (frequency <= start) return 1;
  if (frequency >= end) return 0;
  return 0.5 * (1 + math_cos((3.141592653589793 * (frequency - start)) / (end - start)));
}

/** Paso bajo sobre las líneas MDCT, con ganancias precalculadas (ver lowpass.js). */
class Lowpass {
 public:
  int longStop = GRANULE_SIZE;
  int shortStop = GRANULE_SIZE;
  int longSubbands = SUBBANDS;
  int shortSubbands = SUBBANDS;

  void configure(double cutoff, int sampleRate, const uint16_t* shortBands) {
    const double nyquist = sampleRate / 2.0;
    longStart = GRANULE_SIZE;
    for (int i = 0; i < GRANULE_SIZE; i++) {
      longGain[i] = (real)lowpassGainAt(((i + 0.5) * nyquist) / GRANULE_SIZE, cutoff);
      if (longGain[i] < 1 && longStart == GRANULE_SIZE) longStart = i;
    }
    for (int b = 0; b < 13; b++) {
      const int lo = shortBands[b];
      const int width = shortBands[b + 1] - lo;
      for (int k = 0; k < 3; k++) {
        for (int j = 0; j < width; j++) {
          shortGain[3 * lo + k * width + j] = (real)lowpassGainAt(((lo + j + 0.5) * nyquist) / SHORT_WINDOW_LINES, cutoff);
        }
      }
    }
    active = longStart < GRANULE_SIZE;
    longStop = lastNonZero(longGain) + 1;
    shortStop = lastNonZero(shortGain) + 1;
    longSubbands = longStop == 0 ? 0 : min_of(SUBBANDS, (longStop - 1) / SAMPLES_PER_SUBBAND + 2);
    int shortFrequencyStop = 0;
    for (int f = 0; f < SHORT_WINDOW_LINES; f++) {
      if (lowpassGainAt(((f + 0.5) * nyquist) / SHORT_WINDOW_LINES, cutoff) != 0) shortFrequencyStop = f + 1;
    }
    shortSubbands = (shortFrequencyStop + 5) / 6;
  }

  int stop(bool isShort) const {
    return isShort ? shortStop : longStop;
  }

  int subbands(bool isShort) const {
    return isShort ? shortSubbands : longSubbands;
  }

  void apply(real* xr, bool isShort) const {
    if (!active) return;
    if (isShort) {
      for (int i = 0; i < GRANULE_SIZE; i++) xr[i] *= shortGain[i];
    } else {
      for (int i = longStart; i < GRANULE_SIZE; i++) xr[i] *= longGain[i];
    }
  }

 private:
  ALIGNED real longGain[GRANULE_SIZE] = {};
  ALIGNED real shortGain[GRANULE_SIZE] = {};
  int longStart = GRANULE_SIZE;
  bool active = false;

  static int lastNonZero(const real* gains) {
    for (int i = GRANULE_SIZE - 1; i >= 0; i--) {
      if (gains[i] != 0) return i;
    }
    return -1;
  }
};

/**
 * Detector de transitorios en el dominio del tiempo (ver attack-detector.js): energía de la
 * primera diferencia en subbloques de 96 muestras; ataque si alguno supera en 10 dB al
 * máximo de los cuatro anteriores. Guarda las energías ya calculadas del segmento en curso.
 */
class AttackDetector {
 public:
  static constexpr int SUBBLOCK = 96;
  static constexpr int SUBBLOCKS = GRANULE_SIZE / SUBBLOCK;
  static constexpr int LOOKBACK = 4;
  static constexpr int CACHE = 64;
  static constexpr int FILTERBANK_DELAY = 256;

  /** Nuevo segmento: olvida las energías guardadas. */
  void reset() {
    for (int i = 0; i < CACHE; i++) cacheKeys[i] = NO_KEY;
  }

  /** @param pcm muestras del canal; fuera de [0, length) se leen ceros. */
  bool hasAttack(const float* pcm, int length, int granuleStart) {
    const int first = granuleStart - FILTERBANK_DELAY - LOOKBACK * SUBBLOCK;
    for (int j = 0; j < LOOKBACK + SUBBLOCKS; j++) energy[j] = subblockEnergy(pcm, length, first + j * SUBBLOCK);
    for (int j = LOOKBACK; j < LOOKBACK + SUBBLOCKS; j++) {
      real reference = 0;
      for (int k = j - LOOKBACK; k < j; k++) {
        if (energy[k] > reference) reference = energy[k];
      }
      if (energy[j] > R(1e-4) && energy[j] > R(10) * reference) return true;
    }
    return false;
  }

 private:
  static constexpr int NO_KEY = -0x7fffffff;
  real energy[LOOKBACK + SUBBLOCKS] = {};
  int cacheKeys[CACHE] = {};
  real cacheValues[CACHE] = {};

  real subblockEnergy(const float* pcm, int length, int start) {
    const int slot = (start / SUBBLOCK) & (CACHE - 1);
    if (cacheKeys[slot] == start) return cacheValues[slot];
    real e = 0;
    if (start >= 1 && start + SUBBLOCK <= length) {
      for (int p = start; p < start + SUBBLOCK; p++) {
        const real d = (real)pcm[p] - (real)pcm[p - 1];
        e += d * d;
      }
    } else {
      for (int p = start; p < start + SUBBLOCK; p++) {
        const real current = p >= 0 && p < length ? (real)pcm[p] : R(0);
        const real previous = p - 1 >= 0 && p - 1 < length ? (real)pcm[p - 1] : R(0);
        const real d = current - previous;
        e += d * d;
      }
    }
    cacheKeys[slot] = start;
    cacheValues[slot] = e;
    return e;
  }
};

}  // namespace mp3
