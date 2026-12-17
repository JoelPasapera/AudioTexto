// @ts-check
/**
 * Plan de lecturas para las muestras de una pista MP4.
 *
 * En un MP4 progresivo el audio va intercalado con el video en trozos de pocas muestras;
 * leer cada trozo por separado son miles de llamadas asíncronas. Como la tabla de muestras
 * se conoce de antemano, se planifican lecturas que abarcan varios trozos y saltan el video
 * intermedio: leer un hueco pequeño cuesta menos que otra llamada.
 *
 * La primera lectura es pequeña (`firstSpan`) y cada una puede cuadruplicar a la anterior
 * hasta `maxSpan`: así el decodificador empieza en cuanto llegan los primeros paquetes, y
 * las siguientes, más grandes, se leen mientras decodifica.
 *
 * @typedef {object} ReadLimits
 * @property {number} maxGap  Hueco máximo (bytes de otras pistas) que se lee para unir dos trozos.
 * @property {number} maxSpan  Tamaño máximo de una lectura.
 * @property {number} [firstSpan]  Tamaño máximo de la primera lectura (por omisión, maxSpan).
 */

/** Crecimiento del tamaño máximo de una lectura a la siguiente. */
const SPAN_GROWTH = 4;

/**
 * Agrupa las muestras en lecturas. Una muestra se une a la lectura en curso si está más
 * adelante en el archivo, el hueco hasta ella no supera `maxGap` y la lectura no pasa de
 * su tamaño máximo (que crece de `firstSpan` a `maxSpan`); si no, abre otra lectura.
 * @param {ArrayLike<number>} offsets
 * @param {ArrayLike<number>} sizes
 * @param {number} count
 * @param {ReadLimits} limits
 * @returns {number[]} Índice de la primera muestra de cada lectura, más `count` al final.
 */
export function planReads(offsets, sizes, count, limits) {
  /** @type {number[]} */
  const bounds = [];
  if (count === 0) return [0];
  bounds.push(0);
  let span = Math.min(limits.firstSpan ?? limits.maxSpan, limits.maxSpan);
  let start = offsets[0];
  let end = start + sizes[0];
  for (let j = 1; j < count; j++) {
    const offset = offsets[j];
    const sampleEnd = offset + sizes[j];
    const gap = offset - end;
    if (gap >= 0 && gap <= limits.maxGap && sampleEnd - start <= span) {
      end = sampleEnd;
      continue;
    }
    bounds.push(j);
    span = Math.min(span * SPAN_GROWTH, limits.maxSpan);
    start = offset;
    end = sampleEnd;
  }
  bounds.push(count);
  return bounds;
}
