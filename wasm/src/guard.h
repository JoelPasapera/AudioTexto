// Saneado de la entrada PCM del codificador (traducción de js/codec/mp3/pcm-guard.js).
//
// NaN pasa a 0 y todo lo que se sale de ±SAMPLE_LIMIT (infinitos incluidos) se recorta al
// límite: un NaN contaminaría el estado del banco de filtros y del modelo psicoacústico, y
// las magnitudes de más de +30 dBFS dan un MP3 que los decodificadores reales no reproducen.
// La regla y los valores resultantes son los mismos que en JavaScript, así que la
// compilación de validación sigue coincidiendo byte a byte.
#pragma once

#include "common.h"

namespace mp3 {

/** Mayor magnitud de muestra que se codifica (+6 dBFS). */
constexpr float SAMPLE_LIMIT = 2.0f;

/** Una muestra saneada. Toda comparación con NaN es falsa: NaN cae en la última rama. */
static inline float sanitizeSample(float x) {
  if (x >= -SAMPLE_LIMIT && x <= SAMPLE_LIMIT) return x;
  if (x > 0.0f) return SAMPLE_LIMIT;
  if (x < 0.0f) return -SAMPLE_LIMIT;
  return 0.0f;
}

/** Sanea en su sitio `count` muestras. */
static inline void sanitizeSamples(float* samples, int count) {
  int i = 0;
#if defined(ALAMBIQUE_SIMD)
  // Cuatro muestras por paso: la máscara x == x es falsa solo en NaN, y el AND con ella deja
  // esas posiciones a +0; después, el recorte con pmin/pmax (sin NaN ya, son exactos).
  const v128_t upper = wasm_f32x4_splat(SAMPLE_LIMIT);
  const v128_t lower = wasm_f32x4_splat(-SAMPLE_LIMIT);
  for (; i + 4 <= count; i += 4) {
    v128_t x = wasm_v128_load(samples + i);
    x = wasm_v128_and(x, wasm_f32x4_eq(x, x));
    x = wasm_f32x4_pmin(x, upper);
    x = wasm_f32x4_pmax(x, lower);
    wasm_v128_store(samples + i, x);
  }
#endif
  for (; i < count; i++) samples[i] = sanitizeSample(samples[i]);
}

}  // namespace mp3
