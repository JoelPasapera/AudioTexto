// Modelo psicoacústico, estéreo M/S y reparto de bits.
// Traducción de psychoacoustic-model.js, stereo-coding.js y bit-allocator.js.
#pragma once

#include "common.h"
#include "math.h"
#include "tables.generated.h"

namespace mp3 {

/** Tablas de un juego de bandas (generadas a partir de BandSet en JavaScript). */
struct BandSet {
  int count = 0;
  const uint16_t* edges = nullptr;
  const int32_t* width = nullptr;
  const real* barkWidth = nullptr;
  const real* toneOffsetDb = nullptr;
  const real* ath = nullptr;
  const real* spread = nullptr;
  const int32_t* spreadFrom = nullptr;
  const int32_t* spreadTo = nullptr;
};

#define PSY_BAND_SET(kind, rate, bandEdges, bandCount)                                                         \
  BandSet {                                                                                                     \
    bandCount, bandEdges, PSY_##kind##_##rate##_WIDTH, PSY_##kind##_##rate##_BARK_WIDTH,                         \
        PSY_##kind##_##rate##_TONE_OFFSET_DB, PSY_##kind##_##rate##_ATH, PSY_##kind##_##rate##_SPREAD,           \
        PSY_##kind##_##rate##_SPREAD_FROM, PSY_##kind##_##rate##_SPREAD_TO                                      \
  }

/** Índice de las tablas por frecuencia: 32 kHz, 44.1 kHz, 48 kHz. */
static inline int rateIndex(int sampleRate) {
  return sampleRate == 32000 ? 0 : sampleRate == 44100 ? 1 : 2;
}

static inline const uint16_t* longBandsFor(int sampleRate) {
  return BANDS_LONG + 23 * rateIndex(sampleRate);
}

static inline const uint16_t* shortBandsFor(int sampleRate) {
  return BANDS_SHORT + 14 * rateIndex(sampleRate);
}

static inline BandSet longBandSet(int sampleRate) {
  const uint16_t* edges = longBandsFor(sampleRate);
  if (sampleRate == 32000) return PSY_BAND_SET(LONG, 32000, edges, 22);
  if (sampleRate == 44100) return PSY_BAND_SET(LONG, 44100, edges, 22);
  return PSY_BAND_SET(LONG, 48000, edges, 22);
}

static inline BandSet shortBandSet(int sampleRate) {
  const uint16_t* edges = shortBandsFor(sampleRate);
  if (sampleRate == 32000) return PSY_BAND_SET(SHORT, 32000, edges, 13);
  if (sampleRate == 44100) return PSY_BAND_SET(SHORT, 44100, edges, 13);
  return PSY_BAND_SET(SHORT, 48000, edges, 13);
}

/**
 * Máximo local que supera en 7 dB a los vecinos de su entorno (más amplio en agudos).
 * `lines` debe tener 6 posiciones válidas por encima de i.
 */
static inline bool isTonalPeak(const real* lines, int i, real e) {
  if (e <= lines[i - 1] || e < lines[i + 1]) return false;
  const int reach = i < 64 ? 2 : i < 128 ? 3 : 6;
  for (int j = 2; j <= reach; j++) {
    if (e <= PSY_TONAL_PEAK_RATIO * lines[i - j] || e <= PSY_TONAL_PEAK_RATIO * lines[i + j]) return false;
  }
  return true;
}

/**
 * Modelo psicoacústico en el dominio MDCT, uno por canal (ver psychoacoustic-model.js):
 * energía y energía tonal por banda, dispersión de Schroeder, margen entre tono y ruido,
 * control de pre-eco y umbral absoluto. Devuelve el ruido permitido por banda y la
 * entropía perceptual.
 */
class PsychoacousticModel {
 public:
  void configure(int sampleRate) {
    longSet = longBandSet(sampleRate);
    shortSet = shortBandSet(sampleRate);
    reset();
  }

  void reset() {
    for (int b = 0; b < 22; b++) previous[b] = infinity();
  }

  double analyze(const real* xr, int blockType, real* xmin, int longStop) {
    if (blockType == BLOCK_SHORT) {
      for (int b = 0; b < 22; b++) previous[b] = infinity();
      return analyzeShort(xr, xmin);
    }
    return analyzeLong(xr, xmin, longStop);
  }

  /** Entropía perceptual con umbrales dados (p. ej. tras convertir a M/S), sin tocar el estado. */
  double entropy(const real* xr, int blockType, const real* xmin) const {
    double pe = 0;
    if (blockType == BLOCK_SHORT) {
      const BandSet& set = shortSet;
      for (int b = 0; b < set.count; b++) {
        const int width = set.width[b];
        for (int k = 0; k < 3; k++) {
          const int start = 3 * set.edges[b] + k * width;
          real e = 0;
          for (int i = start; i < start + width; i++) e += xr[i] * xr[i];
          const real thr = xmin[3 * b + k];
          if (e > thr) pe += width * 0.5 * math_log2((double)(e / thr));
        }
      }
      return pe;
    }
    const BandSet& set = longSet;
    for (int b = 0; b < set.count; b++) {
      real e = 0;
      for (int i = set.edges[b]; i < set.edges[b + 1]; i++) e += xr[i] * xr[i];
      if (e > xmin[b]) pe += set.width[b] * 0.5 * math_log2((double)(e / xmin[b]));
    }
    return pe;
  }

 private:
  BandSet longSet;
  BandSet shortSet;
  real energy[22] = {};
  real tonal[22] = {};
  real windowEnergy[13] = {};
  ALIGNED real lineEnergy[GRANULE_SIZE] = {};
  real previous[22] = {};

  static real infinity() {
    return (real)__builtin_inf();
  }

  double analyzeLong(const real* xr, real* xmin, int stop) {
    const BandSet& set = longSet;
    const int n = set.count;
    const uint16_t* edges = set.edges;
    real* lines = lineEnergy;
    for (int i = 0; i < stop; i++) {
      const real v = xr[i];
      lines[i] = v * v;
    }
    for (int i = stop; i < min_of(GRANULE_SIZE, stop + 6); i++) lines[i] = 0;
    // Energía por banda: se suma banda a banda, en el mismo orden que línea a línea.
    for (int b = 0; b < n; b++) {
      const int to = min_of((int)edges[b + 1], stop);
      real e = 0;
      for (int i = edges[b]; i < to; i++) e += lines[i];
      energy[b] = e;
      tonal[b] = 0;
    }
    accumulateTonal(lines, min_of(stop, GRANULE_SIZE - 6), edges);
    double pe = 0;
    for (int b = 0; b < n; b++) {
      real spreadEnergy = 0;
      real spreadTonal = 0;
      const real* row = set.spread + b * n;
      for (int j = set.spreadFrom[b], end = set.spreadTo[b]; j < end; j++) {
        const real s = row[j];
        spreadEnergy += energy[j] * s;
        spreadTonal += tonal[j] * s;
      }
      const real tonality = spreadEnergy > 0 ? min_of(R(1), spreadTonal / spreadEnergy) : R(0);
      const real offsetDb = tonality * set.toneOffsetDb[b] + (1 - tonality) * PSY_NOISE_OFFSET_DB;
      const real raw = spreadEnergy * set.barkWidth[b] * (real)math_pow10((double)(-offsetDb / 10));
      real threshold = min_of(raw, PSY_PRE_ECHO_GROWTH * previous[b]);
      previous[b] = raw;
      if (threshold < set.ath[b]) threshold = set.ath[b];
      xmin[b] = threshold;
      if (energy[b] > threshold) pe += set.width[b] * 0.5 * math_log2((double)(energy[b] / threshold));
    }
    return pe;
  }

  /**
   * Suma a `tonal` la energía de cada pico tonal de las líneas [2, end) (con la de sus dos
   * vecinas), en orden creciente de línea.
   *
   * Con SIMD se prueban 4 líneas a la vez con comparaciones sin saltos, en grupos alineados
   * a 4: así ningún grupo cruza las fronteras de alcance del pico (líneas 64 y 128) y cada
   * uno usa un único alcance. Los picos son pocos: casi todos los grupos se descartan con
   * una sola prueba y los que tienen alguno se recorren línea a línea.
   */
  void accumulateTonal(const real* lines, int end, const uint16_t* edges) {
    int band = 0;
    int i = 2;
#if defined(ALAMBIQUE_SIMD)
    for (; i < 4 && i < end; i++) addIfPeak(lines, i, band, edges);
    const v128_t ratio = wasm_f32x4_splat(PSY_TONAL_PEAK_RATIO);
    for (; i + 4 <= end; i += 4) {
      const v128_t e = wasm_v128_load(lines + i);
      v128_t peak = wasm_v128_and(wasm_f32x4_gt(e, wasm_v128_load(lines + i - 1)), wasm_f32x4_ge(e, wasm_v128_load(lines + i + 1)));
      peak = wasm_v128_and(peak, wasm_f32x4_gt(e, wasm_f32x4_mul(ratio, wasm_v128_load(lines + i - 2))));
      peak = wasm_v128_and(peak, wasm_f32x4_gt(e, wasm_f32x4_mul(ratio, wasm_v128_load(lines + i + 2))));
      if (!wasm_v128_any_true(peak)) continue;
      const int reach = i < 64 ? 2 : i < 128 ? 3 : 6;
      for (int j = 3; j <= reach; j++) {
        peak = wasm_v128_and(peak, wasm_f32x4_gt(e, wasm_f32x4_mul(ratio, wasm_v128_load(lines + i - j))));
        peak = wasm_v128_and(peak, wasm_f32x4_gt(e, wasm_f32x4_mul(ratio, wasm_v128_load(lines + i + j))));
      }
      const int mask = wasm_i32x4_bitmask(peak);
      for (int k = 0; k < 4; k++) {
        if ((mask >> k) & 1) addPeak(lines, i + k, band, edges);
      }
    }
#endif
    for (; i < end; i++) addIfPeak(lines, i, band, edges);
  }

  inline void addIfPeak(const real* lines, int i, int& band, const uint16_t* edges) {
    if (isTonalPeak(lines, i, lines[i])) addPeak(lines, i, band, edges);
  }

  /** Suma el pico de la línea i a su banda (`band` avanza con las líneas, que llegan en orden). */
  inline void addPeak(const real* lines, int i, int& band, const uint16_t* edges) {
    while (i >= edges[band + 1]) band++;
    tonal[band] += lines[i] + lines[i - 1] + lines[i + 1];
  }

  double analyzeShort(const real* xr, real* xmin) {
    const BandSet& set = shortSet;
    const int n = set.count;
    const real factor = (real)math_pow10((double)(-PSY_SHORT_OFFSET_DB / 10));
    double pe = 0;
    for (int k = 0; k < 3; k++) {
      for (int b = 0; b < n; b++) {
        const int width = set.width[b];
        const int start = 3 * set.edges[b] + k * width;
        real e = 0;
        for (int i = start; i < start + width; i++) e += xr[i] * xr[i];
        windowEnergy[b] = e;
      }
      for (int b = 0; b < n; b++) {
        real spreadEnergy = 0;
        const real* row = set.spread + b * n;
        for (int j = set.spreadFrom[b], end = set.spreadTo[b]; j < end; j++) spreadEnergy += windowEnergy[j] * row[j];
        real threshold = spreadEnergy * set.barkWidth[b] * factor;
        if (threshold < set.ath[b]) threshold = set.ath[b];
        xmin[3 * b + k] = threshold;
        if (windowEnergy[b] > threshold) pe += set.width[b] * 0.5 * math_log2((double)(windowEnergy[b] / threshold));
      }
    }
    return pe;
  }
};

/** Acumula energías L, R, M y S en `acc` = [E_L, E_R, E_M, E_S]. */
static inline void accumulateStereoEnergy(const real* left, const real* right, int length, real* acc) {
  real el = 0;
  real er = 0;
  real em = 0;
  real es = 0;
  for (int i = 0; i < length; i++) {
    const real l = left[i];
    const real r = right[i];
    const real m = l + r;
    const real s = l - r;
    el += l * l;
    er += r * r;
    em += m * m;
    es += s * s;
  }
  acc[0] += el;
  acc[1] += er;
  acc[2] += em * R(0.5);
  acc[3] += es * R(0.5);
}

/** Conviene M/S cuando E_M · E_S < E_L · E_R (concentra más la energía). */
static inline bool prefersMidSide(const real* acc) {
  return acc[2] * acc[3] < acc[0] * acc[1];
}

/** L/R → M/S in situ: M = (L + R)/√2, S = (L − R)/√2. */
static inline void applyMidSide(real* left, real* right, int length) {
  const real k = R(0.7071067811865476);
  for (int i = 0; i < length; i++) {
    const real l = left[i];
    const real r = right[i];
    left[i] = (l + r) * k;
    right[i] = (l - r) * k;
  }
}

/** Math.round de JavaScript: redondea al entero más cercano y los empates hacia +∞. */
static inline double jsRound(double x) {
  const double down = __builtin_floor(x);
  return x - down >= 0.5 ? down + 1 : down;
}

/**
 * Reparto de bits por gránulo y canal según la entropía perceptual (ver bit-allocator.js).
 * En doble precisión, como en JavaScript: son pocas operaciones por gránulo.
 */
class BitAllocator {
 public:
  int channels = 1;

  void reset() {
    peAverage = 0;
  }

  int allocate(int meanBits, int reservoirBits, int reservoirMaxBits, const double* pe, int* targets) {
    double targetBits = meanBits;
    double fullBonus = 0;
    if (reservoirMaxBits > 0) {
      if ((double)reservoirBits * 10 > (double)reservoirMaxBits * 9) {
        fullBonus = reservoirBits - __builtin_floor(reservoirMaxBits * 0.9);
        targetBits += fullBonus;
      } else {
        targetBits -= __builtin_floor(meanBits * 0.1);
      }
    }
    const double spendable = max_of(0.0, min_of((double)reservoirBits, __builtin_floor(reservoirMaxBits * 0.6)) - fullBonus);
    double totalPe = 0;
    for (int ch = 0; ch < channels; ch++) totalPe += pe[ch];
    const double ratio = peAverage > 0 ? totalPe / peAverage : 1;
    peAverage = peAverage > 0 ? peAverage + (totalPe - peAverage) * 0.08 : totalPe;
    const double add = max_of(0.0, min_of(min_of(jsRound(targetBits * (ratio - 1)), __builtin_floor(meanBits * 0.75)), spendable));
    const double total = min_of(targetBits + add, (double)(channels * MAX_GRANULE_CHANNEL_BITS));
    if (channels == 1) {
      targets[0] = (int)min_of(total, (double)MAX_GRANULE_CHANNEL_BITS);
      return targets[0];
    }
    const double floor = 0.02 * totalPe;
    const double w0 = totalPe > 0 ? pe[0] + floor : 1;
    const double w1 = totalPe > 0 ? pe[1] + floor : 1;
    int first = (int)__builtin_floor((total * w0) / (w0 + w1));
    int second = (int)total - first;
    if (first > MAX_GRANULE_CHANNEL_BITS) {
      second = min_of(MAX_GRANULE_CHANNEL_BITS, second + first - MAX_GRANULE_CHANNEL_BITS);
      first = MAX_GRANULE_CHANNEL_BITS;
    } else if (second > MAX_GRANULE_CHANNEL_BITS) {
      first = min_of(MAX_GRANULE_CHANNEL_BITS, first + second - MAX_GRANULE_CHANNEL_BITS);
      second = MAX_GRANULE_CHANNEL_BITS;
    }
    targets[0] = first;
    targets[1] = second;
    return first + second;
  }

 private:
  double peAverage = 0;
};

}  // namespace mp3
