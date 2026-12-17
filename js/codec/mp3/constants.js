// @ts-check
/**
 * Constantes de MPEG-1 Audio Layer III (ISO/IEC 11172-3) usadas por el codificador.
 * Módulo de datos puro: sin estado y sin dependencias.
 */

export const SAMPLES_PER_FRAME = 1152;
export const GRANULE_SIZE = 576;
export const GRANULES_PER_FRAME = 2;
export const SUBBANDS = 32;
export const SAMPLES_PER_SUBBAND = 18;

/** Líneas de frecuencia por ventana en un bloque corto (3 ventanas por gránulo). */
export const SHORT_WINDOW_LINES = 192;

/** Tipos de bloque (block_type). */
export const BLOCK_TYPE = Object.freeze({ NORMAL: 0, START: 1, SHORT: 2, STOP: 3 });

/** Mayor valor cuantizado codificable: 15 + (2^13 - 1) con 13 linbits. */
export const MAX_QUANTIZED_VALUE = 8206;

/** Máximo de part2_3_length por gránulo y canal (campo de 12 bits). */
export const MAX_GRANULE_CHANNEL_BITS = 4095;

/** Rango del exponente de cuantización q = global_gain - 210 (global_gain es de 8 bits). */
export const MIN_STEP = -210;
export const MAX_STEP = 45;

/** Máximo de main_data_begin en MPEG-1 (9 bits, en bytes). */
export const MAX_MAIN_DATA_BEGIN = 511;

/** Tamaño del búfer de entrada del decodificador que fija el límite del depósito de bits. */
export const DECODER_BUFFER_BYTES = 960;

/**
 * Energía MDCT de un seno a 0 dBFS, por gránulo largo y por ventana corta (medida: ≈ 1).
 * Ancla la escala absoluta del umbral de audición del modelo psicoacústico.
 */
export const FULL_SCALE_ENERGY = 1;

/** Bitrates en kbps indexados por bitrate_index (MPEG-1, Layer III). */
export const BITRATES_KBPS = Object.freeze([0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]);

/** Frecuencias de muestreo de MPEG-1 y su código de 2 bits en la cabecera. */
export const SAMPLE_RATE_CODES = Object.freeze(
  /** @type {ReadonlyMap<number, number>} */ (new Map([[44100, 0], [48000, 1], [32000, 2]])),
);

export const SUPPORTED_SAMPLE_RATES = Object.freeze([32000, 44100, 48000]);

/**
 * Límites de las bandas de factor de escala para bloques largos (tabla B.8).
 * 23 entradas: la banda i ocupa las líneas [b[i], b[i+1]). La banda 21 no lleva factor.
 */
export const SCALEFACTOR_BANDS_LONG = Object.freeze(
  /** @type {ReadonlyMap<number, Uint16Array>} */ (new Map([
    [44100, Uint16Array.of(0, 4, 8, 12, 16, 20, 24, 30, 36, 44, 52, 62, 74, 90, 110, 134, 162, 196, 238, 288, 342, 418, 576)],
    [48000, Uint16Array.of(0, 4, 8, 12, 16, 20, 24, 30, 36, 42, 50, 60, 72, 88, 106, 128, 156, 190, 230, 276, 330, 384, 576)],
    [32000, Uint16Array.of(0, 4, 8, 12, 16, 20, 24, 30, 36, 44, 54, 66, 82, 102, 126, 156, 194, 240, 296, 364, 448, 550, 576)],
  ])),
);

/**
 * Límites de las bandas de factor de escala para bloques cortos, por ventana (tabla B.8).
 * 14 entradas sobre 192 líneas. La banda 12 no lleva factor.
 */
export const SCALEFACTOR_BANDS_SHORT = Object.freeze(
  /** @type {ReadonlyMap<number, Uint16Array>} */ (new Map([
    [44100, Uint16Array.of(0, 4, 8, 12, 16, 22, 30, 40, 52, 66, 84, 106, 136, 192)],
    [48000, Uint16Array.of(0, 4, 8, 12, 16, 22, 28, 38, 50, 64, 80, 100, 126, 192)],
    [32000, Uint16Array.of(0, 4, 8, 12, 16, 22, 30, 42, 58, 78, 104, 138, 180, 192)],
  ])),
);

/** Bits por factor de escala según scalefac_compress (MPEG-1): slen1 y slen2. */
export const SLEN1 = Uint8Array.of(0, 0, 0, 0, 3, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4);
export const SLEN2 = Uint8Array.of(0, 1, 2, 3, 0, 1, 2, 3, 1, 2, 3, 1, 2, 3, 2, 3);

/**
 * Reparto recomendado de la zona big_values en tres regiones según cuántas bandas
 * cubre (anexo informativo del estándar). Pares [region0_count, region1_count].
 */
export const REGION_SUBDIVISION = Object.freeze([
  [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 1], [1, 1], [1, 1], [1, 2], [2, 2], [2, 3], [2, 3],
  [3, 4], [3, 4], [3, 4], [4, 5], [4, 5], [4, 6], [5, 6], [5, 6], [5, 7], [6, 7], [6, 7],
]);

/** Modos de canal de la cabecera. */
export const CHANNEL_MODE = Object.freeze({ STEREO: 0, JOINT_STEREO: 1, DUAL_CHANNEL: 2, MONO: 3 });
