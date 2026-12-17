// Tipos, constantes y utilidades comunes del codificador MP3 en WebAssembly.
//
// Se compila sin biblioteca estándar (-nostdlib): la memoria es estática o sale de un
// montículo lineal propio, y las funciones matemáticas están en math.h.
//
// Dos compilaciones:
//  - producción: `real` es float, con SIMD de 128 bits (-msimd128) y aritmética que el
//    compilador puede reasociar para vectorizar sumas;
//  - validación (ALAMBIQUE_F64): `real` es double y las funciones trascendentes vienen de
//    Math (JavaScript), de modo que la salida coincide byte a byte con la versión JS. Sirve
//    para comprobar que la traducción es fiel; no se distribuye.
#pragma once

#include <stddef.h>
#include <stdint.h>

#if defined(ALAMBIQUE_F64)
typedef double real;
#else
typedef float real;
#endif

// SIMD explícito (núcleos donde el compilador no vectoriza solo) solo en producción: la de
// validación sigue los bucles escalares, que hacen las mismas operaciones que JavaScript.
#if !defined(ALAMBIQUE_F64) && defined(__wasm_simd128__)
#define ALAMBIQUE_SIMD 1
#include <wasm_simd128.h>
#endif

/** Constante del tipo de las muestras. */
#define R(x) ((real)(x))

#define EXPORT(name) extern "C" __attribute__((export_name(#name)))
#define IMPORT(name) __attribute__((import_module("env"), import_name(#name)))
#define ALIGNED __attribute__((aligned(16)))

namespace mp3 {

constexpr int SAMPLES_PER_FRAME = 1152;
constexpr int GRANULE_SIZE = 576;
constexpr int SUBBANDS = 32;
constexpr int SAMPLES_PER_SUBBAND = 18;
constexpr int SHORT_WINDOW_LINES = 192;
constexpr int MAX_CHANNELS = 2;

constexpr int BLOCK_NORMAL = 0;
constexpr int BLOCK_START = 1;
constexpr int BLOCK_SHORT = 2;
constexpr int BLOCK_STOP = 3;

constexpr int MAX_QUANTIZED_VALUE = 8206;
constexpr int MAX_GRANULE_CHANNEL_BITS = 4095;
constexpr int MIN_STEP = -210;
constexpr int MAX_STEP = 45;
constexpr int MAX_MAIN_DATA_BEGIN = 511;
constexpr int DECODER_BUFFER_BYTES = 960;

/** Huecos de umbral / factores de escala por gránulo y canal: 22 largas o 13 × 3 cortas. */
constexpr int SLOTS = 39;

constexpr int CHANNEL_MODE_STEREO = 0;
constexpr int CHANNEL_MODE_JOINT = 1;
constexpr int CHANNEL_MODE_MONO = 3;

/** Valor que marca un costo imposible (un valor cuantizado no codificable). */
constexpr int INFEASIBLE_BITS = 0x7fffffff;

template <typename T>
static inline T min_of(T a, T b) {
  return a < b ? a : b;
}

template <typename T>
static inline T max_of(T a, T b) {
  return a > b ? a : b;
}

static inline float abs_of(float x) {
  return __builtin_fabsf(x);
}

static inline double abs_of(double x) {
  return __builtin_fabs(x);
}

static inline float sqrt_of(float x) {
  return __builtin_sqrtf(x);
}

static inline double sqrt_of(double x) {
  return __builtin_sqrt(x);
}

/** Rellena `count` elementos con `value` (memory.fill cuando es posible). */
template <typename T>
static inline void fill(T* target, int count, T value) {
  for (int i = 0; i < count; i++) {
    target[i] = value;
  }
}

/** Copia `count` elementos (memory.copy). */
template <typename T>
static inline void copy(T* target, const T* source, int count) {
  __builtin_memcpy(target, source, sizeof(T) * (size_t)count);
}

/** Pone a cero `count` elementos (memory.fill). */
template <typename T>
static inline void zero(T* target, int count) {
  __builtin_memset(target, 0, sizeof(T) * (size_t)count);
}

}  // namespace mp3
