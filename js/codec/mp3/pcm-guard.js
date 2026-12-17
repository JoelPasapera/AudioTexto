// @ts-check
/**
 * Saneado de la entrada PCM del codificador. Módulo puro, sin estado.
 *
 * Un decodificador defectuoso o un PCM en coma flotante corrupto pueden traer NaN, infinitos
 * o magnitudes absurdas. Sin sanear, un solo NaN contamina el estado del banco de filtros y
 * del modelo psicoacústico durante dos frames, y unos pocos dispersos (o un infinito) dejan
 * en silencio casi todo el MP3. Las magnitudes de más de +30 dBFS tampoco sirven: el formato
 * las admite, pero los decodificadores reales no (FFmpeg anula las líneas que no le caben y
 * libmad trabaja en coma fija con un margen de ±8), así que el MP3 sonaría roto.
 *
 * La regla: NaN pasa a 0 y todo lo que se sale de ±SAMPLE_LIMIT (infinitos incluidos) se
 * recorta al límite. +6 dBFS queda por encima de cualquier señal legítima (los picos entre
 * muestras de los decodificadores con pérdida y del remuestreo rara vez pasan de +3 dBFS, y
 * la mezcla descendente está normalizada) y, aun con la sobreoscilación que añade la
 * codificación, la salida cabe en los decodificadores de coma fija. Como cualquier
 * reproductor recorta a ±1 al convertir a enteros, el MP3 de una entrada fuera de rango
 * suena igual que esa entrada reproducida tal cual.
 *
 * La versión WebAssembly (wasm/src/guard.h) aplica la misma regla sobre los mismos valores,
 * así que la compilación de validación sigue coincidiendo byte a byte con esta.
 */

/**
 * Mayor magnitud de muestra que se codifica (+6 dBFS). Es 2 a propósito: así el escaneo
 * rápido de `sanitizeSamples` puede decidir mirando un solo bit de cada muestra.
 */
export const SAMPLE_LIMIT = 2;

/**
 * Bit 30 de un float32, el más alto del exponente: está encendido justo cuando |x| ≥ 2 (el
 * exponente sesgado llega a 128), en los infinitos y en NaN, y nunca por debajo de 2.
 */
const AT_LEAST_LIMIT = 0x40000000;

/**
 * Sanea en su sitio las muestras [start, end) de un plano.
 *
 * Casi nunca hay nada que corregir, así que primero se mira de ocho en ocho, como enteros,
 * si alguna tiene encendido el bit AT_LEAST_LIMIT: el OR de las ocho lo dice sin
 * conversiones ni ramas por muestra (unas tres veces más rápido que comparar cada valor).
 * Solo los bloques marcados, y la cola, pasan por la comparación exacta.
 * @param {Float32Array} samples
 * @param {number} start
 * @param {number} end
 */
export function sanitizeSamples(samples, start, end) {
  const bits = new Int32Array(samples.buffer, samples.byteOffset, samples.length);
  let i = start;
  for (; i + 8 <= end; i += 8) {
    const marked =
      (bits[i] | bits[i + 1] | bits[i + 2] | bits[i + 3] | bits[i + 4] | bits[i + 5] | bits[i + 6] | bits[i + 7]) &
      AT_LEAST_LIMIT;
    if (marked !== 0) sanitizeRange(samples, i, i + 8);
  }
  sanitizeRange(samples, i, end);
}

/**
 * Comparación exacta, muestra a muestra. Toda comparación con NaN es falsa: NaN cae en la
 * rama de corrección junto con lo que se sale del rango, y como no es ni positivo ni
 * negativo termina en 0.
 * @param {Float32Array} samples
 * @param {number} start
 * @param {number} end
 */
function sanitizeRange(samples, start, end) {
  for (let i = start; i < end; i++) {
    const x = samples[i];
    if (x >= -SAMPLE_LIMIT && x <= SAMPLE_LIMIT) continue;
    if (x > 0) {
      samples[i] = SAMPLE_LIMIT;
    } else if (x < 0) {
      samples[i] = -SAMPLE_LIMIT;
    } else {
      samples[i] = 0;
    }
  }
}
