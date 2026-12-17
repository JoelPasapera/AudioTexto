// Genera wasm/src/tables.generated.h: las tablas del codificador MP3 para la versión en
// WebAssembly, tomadas de los mismos módulos JavaScript que usa la versión JS. Así las dos
// versiones parten de valores idénticos (en la compilación de validación, en doble
// precisión, la salida coincide byte a byte con la de JavaScript).
// Uso: node tools/generate-wasm-tables.mjs
import { writeFileSync } from 'node:fs';
import {
  BITRATES_KBPS,
  MAX_STEP,
  MIN_STEP,
  REGION_SUBDIVISION,
  SCALEFACTOR_BANDS_LONG,
  SCALEFACTOR_BANDS_SHORT,
  SHORT_WINDOW_LINES,
  SLEN1,
  SLEN2,
  GRANULE_SIZE,
} from '../js/codec/mp3/constants.js';
import { PAIR_TABLES, QUAD_TABLES } from '../js/codec/mp3/huffman-tables.js';
import { CUTOFF_BY_BITRATE } from '../js/codec/mp3/lowpass.js';
import { MDCT_TABLES } from '../js/codec/mp3/mdct.js';
import { ANALYSIS_WINDOW } from '../js/codec/mp3/polyphase-filterbank.js';
import {
  BandSet,
  FULL_SCALE_SPL,
  NOISE_OFFSET_DB,
  PRE_ECHO_GROWTH,
  SHORT_OFFSET_DB,
  TONAL_PEAK_RATIO,
} from '../js/codec/mp3/psychoacoustic-model.js';
import { POW43, ROUNDING, SCALEFACTOR_DEQUANT, SCALEFACTOR_GAIN34, stepDequant, stepScale } from '../js/codec/mp3/quantizer.js';

/** Literal que recupera exactamente el mismo double. */
const real = (x) => {
  if (!Number.isFinite(x)) throw new Error(`Valor no finito en una tabla: ${x}`);
  const text = String(x);
  return `R(${text.includes('.') || text.includes('e') ? text : `${text}.0`})`;
};

/** @param {string} type @param {string} name @param {ArrayLike<number>} values @param {(v: number) => string} format */
function array(type, name, values, format) {
  const items = Array.from(values, format);
  const rows = [];
  for (let i = 0; i < items.length; i += 8) rows.push(`  ${items.slice(i, i + 8).join(', ')},`);
  return `static const ${type} ${name}[${items.length}] = {\n${rows.join('\n')}\n};\n`;
}
const realArray = (name, values) => array('real', name, values, real);
const intArray = (type, name, values) => array(type, name, values, (v) => String(v));

const parts = [];
parts.push(`// Generado por tools/generate-wasm-tables.mjs a partir de los módulos de js/codec/mp3: no editar a mano.
#pragma once
#include "common.h"
`);

parts.push('// Banco polifásico: ventana de análisis C[0..511].');
parts.push(realArray('ANALYSIS_WINDOW', ANALYSIS_WINDOW));

parts.push('// MDCT: ventanas largas por block_type, ventana corta y constantes de la DCT-IV por FFT de 9.');
parts.push(realArray('MDCT_LONG_WINDOWS', MDCT_TABLES.LONG_WINDOWS.flatMap((w) => Array.from(w))));
parts.push(realArray('MDCT_SHORT_WINDOW', MDCT_TABLES.SHORT_WINDOW));
for (const name of ['PRE_COS', 'PRE_SIN', 'POST_COS', 'POST_SIN', 'W9_COS', 'W9_SIN', 'SHORT_COS', 'CS', 'CA']) {
  parts.push(realArray(`MDCT_${name}`, MDCT_TABLES[name]));
}
parts.push(`static const real MDCT_SQRT3_HALF = ${real(MDCT_TABLES.SQRT3_HALF)};\n`);

parts.push('// Cuantización.');
parts.push(`static const real QUANT_ROUNDING = ${real(ROUNDING)};\n`);
const steps = Array.from({ length: MAX_STEP - MIN_STEP + 1 }, (_, i) => i + MIN_STEP);
parts.push(realArray('STEP_SCALE', steps.map(stepScale)));
parts.push(realArray('STEP_DEQUANT', steps.map(stepDequant)));
parts.push(realArray('POW43', POW43));
parts.push(realArray('SCALEFACTOR_GAIN34', SCALEFACTOR_GAIN34));
parts.push(realArray('SCALEFACTOR_DEQUANT', SCALEFACTOR_DEQUANT));

parts.push('// Huffman: tablas de pares (0..31) y de cuádruplas (A y B).');
const codes = [];
const lengths = [];
const offsets = [];
for (const table of PAIR_TABLES) {
  offsets.push(codes.length);
  codes.push(...Array.from(table.codes ?? []));
  lengths.push(...Array.from(table.lengths ?? []));
}
parts.push(intArray('uint16_t', 'PAIR_CODES', codes));
parts.push(intArray('uint8_t', 'PAIR_LENGTHS', lengths));
parts.push(intArray('uint16_t', 'PAIR_OFFSET', offsets));
parts.push(intArray('uint8_t', 'PAIR_XLEN', PAIR_TABLES.map((t) => t.xlen)));
parts.push(intArray('uint8_t', 'PAIR_LINBITS', PAIR_TABLES.map((t) => t.linbits)));
parts.push(intArray('uint8_t', 'QUAD_CODES', QUAD_TABLES.flatMap((t) => Array.from(t.codes))));
parts.push(intArray('uint8_t', 'QUAD_LENGTHS', QUAD_TABLES.flatMap((t) => Array.from(t.lengths))));
parts.push(intArray('uint8_t', 'REGION_SUBDIVISION', REGION_SUBDIVISION.flat()));
parts.push(intArray('uint8_t', 'SLEN1', SLEN1));
parts.push(intArray('uint8_t', 'SLEN2', SLEN2));
parts.push(intArray('uint16_t', 'BITRATES_KBPS', BITRATES_KBPS));

parts.push('// Paso bajo: frecuencia de corte por bitrate total (pares kbps, Hz).');
parts.push(intArray('uint16_t', 'CUTOFF_BY_BITRATE', CUTOFF_BY_BITRATE.flat()));

parts.push('// Bandas de factor de escala por frecuencia: 32, 44.1 y 48 kHz (en este orden).');
const RATES = [32000, 44100, 48000];
parts.push(intArray('uint16_t', 'BANDS_LONG', RATES.flatMap((r) => Array.from(/** @type {Uint16Array} */ (SCALEFACTOR_BANDS_LONG.get(r))))));
parts.push(intArray('uint16_t', 'BANDS_SHORT', RATES.flatMap((r) => Array.from(/** @type {Uint16Array} */ (SCALEFACTOR_BANDS_SHORT.get(r))))));

parts.push(`// Modelo psicoacústico: constantes y juegos de bandas por frecuencia (largas y cortas).
static const real PSY_NOISE_OFFSET_DB = ${real(NOISE_OFFSET_DB)};
static const real PSY_SHORT_OFFSET_DB = ${real(SHORT_OFFSET_DB)};
static const real PSY_PRE_ECHO_GROWTH = ${real(PRE_ECHO_GROWTH)};
static const real PSY_TONAL_PEAK_RATIO = ${real(TONAL_PEAK_RATIO)};
static const real PSY_FULL_SCALE_SPL = ${real(FULL_SCALE_SPL)};
`);
for (const rate of RATES) {
  for (const [kind, edges, lines] of /** @type {const} */ ([
    ['LONG', SCALEFACTOR_BANDS_LONG.get(rate), GRANULE_SIZE],
    ['SHORT', SCALEFACTOR_BANDS_SHORT.get(rate), SHORT_WINDOW_LINES],
  ])) {
    const set = new BandSet(/** @type {Uint16Array} */ (edges), lines, rate / 2);
    const tag = `PSY_${kind}_${rate}`;
    parts.push(intArray('int32_t', `${tag}_WIDTH`, set.width));
    parts.push(realArray(`${tag}_BARK_WIDTH`, set.barkWidth));
    parts.push(realArray(`${tag}_TONE_OFFSET_DB`, set.toneOffsetDb));
    parts.push(realArray(`${tag}_ATH`, set.ath));
    parts.push(realArray(`${tag}_SPREAD`, set.spread));
    parts.push(intArray('int32_t', `${tag}_SPREAD_FROM`, set.spreadFrom));
    parts.push(intArray('int32_t', `${tag}_SPREAD_TO`, set.spreadTo));
  }
}

const target = new URL('../wasm/src/tables.generated.h', import.meta.url);
writeFileSync(target, parts.join('\n'));
console.log(`tables.generated.h: ${parts.join('\n').length} bytes`);
