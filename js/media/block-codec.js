// @ts-check
import { createAdpcmCodec } from './adpcm/adpcm-codec.js';
import { createPcmConverter } from './pcm/pcm-converter.js';
/** @import { AudioTrackInfo } from './audio-track.js' */

/**
 * Audio en bloques de tamaño fijo que se decodifica aquí mismo, sin WebCodecs ni Web Audio:
 * PCM (cada bloque es un frame) y ADPCM (cada bloque, cientos de frames). Los lotes de su
 * demultiplexor traen bytes de bloques completos, salvo quizá el último del archivo.
 *
 * @typedef {object} BlockCodec
 * @property {number} blockAlign  Bytes de un bloque.
 * @property {number} framesPerBlock  Frames que da un bloque completo.
 * @property {(bytes: Uint8Array, offset: number, blocks: number, planes: ReadonlyArray<Float32Array>) => void} decodeBlocks
 *   Decodifica `blocks` bloques completos seguidos en `planes` (uno por canal), desde la
 *   posición 0: `blocks × framesPerBlock` frames.
 * @property {(bytes: Uint8Array, offset: number, length: number, planes: ReadonlyArray<Float32Array>) => number} decodeTail
 *   Decodifica un bloque truncado de `length` bytes (el final de un archivo cortado) y
 *   devuelve los frames que da (0 si no sirve).
 */

/**
 * El códec por bloques de la pista, o null si su audio necesita un decodificador de verdad.
 * @param {AudioTrackInfo} track
 * @returns {BlockCodec | null}
 */
export function blockCodecFor(track) {
  if (track.pcm !== undefined) {
    return {
      blockAlign: track.pcm.blockAlign,
      framesPerBlock: 1,
      decodeBlocks: createPcmConverter(track.pcm),
      // Un frame de PCM a medias no da ninguna muestra.
      decodeTail: () => 0,
    };
  }
  if (track.adpcm !== undefined) return createAdpcmCodec(track.adpcm);
  return null;
}
