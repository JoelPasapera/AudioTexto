// Cuantización no lineal, codificación Huffman y bucle de ruido.
// Traducción de quantizer.js, huffman-coder.js y noise-allocator.js.
#pragma once

#include "bitstream.h"
#include "common.h"
#include "math.h"
#include "tables.generated.h"

namespace mp3 {

// ---------------------------------------------------------------------------------------
// Núcleos de cuantización (quantizer.js)
// ---------------------------------------------------------------------------------------

static inline real stepScale(int step) {
  return STEP_SCALE[step - MIN_STEP];
}

static inline real stepDequant(int step) {
  return STEP_DEQUANT[step - MIN_STEP];
}

/**
 * |xr| y |xr|^(3/4) de un gránulo. Bucle sin ramas (vectorizable); el fin del espectro
 * activo se busca después, desde arriba.
 * @returns una más que la última línea distinta de cero (0 si todo es cero)
 */
static inline int prepareMagnitudes(const real* __restrict xr, real* __restrict abs, real* __restrict xr34, int limit) {
  zero(abs + limit, GRANULE_SIZE - limit);
  zero(xr34 + limit, GRANULE_SIZE - limit);
  for (int i = 0; i < limit; i++) {
    const real a = abs_of(xr[i]);
    abs[i] = a;
    xr34[i] = sqrt_of(a * sqrt_of(a));
  }
  int end = limit;
  while (end > 0 && xr34[end - 1] == 0) end--;
  return end;
}

/**
 * Cuantiza xr34[start, end) con una escala que ya incluye paso global y factor de escala.
 * Quien llama garantiza que todos los valores quedan en [0, MAX_QUANTIZED_VALUE].
 *
 * Con SIMD, la conversión a entero no usa la de saturación (varias instrucciones en x86):
 * y ≥ 0 se trunca con floor (exacto) y, como floor(y) < 2^23, al sumarle 2^23 el entero
 * queda tal cual en los 23 bits bajos de la mantisa. Mismo resultado que (int32_t)y.
 */
static inline void quantizeRange(const real* __restrict xr34, int start, int end, real scale, int32_t* __restrict ix) {
  int i = start;
#if defined(ALAMBIQUE_SIMD)
  const v128_t s = wasm_f32x4_splat(scale);
  const v128_t rounding = wasm_f32x4_splat(QUANT_ROUNDING);
  const v128_t magic = wasm_f32x4_splat(8388608.0f);
  const v128_t mantissa = wasm_i32x4_splat(0x007fffff);
  for (; i + 4 <= end; i += 4) {
    const v128_t y = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(xr34 + i), s), rounding);
    wasm_v128_store(ix + i, wasm_v128_and(wasm_f32x4_add(wasm_f32x4_floor(y), magic), mantissa));
  }
#endif
  for (; i < end; i++) ix[i] = (int32_t)(xr34[i] * scale + QUANT_ROUNDING);
}

/** Energía del error de cuantización en [start, end). */
static inline real rangeNoise(const real* __restrict abs, const int32_t* __restrict ix, int start, int end, real dequant) {
  real noise = 0;
  for (int i = start; i < end; i++) {
    const real d = abs[i] - POW43[ix[i]] * dequant;
    noise += d * d;
  }
  return noise;
}

// ---------------------------------------------------------------------------------------
// Huffman (huffman-coder.js)
// ---------------------------------------------------------------------------------------

/** Máximos por tramo (banda o banda × ventana) para elegir tablas sin recorrer las líneas. */
struct TramoMaxima {
  const int32_t* starts = nullptr;
  const int32_t* ends = nullptr;
  const int32_t* max = nullptr;
  int count = 0;
};

/** Tablas derivadas: bits por par con los signos, empaquetadas de dos en dos. */
struct HuffmanCosts {
  /** Bits por par (con signos) de cada tabla: PAIR_BITS[t][x · xlen + y]. */
  uint8_t pairBits[32][256];
  uint8_t quadBitsA[16];
  uint8_t quadBitsB[16];
  /** Pares empaquetados (16 bits por tabla) de cada clase, por su primera tabla. */
  uint32_t packed[16][256];
  uint32_t packedEscape[256];
  bool ready = false;

  void build() {
    if (ready) return;
    for (int t = 0; t < 32; t++) {
      const int n = PAIR_XLEN[t];
      const uint8_t* lengths = PAIR_LENGTHS + PAIR_OFFSET[t];
      for (int x = 0; x < n; x++) {
        for (int y = 0; y < n; y++) pairBits[t][x * n + y] = (uint8_t)(lengths[x * n + y] + (x > 0 ? 1 : 0) + (y > 0 ? 1 : 0));
      }
    }
    for (int i = 0; i < 16; i++) {
      const int signs = (i & 1) + ((i >> 1) & 1) + ((i >> 2) & 1) + ((i >> 3) & 1);
      quadBitsA[i] = (uint8_t)(QUAD_LENGTHS[i] + signs);
      quadBitsB[i] = (uint8_t)(QUAD_LENGTHS[16 + i] + signs);
    }
    pack(packed[2], 2, 3);
    pack(packed[5], 5, 6);
    pack(packed[7], 7, 8);
    pack(packed[10], 10, 11);
    pack(packed[13], 13, 15);
    pack(packedEscape, 16, 24);
    ready = true;
  }

 private:
  void pack(uint32_t* target, int a, int b) {
    const int n = PAIR_XLEN[a];
    for (int i = 0; i < n * n; i++) target[i] = (uint32_t)pairBits[a][i] | ((uint32_t)pairBits[b][i] << 16);
  }
};

static HuffmanCosts huffmanCosts;

/** Tablas candidatas sin escape según el máximo de la región (1..15). */
static const int8_t DIRECT_CANDIDATES[16][3] = {
    {-1, -1, -1}, {1, -1, -1}, {2, 3, -1},    {5, 6, -1},     {7, 8, 9},   {7, 8, 9},   {10, 11, 12}, {10, 11, 12},
    {13, 15, -1}, {13, 15, -1}, {13, 15, -1}, {13, 15, -1}, {13, 15, -1}, {13, 15, -1}, {13, 15, -1}, {13, 15, -1},
};

constexpr int WINDOW_SWITCHING_REGION = 36;

/** Añade el bit de signo de `sample` (1 si es negativo) a la derecha de `value`. */
static inline uint32_t appendSign(uint32_t value, real sample) {
  return (value << 1) | (sample < 0 ? 1u : 0u);
}

/**
 * Codificación entrópica de un gránulo cuantizado: regiones big_values (tres subregiones),
 * count1 y ceros finales, con la tabla más barata por región. `countBits` y `write` recorren
 * los mismos símbolos, así que el conteo coincide bit a bit con lo escrito.
 */
class HuffmanCoder {
 public:
  void configure(const uint16_t* longBands) {
    bands = longBands;
    huffmanCosts.build();
  }

  int countBits(const int32_t* ix, GranuleInfo& info, int end, const TramoMaxima* maxima_) {
    maxima = maxima_;
    int i = end;
#if defined(ALAMBIQUE_SIMD)
    // Los ceros finales y la zona count1 (valores ≤ 1), de cuatro en cuatro.
    while (i >= 4 && !wasm_v128_any_true(wasm_v128_load(ix + i - 4))) i -= 4;
#endif
    while (i > 1 && ix[i - 1] == 0 && ix[i - 2] == 0) i -= 2;
    int count1 = 0;
#if defined(ALAMBIQUE_SIMD)
    const v128_t one = wasm_i32x4_splat(1);
    while (i > 3 && !wasm_v128_any_true(wasm_i32x4_gt(wasm_v128_load(ix + i - 4), one))) {
      count1++;
      i -= 4;
    }
#endif
    while (i > 3 && ix[i - 1] <= 1 && ix[i - 2] <= 1 && ix[i - 3] <= 1 && ix[i - 4] <= 1) {
      count1++;
      i -= 4;
    }
    const int bigEnd = i;
    info.bigValues = bigEnd >> 1;
    info.count1 = count1;

    int bitsA = 0;
    int bitsB = 0;
    for (int p = bigEnd, stop = bigEnd + 4 * count1; p < stop; p += 4) {
      const int idx = (ix[p] << 3) | (ix[p + 1] << 2) | (ix[p + 2] << 1) | ix[p + 3];
      bitsA += huffmanCosts.quadBitsA[idx];
      bitsB += huffmanCosts.quadBitsB[idx];
    }
    int total;
    if (bitsB < bitsA) {
      info.count1Table = 1;
      total = bitsB;
    } else {
      info.count1Table = 0;
      total = bitsA;
    }

    if (bigEnd == 0) {
      info.region0Count = 0;
      info.region1Count = 0;
      info.address1 = 0;
      info.address2 = 0;
      info.table0 = 0;
      info.table1 = 0;
      info.table2 = 0;
      return total;
    }

    if (info.blockType == BLOCK_NORMAL) {
      subdivide(bigEnd, info);
    } else {
      info.region0Count = 0;
      info.region1Count = 0;
      info.address1 = bigEnd < WINDOW_SWITCHING_REGION ? bigEnd : WINDOW_SWITCHING_REGION;
      info.address2 = bigEnd;
    }
    total += chooseRegion(ix, 0, info.address1);
    info.table0 = choice;
    total += chooseRegion(ix, info.address1, info.address2);
    info.table1 = choice;
    total += chooseRegion(ix, info.address2, bigEnd);
    info.table2 = choice;
    return total;
  }

  /** Escribe los datos Huffman (part3) del gránulo. */
  void write(const int32_t* ix, const real* xr, const GranuleInfo& info, BitWriter& out) const {
    const int bigEnd = info.bigValues << 1;
    writePairs(ix, xr, 0, info.address1, info.table0, out);
    writePairs(ix, xr, info.address1, info.address2, info.table1, out);
    writePairs(ix, xr, info.address2, bigEnd, info.table2, out);
    const uint8_t* codes = QUAD_CODES + 16 * info.count1Table;
    const uint8_t* lengths = QUAD_LENGTHS + 16 * info.count1Table;
    for (int p = bigEnd, stop = bigEnd + 4 * info.count1; p < stop; p += 4) {
      const int v = ix[p];
      const int w = ix[p + 1];
      const int x = ix[p + 2];
      const int y = ix[p + 3];
      const int idx = (v << 3) | (w << 2) | (x << 1) | y;
      uint32_t value = codes[idx];
      int count = lengths[idx];
      if (v != 0) {
        value = appendSign(value, xr[p]);
        count++;
      }
      if (w != 0) {
        value = appendSign(value, xr[p + 1]);
        count++;
      }
      if (x != 0) {
        value = appendSign(value, xr[p + 2]);
        count++;
      }
      if (y != 0) {
        value = appendSign(value, xr[p + 3]);
        count++;
      }
      out.write(value, count);
    }
  }

 private:
  const uint16_t* bands = nullptr;
  const TramoMaxima* maxima = nullptr;
  int choice = 0;

  void subdivide(int bigEnd, GranuleInfo& info) const {
    const uint16_t* b = bands;
    int bandCount = 0;
    while (b[bandCount] < bigEnd) bandCount++;
    int r0 = REGION_SUBDIVISION[2 * bandCount];
    while (r0 > 0 && b[r0 + 1] > bigEnd) r0--;
    int r1 = REGION_SUBDIVISION[2 * bandCount + 1];
    while (r1 > 0 && b[r0 + r1 + 2] > bigEnd) r1--;
    info.region0Count = r0;
    info.region1Count = r1;
    const int a1 = b[r0 + 1];
    const int a2 = b[r0 + r1 + 2];
    info.address1 = a1 < bigEnd ? a1 : bigEnd;
    info.address2 = a2 < bigEnd ? a2 : bigEnd;
  }

  int chooseRegion(const int32_t* ix, int start, int end) {
    if (start >= end) {
      choice = 0;
      return 0;
    }
    const int max = regionMax(ix, start, end);
    if (max == 0) {
      choice = 0;
      return 0;
    }
    return max <= 15 ? chooseDirect(ix, start, end, max) : chooseEscape(ix, start, end, max);
  }

  int regionMax(const int32_t* ix, int start, int end) const {
    if (maxima != nullptr) {
      int max = 0;
      for (int t = 0; t < maxima->count; t++) {
        if (maxima->ends[t] <= start) continue;
        if (maxima->starts[t] >= end) break;
        if (maxima->max[t] > max) max = maxima->max[t];
      }
      if (max > 1) return max;
    }
    int max = 0;
    for (int i = start; i < end; i++) max = max_of(max, (int)ix[i]);
    return max;
  }

  int chooseDirect(const int32_t* ix, int start, int end, int max) {
    const int8_t* candidates = DIRECT_CANDIDATES[max];
    const int first = candidates[0];
    const int n = PAIR_XLEN[first];
    if (candidates[1] < 0) {
      const uint8_t* bits = huffmanCosts.pairBits[first];
      int s = 0;
      for (int i = start; i < end; i += 2) s += bits[ix[i] * n + ix[i + 1]];
      choice = first;
      return s;
    }
    const uint32_t* packed = huffmanCosts.packed[first];
    if (candidates[2] < 0) {
      uint32_t sum = 0;
      for (int i = start; i < end; i += 2) sum += packed[ix[i] * n + ix[i + 1]];
      const int s0 = (int)(sum & 0xffff);
      const int s1 = (int)(sum >> 16);
      if (s1 < s0) {
        choice = candidates[1];
        return s1;
      }
      choice = first;
      return s0;
    }
    const uint8_t* b2 = huffmanCosts.pairBits[candidates[2]];
    uint32_t sum = 0;
    int s2 = 0;
    for (int i = start; i < end; i += 2) {
      const int idx = ix[i] * n + ix[i + 1];
      sum += packed[idx];
      s2 += b2[idx];
    }
    const int s0 = (int)(sum & 0xffff);
    const int s1 = (int)(sum >> 16);
    int best = first;
    int bestBits = s0;
    if (s1 < bestBits) {
      best = candidates[1];
      bestBits = s1;
    }
    if (s2 < bestBits) {
      best = candidates[2];
      bestBits = s2;
    }
    choice = best;
    return bestBits;
  }

  static int escapeTableFor(int first, int excess) {
    for (int t = first; t < first + 8; t++) {
      if ((1 << PAIR_LINBITS[t]) - 1 >= excess) return t;
    }
    return first + 7;
  }

  int chooseEscape(const int32_t* ix, int start, int end, int max) {
    const int excess = max - 15;
    const int t16 = escapeTableFor(16, excess);
    const int t24 = escapeTableFor(24, excess);
    const uint32_t* packed = huffmanCosts.packedEscape;
    uint32_t sum = 0;
    int escapes = 0;
    for (int i = start; i < end; i += 2) {
      int x = ix[i];
      int y = ix[i + 1];
      if (x > 14) {
        x = 15;
        escapes++;
      }
      if (y > 14) {
        y = 15;
        escapes++;
      }
      sum += packed[(x << 4) | y];
    }
    const int s16 = (int)(sum & 0xffff) + escapes * PAIR_LINBITS[t16];
    const int s24 = (int)(sum >> 16) + escapes * PAIR_LINBITS[t24];
    if (s24 < s16) {
      choice = t24;
      return s24;
    }
    choice = t16;
    return s16;
  }

  /** Orden de cada par: código, [linbits x], [signo x], [linbits y], [signo y]; campos contiguos juntos. */
  static void writePairs(const int32_t* ix, const real* xr, int start, int end, int tableIndex, BitWriter& out) {
    if (tableIndex == 0 || start >= end) return;
    const uint16_t* codes = PAIR_CODES + PAIR_OFFSET[tableIndex];
    const uint8_t* lengths = PAIR_LENGTHS + PAIR_OFFSET[tableIndex];
    const int linbits = PAIR_LINBITS[tableIndex];
    const int n = PAIR_XLEN[tableIndex];
    for (int i = start; i < end; i += 2) {
      const int x = ix[i];
      const int y = ix[i + 1];
      if (linbits == 0) {
        const int idx = x * n + y;
        uint32_t value = codes[idx];
        int count = lengths[idx];
        if (x != 0) {
          value = appendSign(value, xr[i]);
          count++;
        }
        if (y != 0) {
          value = appendSign(value, xr[i + 1]);
          count++;
        }
        out.write(value, count);
      } else {
        const int xc = x > 14 ? 15 : x;
        const int yc = y > 14 ? 15 : y;
        const int idx = (xc << 4) | yc;
        out.write(codes[idx], lengths[idx]);
        writeEscapedValue(out, x, xc == 15, linbits, xr[i]);
        writeEscapedValue(out, y, yc == 15, linbits, xr[i + 1]);
      }
    }
  }

  static void writeEscapedValue(BitWriter& out, int magnitude, bool escaped, int linbits, real sample) {
    uint32_t value = 0;
    int count = 0;
    if (escaped) {
      value = (uint32_t)(magnitude - 15);
      count = linbits;
    }
    if (magnitude != 0) {
      value = appendSign(value, sample);
      count++;
    }
    out.write(value, count);
  }
};

// ---------------------------------------------------------------------------------------
// Bucle de ruido (noise-allocator.js)
// ---------------------------------------------------------------------------------------

constexpr int MAX_OUTER_ITERATIONS = 18;
/** Vueltas seguidas sin mejorar la mejor tras las que se deja de buscar. */
constexpr int PATIENCE = 3;
/** Una vuelta sin mejora con al menos tantas bandas audibles de más que la mejor: se para. */
constexpr int DIVERGENCE_BANDS = 4;
constexpr int NO_STEP = -0x7fffffff;

/** Tramos de cuantización de un tipo de bloque, con el hueco de su factor y su tope. */
struct BandLayout {
  int count = 0;
  int32_t starts[SLOTS] = {};
  int32_t ends[SLOTS] = {};
  int32_t slots[SLOTS] = {};
  int32_t limits[SLOTS] = {};

  void configureLong(const uint16_t* edges) {
    count = 22;
    for (int b = 0; b < 22; b++) {
      starts[b] = edges[b];
      ends[b] = edges[b + 1];
      slots[b] = b < 21 ? b : -1;
      limits[b] = b < 11 ? 15 : 7;
    }
  }

  /** Orden de flujo de los bloques cortos: banda, luego ventana. */
  void configureShort(const uint16_t* edges) {
    count = 39;
    int t = 0;
    for (int b = 0; b < 13; b++) {
      const int width = edges[b + 1] - edges[b];
      for (int k = 0; k < 3; k++) {
        const int start = 3 * edges[b] + k * width;
        starts[t] = start;
        ends[t] = start + width;
        slots[t] = b < 12 ? 3 * b + k : -1;
        limits[t] = b < 6 ? 15 : 7;
        t++;
      }
    }
  }
};

/**
 * Cuantización de un gránulo de un canal con conformación del ruido (ver noise-allocator.js):
 * bucle interno de búsqueda galopante + bisección del paso global más fino que cabe; bucle
 * externo que amplifica las bandas con ruido audible y conserva la mejor iteración. Cada
 * búsqueda arranca en el paso previsto y guarda el último paso que cabe para no recalcularlo;
 * el bucle externo para tras PATIENCE vueltas sin mejora o si diverge (DIVERGENCE_BANDS).
 */
class NoiseAllocator {
 public:
  void configure(const uint16_t* longEdges, const uint16_t* shortEdges, int maxOuterIterations) {
    coder.configure(longEdges);
    longLayout.configureLong(longEdges);
    shortLayout.configureShort(shortEdges);
    iterations = max_of(1, maxOuterIterations);
    reset();
  }

  void reset() {
    lastStep = 0;
    firstStep = 0;
  }

  /** Cuantiza el gránulo y deja el resultado en `info` (con su blockType ya fijado). */
  int quantize(const real* xr, const real* xmin, GranuleInfo& info, int budget, int spectrumEnd) {
    const BandLayout& layout = info.blockType == BLOCK_SHORT ? shortLayout : longLayout;
    const int activeEnd_ = prepareMagnitudes(xr, abs, xr34, spectrumEnd);
    if (activeEnd_ == 0) {
      info.clear();
      zero(bestIx, GRANULE_SIZE);
      return 0;
    }
    activeEnd = (activeEnd_ + 1) & ~1;
    zero(ix, GRANULE_SIZE);
    zero(bandNonzero, SLOTS);
    maxima.starts = layout.starts;
    maxima.ends = layout.ends;
    maxima.max = bandMaxIx;
    maxima.count = layout.count;
    measureBands(layout);
    const int limit = min_of(budget, MAX_GRANULE_CHANNEL_BITS);
    work = info;
    zero(work.sf, SLOTS);
    work.scalefacScale = 0;

    int bestOver = 0x7fffffff;
    double bestOverNoise = __builtin_inf();
    bool found = false;
    int stale = 0;
    for (int iteration = 0; iteration < iterations; iteration++) {
      const int part2 = selectScalefacCompress(work);
      if (part2 < 0) break;
      updateBandFactors(layout);
      const int start = iteration == 0 ? firstStep : lastStep + predictedDelta;
      const int step = findFinestStep(layout, limit - part2, start);
      if (step > MAX_STEP) break;
      if (iteration == 0) firstStep = step;
      work.globalGain = step + 210;
      work.part23Length = part2 + evaluatedBits;
      const bool isLast = iteration + 1 == iterations;
      int over = 0;
      if (iteration > 0 || !isLast) {
        over = measureNoise(layout, step, xmin);
      } else {
        overNoise = 0;
      }
      if (over < bestOver || (over == bestOver && overNoise < bestOverNoise)) {
        bestOver = over;
        bestOverNoise = overNoise;
        best = work;
        copy(bestIx, ix, GRANULE_SIZE);
        found = true;
        stale = 0;
      } else {
        stale++;
      }
      if (isLast || over == 0 || stale >= PATIENCE) break;
      if (stale > 0 && over >= bestOver + DIVERGENCE_BANDS) break;
      if (!amplify(layout, xmin)) break;
    }
    if (!found) {
      info.clear();
      zero(bestIx, GRANULE_SIZE);
      return 0;
    }
    info = best;
    return info.part23Length;
  }

  /** Escribe los datos Huffman del último gránulo cuantizado (los signos salen de `xr`). */
  void writeHuffman(const real* xr, const GranuleInfo& info, BitWriter& out) const {
    coder.write(bestIx, xr, info, out);
  }

 private:
  HuffmanCoder coder;
  BandLayout longLayout;
  BandLayout shortLayout;
  int iterations = MAX_OUTER_ITERATIONS;
  ALIGNED real abs[GRANULE_SIZE] = {};
  ALIGNED real xr34[GRANULE_SIZE] = {};
  real bandMax34[SLOTS] = {};
  real bandScale[SLOTS] = {};
  real bandDequant[SLOTS] = {};
  real bandEnergy[SLOTS] = {};
  real noise[SLOTS] = {};
  int32_t bandMaxIx[SLOTS] = {};
  uint8_t bandNonzero[SLOTS] = {};
  TramoMaxima maxima;
  int activeEnd = GRANULE_SIZE;
  ALIGNED int32_t ix[GRANULE_SIZE] = {};
  ALIGNED int32_t bestIx[GRANULE_SIZE] = {};
  GranuleInfo work;
  GranuleInfo best;
  /** Paso que cupo en la última búsqueda (el punto de partida de la siguiente). */
  int lastStep = 0;
  /** Paso de la primera vuelta del último gránulo: de ahí parte la del siguiente. */
  int firstStep = 0;
  /** Cuántos pasos más grueso se espera el paso tras la última amplificación. */
  int predictedDelta = 0;
  /** Copia de `ix`, `bandNonzero` y los campos Huffman en el último paso evaluado que cabía. */
  ALIGNED int32_t fitIx[GRANULE_SIZE] = {};
  uint8_t fitNonzero[SLOTS] = {};
  GranuleInfo fitInfo;
  int fitStep = NO_STEP;
  int fitBits = 0;
  int evaluatedStep = NO_STEP;
  int evaluatedBits = 0;
  double overNoise = 0;

  void measureBands(const BandLayout& layout) {
    for (int t = 0; t < layout.count; t++) {
      real max = 0;
      real energy = 0;
      for (int i = layout.starts[t]; i < layout.ends[t]; i++) {
        if (xr34[i] > max) max = xr34[i];
        energy += abs[i] * abs[i];
      }
      bandMax34[t] = max;
      bandEnergy[t] = energy;
    }
  }

  void updateBandFactors(const BandLayout& layout) {
    const int multiplier = work.scalefacScale == 1 ? 2 : 1;
    for (int t = 0; t < layout.count; t++) {
      const int slot = layout.slots[t];
      const int k = slot >= 0 ? work.sf[slot] * multiplier : 0;
      bandScale[t] = SCALEFACTOR_GAIN34[k];
      bandDequant[t] = SCALEFACTOR_DEQUANT[k];
    }
    evaluatedStep = NO_STEP;
  }

  int findFinestStep(const BandLayout& layout, int budget, int start) {
    fitStep = NO_STEP;
    const int first = min_of(MAX_STEP, max_of(MIN_STEP, start));
    int fits;
    int fails;
    if (probe(layout, first, budget) <= budget) {
      fits = first;
      int delta = 1;
      fails = fits - delta;
      while (fails >= MIN_STEP && probe(layout, fails, budget) <= budget) {
        fits = fails;
        delta *= 2;
        fails = fits - delta;
      }
      if (fails < MIN_STEP) fails = MIN_STEP - 1;
    } else {
      fails = first;
      int delta = 1;
      fits = fails + delta;
      while (fits <= MAX_STEP && probe(layout, fits, budget) > budget) {
        fails = fits;
        delta *= 2;
        fits = fails + delta;
      }
      if (fits > MAX_STEP) {
        if (fails == MAX_STEP || probe(layout, MAX_STEP, budget) > budget) return MAX_STEP + 1;
        fits = MAX_STEP;
      }
    }
    while (fits - fails > 1) {
      // Math.floor de la media: con enteros negativos hay que redondear hacia −∞.
      const int sum = fits + fails;
      const int mid = sum >= 0 ? sum / 2 : -((-sum + 1) / 2);
      if (probe(layout, mid, budget) <= budget) fits = mid;
      else fails = mid;
    }
    // Si lo último evaluado fue un paso que no cabía, se recupera el que sí (sin recalcularlo).
    if (evaluatedStep != fits) {
      if (fitStep == fits) restoreFit();
      else evaluate(layout, fits);
    }
    lastStep = fits;
    return fits;
  }

  /** Evalúa un paso y, si cabe, guarda su resultado (el último que cabe es el que se devuelve). */
  int probe(const BandLayout& layout, int step, int budget) {
    const int bits = evaluate(layout, step);
    if (bits <= budget && step != fitStep) {
      copy(fitIx, ix, activeEnd);
      copy(fitNonzero, bandNonzero, SLOTS);
      fitInfo.copyHuffmanFrom(work);
      fitStep = step;
      fitBits = bits;
    }
    return bits;
  }

  /** Recupera el paso guardado: por encima del espectro activo `ix` vale cero siempre. */
  void restoreFit() {
    copy(ix, fitIx, activeEnd);
    copy(bandNonzero, fitNonzero, SLOTS);
    work.copyHuffmanFrom(fitInfo);
    evaluatedStep = fitStep;
    evaluatedBits = fitBits;
  }

  int evaluate(const BandLayout& layout, int step) {
    if (step == evaluatedStep) return evaluatedBits;
    const real scale = stepScale(step);
    int bits = 0;
    for (int t = 0; t < layout.count; t++) {
      const real peak = bandMax34[t];
      if (peak == 0) {
        bandMaxIx[t] = 0;
        continue;
      }
      const real s = scale * bandScale[t];
      const real top = peak * s + QUANT_ROUNDING;
      if (top >= (real)(MAX_QUANTIZED_VALUE + 1)) {
        bits = INFEASIBLE_BITS;
        break;
      }
      bandMaxIx[t] = (int32_t)top;
      if (top < 1) {
        if (bandNonzero[t] != 0) {
          zero(ix + layout.starts[t], layout.ends[t] - layout.starts[t]);
          bandNonzero[t] = 0;
        }
        continue;
      }
      quantizeRange(xr34, layout.starts[t], layout.ends[t], s, ix);
      bandNonzero[t] = 1;
    }
    if (bits == 0) bits = coder.countBits(ix, work, activeEnd, &maxima);
    evaluatedStep = step;
    evaluatedBits = bits;
    return bits;
  }

  int measureNoise(const BandLayout& layout, int step, const real* xmin) {
    const real base = stepDequant(step);
    int over = 0;
    double overNoise_ = 0;
    for (int t = 0; t < layout.count; t++) {
      if (bandMax34[t] == 0) {
        noise[t] = 0;
        continue;
      }
      real bandNoise;
      if (bandNonzero[t] == 0) {
        bandNoise = bandEnergy[t];
      } else {
        bandNoise = rangeNoise(abs, ix, layout.starts[t], layout.ends[t], base * bandDequant[t]);
      }
      noise[t] = bandNoise;
      const real ratio = bandNoise / xmin[t];
      if (ratio > 1) {
        over++;
        overNoise_ += 10 * math_log10((double)ratio);
      }
    }
    overNoise = overNoise_;
    return over;
  }

  /**
   * Sube el factor de escala de los tramos con ruido audible y prevé cuánto habrá que
   * engrosar el paso global para pagarlo: 2·(1 + s) pasos por la fracción de líneas con
   * valores que se amplificaron (0 al pasar a scalefac_scale = 1). Ver noise-allocator.js.
   */
  bool amplify(const BandLayout& layout, const real* xmin) {
    bool changed = false;
    bool saturated = false;
    int codedLines = 0;
    int amplifiedLines = 0;
    for (int t = 0; t < layout.count; t++) {
      const int width = layout.ends[t] - layout.starts[t];
      if (bandNonzero[t] != 0) codedLines += width;
      const int slot = layout.slots[t];
      if (slot < 0 || noise[t] <= xmin[t]) continue;
      if (work.sf[slot] < layout.limits[t]) {
        work.sf[slot]++;
        changed = true;
        if (bandNonzero[t] != 0) amplifiedLines += width;
      } else {
        saturated = true;
      }
    }
    // round(2·(1 + s)·amplificadas / codificadas), en enteros como en JavaScript.
    predictedDelta = codedLines > 0 ? (4 * (1 + work.scalefacScale) * amplifiedLines + codedLines) / (2 * codedLines) : 0;
    if (saturated && work.scalefacScale == 0) {
      work.scalefacScale = 1;
      for (int t = 0; t < layout.count; t++) {
        const int slot = layout.slots[t];
        if (slot >= 0) work.sf[slot] = (work.sf[slot] + 1) >> 1;
      }
      changed = true;
      predictedDelta = 0;
    }
    if (!changed) return false;
    for (int t = 0; t < layout.count; t++) {
      const int slot = layout.slots[t];
      if (slot >= 0 && work.sf[slot] == 0) return true;
    }
    return false;
  }
};

}  // namespace mp3
