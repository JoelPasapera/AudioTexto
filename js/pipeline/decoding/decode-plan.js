// @ts-check
/**
 * Cuántos decodificadores usar a la vez y cuánto calentamiento necesita cada tramo.
 *
 * La decodificación en paralelo corta el flujo en tramos de unos segundos y decodifica
 * cada uno con su propio AudioDecoder (Chromium reparte las instancias entre hilos, también
 * dentro de un mismo worker). Cada tramo arranca unos paquetes antes de su inicio y descarta
 * esas salidas: con ellas el estado del decodificador converge al que tendría decodificando
 * de corrido. Solo se usa con códecs en los que eso está medido:
 *  - AAC-LC: cada trama solapa solo con la anterior (MDCT), así que con 2 paquetes previos
 *    la salida coincide muestra a muestra; solo difiere el ruido sintético de PNS, que es
 *    aleatorio también entre dos decodificaciones de corrido.
 *  - Opus: el estado converge de forma geométrica; con 320 ms previos la diferencia queda
 *    por debajo de 2·10⁻⁵ (−94 dB) en el primer paquete y desaparece después.
 * El resto de códecs (HE-AAC, MP3, Vorbis, FLAC…) se decodifica de corrido.
 *
 * @typedef {object} PrerollPolicy
 * @property {number} packets  Mínimo de paquetes previos.
 * @property {number} micros  Mínimo de duración previa, en microsegundos.
 *
 * @typedef {object} DecodePlan
 * @property {number} decoders  Decodificadores simultáneos (1 = de corrido).
 * @property {PrerollPolicy} preroll
 * @property {number} spanMicros  Duración de cada tramo.
 */

/** Duración de un tramo: cuanto más largo, menos calentamiento repetido; cuanto más corto, menos memoria. */
const SPAN_MICROS = 15_000_000;
/** Más de 4 apenas aporta: con 4 la lectura del archivo ya suele ser el límite. */
const MAX_DECODERS = 4;

/**
 * @typedef {object} CodecPolicy
 * @property {PrerollPolicy} preroll
 * @property {number} coresPerDecoder  Un decodificador más por cada tantos núcleos. Con el
 *   codificador en WebAssembly y el PCM entrando en los segmentos según se decodifica, un
 *   decodificador por cada dos núcleos basta para que decodificar no frene: en 2 núcleos,
 *   un segundo decodificador ya no acelera (medido con AAC y con Opus) y gasta un 6-10 %
 *   más de CPU en calentamientos, copias y fundidos; con más núcleos, uno solo sí frenaría
 *   (no pasa de unas 300× con AAC ni de unas 170× con Opus).
 */

/** @type {ReadonlyMap<string, CodecPolicy>} */
const POLICIES = new Map([
  ['mp4a.40.2', { preroll: { packets: 2, micros: 0 }, coresPerDecoder: 2 }],
  ['opus', { preroll: { packets: 4, micros: 320_000 }, coresPerDecoder: 2 }],
]);

const SEQUENTIAL = Object.freeze({ packets: 0, micros: 0 });

/**
 * @param {string} codec  Cadena de códec de WebCodecs.
 * @param {number} cores  Núcleos lógicos del equipo.
 * @returns {DecodePlan}
 */
export function planDecoding(codec, cores) {
  const policy = POLICIES.get(codec);
  if (policy === undefined) {
    return { decoders: 1, preroll: SEQUENTIAL, spanMicros: SPAN_MICROS };
  }
  const decoders = Math.max(1, Math.min(MAX_DECODERS, Math.ceil(cores / policy.coresPerDecoder)));
  return { decoders, preroll: policy.preroll, spanMicros: SPAN_MICROS };
}
