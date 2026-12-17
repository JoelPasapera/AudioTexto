// Genera js/codec/mp3/dct32.generated.js: la DCT-III de 32 puntos (algoritmo de Lee) como
// código en línea recta, sin bucles ni recursión. Ejecuta simbólicamente la misma recursión
// que FastDct3 y emite cada operación en el mismo orden, así que el resultado es idéntico
// bit a bit. Escribe también wasm/src/dct32.generated.h, el mismo grafo de operaciones en
// C++ para la versión WebAssembly. Uso: node tools/generate-dct32.mjs
import { writeFileSync } from 'node:fs';

const lines = [];
const cLines = [];
let counter = 0;
/** @param {string} expr */
const emit = (expr) => {
  const name = `t${counter++}`;
  lines.push(`  const ${name} = ${expr};`);
  // En C++ las constantes van como R(...): del tipo de la muestra (float o double).
  cLines.push(`  const real ${name} = ${expr.replace(/(\d+\.\d+(?:e[-+]?\d+)?)/g, 'R($1)')};`);
  return name;
};
/** Representación exacta (la más corta que recupera el mismo double). */
const literal = (x) => String(x);

/**
 * @param {number} level
 * @param {string[]} src
 * @returns {string[]}
 */
function run(level, src) {
  if (level === 1) {
    const b = emit(`${src[1]} * ${literal(Math.SQRT1_2)}`);
    return [emit(`${src[0]} + ${b}`), emit(`${src[0]} - ${b}`)];
  }
  const n = 1 << level;
  const half = n >> 1;
  const even = [src[0]];
  const odd = [src[1]];
  for (let k = 1; k < half; k++) {
    even.push(src[2 * k]);
    odd.push(emit(`${src[2 * k + 1]} + ${src[2 * k - 1]}`));
  }
  const g = run(level - 1, even);
  const h = run(level - 1, odd);
  const out = new Array(n);
  for (let k = 0; k < half; k++) {
    const factor = 0.5 / Math.cos((Math.PI * (2 * k + 1)) / (2 * n));
    const scaled = emit(`${h[k]} * ${literal(factor)}`);
    out[k] = emit(`${g[k]} + ${scaled}`);
    out[n - 1 - k] = emit(`${g[k]} - ${scaled}`);
  }
  return out;
}

const inputs = Array.from({ length: 32 }, (_, i) => `x${i}`);
const outputs = run(5, inputs);
const multiplications = lines.filter((l) => l.includes(' * ')).length;
const additions = lines.length - multiplications;
const source = `// @ts-check
// Generado por tools/generate-dct32.mjs: no editar a mano.
/**
 * DCT-III de 32 puntos en línea recta (algoritmo de Lee): y[n] = Σ x[k]·cos(π(2n+1)k/64).
 * ${multiplications} multiplicaciones y ${additions} sumas, sin bucles ni memoria auxiliar. Produce
 * exactamente los mismos valores que FastDct3(32).
 * @param {Float64Array} x  Entrada, x[0..31].
 * @param {Float64Array} y  Salida, y[0..31].
 */
export function dct32(x, y) {
${inputs.map((name, i) => `  const ${name} = x[${i}];`).join('\n')}
${lines.join('\n')}
${outputs.map((name, i) => `  y[${i}] = ${name};`).join('\n')}
}
`;
writeFileSync(new URL('../js/codec/mp3/dct32.generated.js', import.meta.url), source);

const cSource = `// Generado por tools/generate-dct32.mjs: no editar a mano.
#pragma once
#include "common.h"

/**
 * DCT-III de 32 puntos en línea recta (algoritmo de Lee): y[n] = Σ x[k]·cos(π(2n+1)k/64).
 * El mismo grafo de operaciones, en el mismo orden, que dct32.generated.js.
 */
static inline void dct32(const real* __restrict x, real* __restrict y) {
${inputs.map((name, i) => `  const real ${name} = x[${i}];`).join('\n')}
${cLines.join('\n')}
${outputs.map((name, i) => `  y[${i}] = ${name};`).join('\n')}
}
`;
writeFileSync(new URL('../wasm/src/dct32.generated.h', import.meta.url), cSource);
console.log(`dct32.generated.js y .h: ${multiplications} multiplicaciones, ${additions} sumas`);
