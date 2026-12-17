// @ts-check
/**
 * A qué altavoz va cada canal, según lo declare el contenedor. Se expresa con los bits
 * SPEAKER_* de WAVE (dwChannelMask), que comparten WAVE_FORMAT_EXTENSIBLE y el mapa de bits
 * de Core Audio; 0 si el canal no tiene altavoz conocido.
 *
 * Fuentes:
 * - WAV (WAVE_FORMAT_EXTENSIBLE): la máscara de canales; los canales van en el orden de sus
 *   bits, de menor a mayor.
 * - AIFF (fragmento `CHAN`) y QuickTime/MP4 (caja `chan`): la AudioChannelLayout de Core
 *   Audio, que da el orden con una etiqueta de disposición predefinida, con un mapa de bits
 *   o con una etiqueta por canal. Las predefinidas siguen las listas de Apple (las mismas
 *   que usa FFmpeg desde la versión 7).
 *
 * Con estas posiciones la mezcla a estéreo pesa cada canal por lo que es (ver downmix.js),
 * aunque el archivo los guarde en un orden que no es el de WAVE (p. ej. C L R Ls Rs LFE).
 */

/** Bits de altavoz de WAVE / Core Audio. */
export const SPEAKER = Object.freeze({
  FRONT_LEFT: 0x1,
  FRONT_RIGHT: 0x2,
  FRONT_CENTER: 0x4,
  LOW_FREQUENCY: 0x8,
  BACK_LEFT: 0x10,
  BACK_RIGHT: 0x20,
  FRONT_LEFT_OF_CENTER: 0x40,
  FRONT_RIGHT_OF_CENTER: 0x80,
  BACK_CENTER: 0x100,
  SIDE_LEFT: 0x200,
  SIDE_RIGHT: 0x400,
  TOP_CENTER: 0x800,
  TOP_FRONT_LEFT: 0x1000,
  TOP_FRONT_CENTER: 0x2000,
  TOP_FRONT_RIGHT: 0x4000,
  TOP_BACK_LEFT: 0x8000,
  TOP_BACK_CENTER: 0x10000,
  TOP_BACK_RIGHT: 0x20000,
});

/** Mayor bit de altavoz definido (los demás de la máscara se ignoran). */
const LAST_SPEAKER_BIT = 17;

/**
 * Siglas de Apple para los canales de las disposiciones predefinidas, y su altavoz. Las de
 * matriz (Lt/Rt) y las anchas (Lw/Rw) no tienen bit propio: cuentan como las delanteras.
 * @type {Readonly<Record<string, number>>}
 */
const ROLE = Object.freeze({
  L: SPEAKER.FRONT_LEFT,
  R: SPEAKER.FRONT_RIGHT,
  C: SPEAKER.FRONT_CENTER,
  LFE: SPEAKER.LOW_FREQUENCY,
  Ls: SPEAKER.SIDE_LEFT,
  Rs: SPEAKER.SIDE_RIGHT,
  Rls: SPEAKER.BACK_LEFT,
  Rrs: SPEAKER.BACK_RIGHT,
  Lc: SPEAKER.FRONT_LEFT_OF_CENTER,
  Rc: SPEAKER.FRONT_RIGHT_OF_CENTER,
  Cs: SPEAKER.BACK_CENTER,
  Ts: SPEAKER.TOP_CENTER,
  Vhl: SPEAKER.TOP_FRONT_LEFT,
  Vhc: SPEAKER.TOP_FRONT_CENTER,
  Vhr: SPEAKER.TOP_FRONT_RIGHT,
  Rlt: SPEAKER.TOP_BACK_LEFT,
  Rrt: SPEAKER.TOP_BACK_RIGHT,
  Lt: SPEAKER.FRONT_LEFT,
  Rt: SPEAKER.FRONT_RIGHT,
  Lw: SPEAKER.FRONT_LEFT,
  Rw: SPEAKER.FRONT_RIGHT,
  Lsd: SPEAKER.SIDE_LEFT,
  Rsd: SPEAKER.SIDE_RIGHT,
  LFE2: SPEAKER.LOW_FREQUENCY,
});

/**
 * Disposiciones predefinidas de Core Audio (kAudioChannelLayoutTag_*), por el número de los
 * 16 bits altos de la etiqueta (los bajos son el número de canales), con el orden de sus
 * canales. Las de más de nueve canales y las ambisónicas no se usan para mezclar.
 * @type {ReadonlyMap<number, string>}
 */
const LAYOUTS = new Map([
  [100, 'C'], [101, 'L R'], [102, 'L R'], [103, 'Lt Rt'], [105, 'L R'], [106, 'L R'], [149, 'C LFE'],
  [113, 'L R C'], [114, 'C L R'], [150, 'L C R'], [131, 'L R Cs'], [133, 'L R LFE'],
  [108, 'L R Rls Rrs'], [115, 'L R C Cs'], [116, 'C L R Cs'], [151, 'L C R Cs'], [132, 'L R Ls Rs'],
  [134, 'L R LFE Cs'], [153, 'L R Cs LFE'], [136, 'L R C LFE'], [152, 'L C R LFE'], [168, 'C L R LFE'],
  [109, 'L R Rls Rrs C'], [117, 'L R C Ls Rs'], [118, 'L R Ls Rs C'], [119, 'L C R Ls Rs'],
  [120, 'C L R Ls Rs'], [135, 'L R LFE Ls Rs'], [138, 'L R Ls Rs LFE'], [137, 'L R C LFE Cs'],
  [154, 'L C R Cs LFE'], [169, 'C L R Cs LFE'],
  [110, 'L R Rls Rrs C Cs'], [172, 'C Cs L R Rls Rrs'], [121, 'L R C LFE Ls Rs'], [122, 'L R Ls Rs C LFE'],
  [123, 'L C R Ls Rs LFE'], [124, 'C L R Ls Rs LFE'], [139, 'L R Ls Rs C Cs'], [141, 'C L R Ls Rs Cs'],
  [155, 'L C R Ls Rs Cs'], [170, 'Lc Rc L R Ls Rs'], [171, 'C L R Rls Rrs Ts'],
  [125, 'L R C LFE Ls Rs Cs'], [142, 'C L R Ls Rs Cs LFE'], [157, 'L C R Ls Rs LFE Cs'], [182, 'C L R Ls Rs LFE Cs'],
  [140, 'L R Ls Rs C Rls Rrs'], [143, 'C L R Ls Rs Rls Rrs'], [156, 'L C R Ls Rs Rls Rrs'], [148, 'L R Ls Rs C Lc Rc'],
  [176, 'Lc C Rc L R Ls Rs'], [158, 'L C R Ls Rs LFE Ts'], [159, 'L C R Ls Rs LFE Vhc'], [173, 'Lc Rc L R Ls Rs LFE'],
  [174, 'C L R Rls Rrs Ts LFE'], [175, 'C Cs L R Rls Rrs LFE'],
  [111, 'L R Rls Rrs C Cs Ls Rs'], [144, 'C L R Ls Rs Rls Rrs Cs'], [112, 'L R Rls Rrs Vhl Vhr Rlt Rrt'],
  [126, 'L R C LFE Ls Rs Lc Rc'], [127, 'C Lc Rc L R Ls Rs LFE'], [129, 'L R Ls Rs C LFE Lc Rc'],
  [161, 'L C R Ls Rs LFE Lc Rc'], [177, 'Lc C Rc L R Ls Rs LFE'], [128, 'L R C LFE Ls Rs Rls Rrs'],
  [160, 'L C R Ls Rs LFE Rls Rrs'], [130, 'L R C LFE Ls Rs Lt Rt'], [162, 'L C R Ls Rs LFE Lsd Rsd'],
  [163, 'L C R Ls Rs LFE Lw Rw'], [164, 'L C R Ls Rs LFE Vhl Vhr'], [165, 'L C R Ls Rs LFE Cs Ts'],
  [166, 'L C R Ls Rs LFE Cs Vhc'], [167, 'L C R Ls Rs LFE Ts Vhc'], [178, 'Lc Rc L R Ls Rs Rls Rrs'],
  [179, 'Lc C Rc L R Ls Cs Rs'], [180, 'Lc Rc L R Ls Rs Rls Rrs LFE'], [181, 'Lc C Rc L R Ls Cs Rs LFE'],
]);

/**
 * Altavoz de cada etiqueta de canal de Core Audio (kAudioChannelLabel_*).
 * @type {ReadonlyMap<number, number>}
 */
const LABELS = new Map([
  [1, SPEAKER.FRONT_LEFT], [2, SPEAKER.FRONT_RIGHT], [3, SPEAKER.FRONT_CENTER], [4, SPEAKER.LOW_FREQUENCY],
  [5, SPEAKER.BACK_LEFT], [6, SPEAKER.BACK_RIGHT], [7, SPEAKER.FRONT_LEFT_OF_CENTER], [8, SPEAKER.FRONT_RIGHT_OF_CENTER],
  [9, SPEAKER.BACK_CENTER], [10, SPEAKER.SIDE_LEFT], [11, SPEAKER.SIDE_RIGHT], [12, SPEAKER.TOP_CENTER],
  [13, SPEAKER.TOP_FRONT_LEFT], [14, SPEAKER.TOP_FRONT_CENTER], [15, SPEAKER.TOP_FRONT_RIGHT],
  [16, SPEAKER.TOP_BACK_LEFT], [17, SPEAKER.TOP_BACK_CENTER], [18, SPEAKER.TOP_BACK_RIGHT],
  // Traseras, anchas, segundo LFE, matriz, mono y trasera central directa.
  [33, SPEAKER.BACK_LEFT], [34, SPEAKER.BACK_RIGHT], [35, SPEAKER.FRONT_LEFT], [36, SPEAKER.FRONT_RIGHT],
  [37, SPEAKER.LOW_FREQUENCY], [38, SPEAKER.FRONT_LEFT], [39, SPEAKER.FRONT_RIGHT], [42, SPEAKER.FRONT_CENTER],
  [44, SPEAKER.BACK_CENTER],
]);

const USE_DESCRIPTIONS = 0;
const USE_BITMAP = 1 << 16;
/** Bytes de la cabecera de AudioChannelLayout y de cada descripción de canal. */
const LAYOUT_HEADER_BYTES = 12;
const DESCRIPTION_BYTES = 20;

/**
 * Posiciones según una máscara de canales (WAVE_FORMAT_EXTENSIBLE o el mapa de bits de Core
 * Audio): los canales van en el orden de sus bits.
 * @param {number} mask
 * @param {number} channels
 * @returns {number[] | undefined}  undefined si la máscara no dice nada.
 */
export function positionsFromMask(mask, channels) {
  if (mask === 0) return undefined;
  /** @type {number[]} */
  const positions = [];
  for (let bit = 0; bit <= LAST_SPEAKER_BIT && positions.length < channels; bit++) {
    if ((mask & (1 << bit)) !== 0) positions.push(1 << bit);
  }
  // Canales de más sin bit en la máscara: sin altavoz conocido.
  while (positions.length < channels) positions.push(0);
  return positions;
}

/**
 * Posiciones según una AudioChannelLayout de Core Audio (big-endian): etiqueta de
 * disposición, mapa de bits, número de descripciones y las descripciones.
 * @param {Uint8Array} bytes  La estructura, desde su primer campo.
 * @param {number} channels
 * @returns {number[] | undefined}  undefined si no se entiende o no cuadra con los canales.
 */
export function positionsFromCoreAudioLayout(bytes, channels) {
  if (bytes.length < LAYOUT_HEADER_BYTES) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = view.getUint32(0, false);
  if (tag === USE_BITMAP) return positionsFromMask(view.getUint32(4, false), channels);
  if (tag === USE_DESCRIPTIONS) {
    const count = view.getUint32(8, false);
    if (count !== channels || bytes.length < LAYOUT_HEADER_BYTES + count * DESCRIPTION_BYTES) return undefined;
    /** @type {number[]} */
    const positions = [];
    for (let i = 0; i < count; i++) positions.push(LABELS.get(view.getUint32(LAYOUT_HEADER_BYTES + i * DESCRIPTION_BYTES, false)) ?? 0);
    return positions.some((position) => position !== 0) ? positions : undefined;
  }
  const roles = LAYOUTS.get(tag >>> 16);
  if (roles === undefined || (tag & 0xffff) !== channels) return undefined;
  return roles.split(' ').map((role) => ROLE[role] ?? 0);
}
