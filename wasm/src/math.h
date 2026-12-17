// Funciones trascendentes del codificador.
//
// WebAssembly solo trae raíz cuadrada, valor absoluto y redondeos; el resto se calcula aquí.
// En la compilación de validación se importan las de JavaScript (Math), para que los
// resultados coincidan bit a bit con la versión JS. En producción se usan polinomios en
// doble precisión con error relativo por debajo de 1e-11: los umbrales y los bits se usan en
// float (precisión 6e-8), así que de sobra, y sin divisiones salvo una en el logaritmo.
#pragma once

#include "common.h"

namespace mp3 {

#if defined(ALAMBIQUE_F64)

IMPORT(pow) double js_pow(double base, double exponent);
IMPORT(log2) double js_log2(double x);
IMPORT(log10) double js_log10(double x);
IMPORT(cos) double js_cos(double x);

static inline double math_pow10(double exponent) {
  return js_pow(10.0, exponent);
}
static inline double math_log2(double x) {
  return js_log2(x);
}
static inline double math_log10(double x) {
  return js_log10(x);
}
static inline double math_cos(double x) {
  return js_cos(x);
}

#else

constexpr double LN2 = 0.6931471805599453;
constexpr double LOG2_10 = 3.321928094887362;
constexpr double LOG10_2 = 0.30102999566398120;
constexpr double PI = 3.141592653589793;
constexpr double TWO_PI = 6.283185307179586;
constexpr double SQRT2 = 1.4142135623730951;

/**
 * 2^x: x = n + f con |f| ≤ 0.5; 2^f = e^(f·ln 2) por su serie de Taylor hasta el grado 9,
 * evaluada por Horner con los coeficientes (ln 2)^k / k! (error relativo < 1e-11, sin
 * divisiones), y 2^n escribiendo el exponente.
 */
static inline double math_exp2(double x) {
  if (x < -1020.0) return 0.0;
  if (x > 1020.0) x = 1020.0;
  const double n = __builtin_floor(x + 0.5);
  const double f = x - n;
  double p = 1.0178086009239696e-07;  // (ln 2)^9 / 9!
  p = p * f + 1.3215486790144305e-06;  // (ln 2)^8 / 8!
  p = p * f + 1.5252733804059838e-05;  // (ln 2)^7 / 7!
  p = p * f + 1.5403530393381606e-04;  // (ln 2)^6 / 6!
  p = p * f + 1.3333558146428441e-03;  // (ln 2)^5 / 5!
  p = p * f + 9.6181291076284770e-03;  // (ln 2)^4 / 4!
  p = p * f + 5.5504108664821576e-02;  // (ln 2)^3 / 3!
  p = p * f + 2.4022650695910070e-01;  // (ln 2)^2 / 2!
  p = p * f + 6.9314718055994531e-01;  // ln 2
  p = p * f + 1.0;
  const uint64_t bits = (uint64_t)((int64_t)n + 1023) << 52;
  return p * __builtin_bit_cast(double, bits);
}

/**
 * log2(x) para x > 0: x = m·2^e con m en [√½, √2); ln m = 2·atanh(t) con t = (m−1)/(m+1),
 * |t| ≤ 0.172, por su serie impar hasta t^13 evaluada por Horner en t² (error < 1e-11).
 */
static inline double math_log2(double x) {
  if (!(x > 0.0)) return -1.0e300;
  uint64_t bits = __builtin_bit_cast(uint64_t, x);
  int exponent = (int)((bits >> 52) & 0x7ff) - 1023;
  bits = (bits & 0x000fffffffffffffull) | 0x3ff0000000000000ull;
  double m = __builtin_bit_cast(double, bits);
  if (m > SQRT2) {
    m *= 0.5;
    exponent++;
  }
  const double t = (m - 1.0) / (m + 1.0);
  const double t2 = t * t;
  double p = 1.0 / 13.0;
  p = p * t2 + 1.0 / 11.0;
  p = p * t2 + 1.0 / 9.0;
  p = p * t2 + 1.0 / 7.0;
  p = p * t2 + 1.0 / 5.0;
  p = p * t2 + 1.0 / 3.0;
  p = p * t2 + 1.0;
  return (double)exponent + (2.0 / LN2) * (t * p);
}

static inline double math_pow10(double exponent) {
  return math_exp2(exponent * LOG2_10);
}

static inline double math_log10(double x) {
  return math_log2(x) * LOG10_2;
}

/** cos(x): reducción a [−π, π] y serie de Taylor (solo se usa al configurar). */
static inline double math_cos(double x) {
  x -= TWO_PI * __builtin_floor(x / TWO_PI + 0.5);
  const double x2 = x * x;
  double term = 1.0;
  double sum = 1.0;
  for (int k = 1; k <= 16; k++) {
    term *= -x2 / (double)((2 * k - 1) * (2 * k));
    sum += term;
  }
  return sum;
}

#endif

}  // namespace mp3
