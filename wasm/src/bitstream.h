// Flujo de bits: escritor de bits, información lateral de cada gránulo, factores de escala,
// cabecera e información lateral del frame, y ensamblador de frames con depósito de bits.
// Traducción de bit-writer.js, granule-info.js, scalefactors.js, frame-header.js,
// frame-assembler.js y byte-sink.js.
#pragma once

#include "common.h"
#include "tables.generated.h"

namespace mp3 {

/**
 * Escritor de bits MSB primero sobre un búfer fijo. Acumula en 32 bits y vuelca bytes en
 * cuanto los hay: el acumulador nunca guarda más de 7 bits pendientes, así que cada llamada
 * admite hasta 24 bits.
 */
class BitWriter {
 public:
  uint8_t* bytes = nullptr;
  int bytePos = 0;

  void attach(uint8_t* buffer) {
    bytes = buffer;
    reset();
  }

  void reset() {
    bytePos = 0;
    acc = 0;
    accBits = 0;
  }

  /** Escribe los `count` bits menos significativos de `value` (0 ≤ count ≤ 24). */
  inline void write(uint32_t value, int count) {
    if (count == 0) return;
    const uint32_t merged = (acc << count) | (value & ((1u << count) - 1u));
    int bits = accBits + count;
    while (bits >= 8) {
      bits -= 8;
      bytes[bytePos++] = (uint8_t)(merged >> bits);
    }
    acc = merged & ((1u << bits) - 1u);
    accBits = bits;
  }

  /** Rellena con ceros hasta el siguiente límite de byte. */
  void alignToByte() {
    if (accBits > 0) write(0, 8 - accBits);
  }

 private:
  uint32_t acc = 0;
  int accBits = 0;
};

/** Información lateral de un gránulo y canal (ver granule-info.js). */
struct GranuleInfo {
  int blockType = BLOCK_NORMAL;
  int part23Length = 0;
  int part2Length = 0;
  int bigValues = 0;
  int count1 = 0;
  int globalGain = 210;
  int scalefacCompress = 0;
  int scalefacScale = 0;
  int table0 = 0;
  int table1 = 0;
  int table2 = 0;
  int region0Count = 0;
  int region1Count = 0;
  int count1Table = 0;
  int address1 = 0;
  int address2 = 0;
  int sf[SLOTS] = {};

  /** Deja el gránulo en silencio conservando el tipo de bloque. */
  void clear() {
    const int type = blockType;
    *this = GranuleInfo();
    blockType = type;
  }

  /** Copia solo los campos que fija el conteo Huffman (regiones, tablas y count1). */
  void copyHuffmanFrom(const GranuleInfo& other) {
    bigValues = other.bigValues;
    count1 = other.count1;
    count1Table = other.count1Table;
    table0 = other.table0;
    table1 = other.table1;
    table2 = other.table2;
    region0Count = other.region0Count;
    region1Count = other.region1Count;
    address1 = other.address1;
    address2 = other.address2;
  }
};

/**
 * Elige el scalefac_compress más barato que admite los factores del gránulo.
 * @returns bits de part2, o -1 si ningún índice los admite.
 */
static inline int selectScalefacCompress(GranuleInfo& info) {
  const int* sf = info.sf;
  int max1 = 0;
  int max2 = 0;
  int count1;
  int count2;
  if (info.blockType == BLOCK_SHORT) {
    for (int s = 0; s < 18; s++) max1 = max_of(max1, sf[s]);
    for (int s = 18; s < 36; s++) max2 = max_of(max2, sf[s]);
    count1 = 18;
    count2 = 18;
  } else {
    for (int b = 0; b < 11; b++) max1 = max_of(max1, sf[b]);
    for (int b = 11; b < 21; b++) max2 = max_of(max2, sf[b]);
    count1 = 11;
    count2 = 10;
  }
  int best = -1;
  int bestBits = 0x7fffffff;
  for (int c = 0; c < 16; c++) {
    if (max1 > (1 << SLEN1[c]) - 1 || max2 > (1 << SLEN2[c]) - 1) continue;
    const int bits = count1 * SLEN1[c] + count2 * SLEN2[c];
    if (bits < bestBits) {
      bestBits = bits;
      best = c;
    }
  }
  if (best < 0) return -1;
  info.scalefacCompress = best;
  info.part2Length = bestBits;
  return bestBits;
}

/** Escribe los factores de escala del gránulo (part2). */
static inline void writeScalefactors(BitWriter& out, const GranuleInfo& info) {
  const int slen1 = SLEN1[info.scalefacCompress];
  const int slen2 = SLEN2[info.scalefacCompress];
  if (info.blockType == BLOCK_SHORT) {
    for (int s = 0; s < 18; s++) out.write((uint32_t)info.sf[s], slen1);
    for (int s = 18; s < 36; s++) out.write((uint32_t)info.sf[s], slen2);
  } else {
    for (int b = 0; b < 11; b++) out.write((uint32_t)info.sf[b], slen1);
    for (int b = 11; b < 21; b++) out.write((uint32_t)info.sf[b], slen2);
  }
}

constexpr int HEADER_BYTES = 4;

static inline int sideInfoBytes(int channels) {
  return channels == 1 ? 17 : 32;
}

/** Cabecera de 32 bits: sincronía, MPEG-1, Layer III, sin CRC. */
static inline void writeFrameHeader(BitWriter& out, int bitrateIndex, int sampleRateCode, int padding, int channelMode,
                                    int modeExtension) {
  out.write(0xfff, 12);
  out.write(1, 1);
  out.write(1, 2);
  out.write(1, 1);
  out.write((uint32_t)bitrateIndex, 4);
  out.write((uint32_t)sampleRateCode, 2);
  out.write((uint32_t)padding, 1);
  out.write(0, 1);
  out.write((uint32_t)channelMode, 2);
  out.write((uint32_t)modeExtension, 2);
  out.write(0, 1);
  out.write(1, 1);
  out.write(0, 2);
}

/** Información lateral de MPEG-1 (sin reutilización de factores entre gránulos). */
static inline void writeSideInfo(BitWriter& out, int mainDataBegin, int channels, const GranuleInfo granules[2][MAX_CHANNELS]) {
  out.write((uint32_t)mainDataBegin, 9);
  out.write(0, channels == 1 ? 5 : 3);
  for (int ch = 0; ch < channels; ch++) out.write(0, 4);
  for (int gr = 0; gr < 2; gr++) {
    for (int ch = 0; ch < channels; ch++) {
      const GranuleInfo& g = granules[gr][ch];
      out.write((uint32_t)g.part23Length, 12);
      out.write((uint32_t)g.bigValues, 9);
      out.write((uint32_t)g.globalGain, 8);
      out.write((uint32_t)g.scalefacCompress, 4);
      if (g.blockType == BLOCK_NORMAL) {
        out.write(0, 1);
        out.write((uint32_t)g.table0, 5);
        out.write((uint32_t)g.table1, 5);
        out.write((uint32_t)g.table2, 5);
        out.write((uint32_t)g.region0Count, 4);
        out.write((uint32_t)g.region1Count, 3);
      } else {
        out.write(1, 1);
        out.write((uint32_t)g.blockType, 2);
        out.write(0, 1);
        out.write((uint32_t)g.table0, 5);
        out.write((uint32_t)g.table1, 5);
        out.write(0, 9);
      }
      out.write(0, 1);
      out.write((uint32_t)g.scalefacScale, 1);
      out.write((uint32_t)g.count1Table, 1);
    }
  }
}

/** Destino de los frames terminados: un búfer de capacidad fija que reserva JavaScript. */
struct ByteSink {
  uint8_t* data = nullptr;
  int capacity = 0;
  int length = 0;
  bool overflow = false;

  void append(const uint8_t* source, int count) {
    if (length + count > capacity) {
      overflow = true;
      return;
    }
    copy(data + length, source, count);
    length += count;
  }
};

/**
 * Ensamblador de frames con depósito de bits (ver frame-assembler.js): guarda los frames
 * pendientes, vierte el flujo de datos principales en sus ranuras y emite cada frame en
 * cuanto su ranura se llena. El relleno son ceros.
 */
class FrameAssembler {
 public:
  static constexpr int QUEUE_CAPACITY = 32;
  static constexpr int MAX_FRAME_BYTES = 1441;

  ByteSink* sink = nullptr;
  bool failed = false;

  void reset() {
    head = 0;
    count = 0;
    streamPos = 0;
    capacityEnd = 0;
    failed = false;
  }

  /** Bytes libres en ranuras pendientes: el depósito disponible para el próximo frame. */
  int reservoirBytes() const {
    return capacityEnd - streamPos;
  }

  void limitReservoir(int maxBytes) {
    const int excess = reservoirBytes() - maxBytes;
    if (excess > 0) streamPos += excess;
  }

  void pushFrame(const uint8_t* head_, int headLength, int frameSize) {
    if (count == QUEUE_CAPACITY) {
      failed = true;
      return;
    }
    const int idx = (head + count) % QUEUE_CAPACITY;
    uint8_t* buf = buffers[idx];
    copy(buf, head_, headLength);
    zero(buf + headLength, frameSize - headLength);
    frameSize_[idx] = frameSize;
    slotOffset[idx] = headLength;
    slotStart[idx] = capacityEnd;
    capacityEnd += frameSize - headLength;
    count++;
  }

  void writeMainData(const uint8_t* data, int length) {
    if (streamPos + length > capacityEnd) {
      failed = true;
      return;
    }
    int written = 0;
    int rel = 0;
    while (written < length) {
      const int idx = (head + rel) % QUEUE_CAPACITY;
      const int slotLength = frameSize_[idx] - slotOffset[idx];
      const int within = streamPos - slotStart[idx];
      if (within >= slotLength) {
        rel++;
        continue;
      }
      const int n = min_of(slotLength - within, length - written);
      copy(buffers[idx] + slotOffset[idx] + within, data + written, n);
      written += n;
      streamPos += n;
    }
  }

  void emitCompleted() {
    while (count > 0) {
      const int idx = head;
      const int end = slotStart[idx] + (frameSize_[idx] - slotOffset[idx]);
      if (end > streamPos) break;
      sink->append(buffers[idx], frameSize_[idx]);
      head = (head + 1) % QUEUE_CAPACITY;
      count--;
    }
  }

  void finish() {
    streamPos = capacityEnd;
    emitCompleted();
  }

 private:
  uint8_t buffers[QUEUE_CAPACITY][MAX_FRAME_BYTES];
  int frameSize_[QUEUE_CAPACITY] = {};
  int slotOffset[QUEUE_CAPACITY] = {};
  int slotStart[QUEUE_CAPACITY] = {};
  int head = 0;
  int count = 0;
  int streamPos = 0;
  int capacityEnd = 0;
};

}  // namespace mp3
