// @ts-check
/**
 * Tablas de los ADPCM que se decodifican aquí: IMA (en sus variantes de WAV y de QuickTime)
 * y el de Microsoft. Son las de las especificaciones originales (IMA Digital Audio Focus
 * and Technical Working Groups, 1992; Microsoft Multimedia Standards Update, 1994), las
 * mismas que usan FFmpeg, libsndfile y SoX.
 */

/** Paso de cuantización de IMA para cada uno de los 89 índices. */
export const IMA_STEP_TABLE = Int32Array.of(
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
);

/** Mayor índice de paso de IMA. */
export const IMA_MAX_STEP_INDEX = 88;

/**
 * Cuánto se mueve el índice de paso tras cada código de IMA, según los bits del código.
 * Con 4 bits es la tabla del estándar; las de 2, 3 y 5 bits son las de las variantes de
 * WAV con otros tamaños de código (las mismas que FFmpeg).
 * @type {Readonly<Record<number, Int8Array>>}
 */
export const IMA_INDEX_TABLES = Object.freeze({
  2: Int8Array.of(-1, 2, -1, 2),
  3: Int8Array.of(-1, -1, 1, 2, -1, -1, 1, 2),
  4: Int8Array.of(-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8),
  5: Int8Array.of(
    -1, -1, -1, -1, -1, -1, -1, -1, 1, 2, 4, 6, 8, 10, 13, 16,
    -1, -1, -1, -1, -1, -1, -1, -1, 1, 2, 4, 6, 8, 10, 13, 16,
  ),
});

/** Factor de adaptación del paso del ADPCM de Microsoft (en 1/256) para cada código. */
export const MS_ADAPTATION_TABLE = Int32Array.of(230, 230, 230, 230, 307, 409, 512, 614, 768, 614, 512, 409, 307, 230, 230, 230);

/**
 * Los siete pares de coeficientes de predicción estándar del ADPCM de Microsoft (en 1/256),
 * como pares seguidos [c1, c2, c1, c2…]. El archivo puede traer los suyos en la cabecera.
 */
export const MS_STANDARD_COEFFICIENTS = Int16Array.of(256, 0, 512, -256, 0, 0, 192, 64, 240, 0, 460, -208, 392, -232);

/**
 * Mayor coeficiente (en valor absoluto) que se acepta de una cabecera: con él, la suma
 * ponderada de dos muestras de 16 bits cabe en un entero de 32 bits con signo.
 */
export const MS_MAX_COEFFICIENT = 32767;

/** Paso mínimo del ADPCM de Microsoft. */
export const MS_MIN_DELTA = 16;
/**
 * Paso máximo: el de FFmpeg (INT_MAX / 768), que evita desbordar el producto por el factor
 * de adaptación. Solo se alcanza con datos dañados, pero así la salida coincide con la suya.
 */
export const MS_MAX_DELTA = 2796202;
