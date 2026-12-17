// @ts-check
import { adpcmFramesIn } from './adpcm-format.js';
import { ImaQtBlockDecoder, ImaWavBlockDecoder } from './ima-adpcm.js';
import { MsAdpcmBlockDecoder } from './ms-adpcm.js';
/** @import { BlockCodec } from '../block-codec.js' */
/** @import { AdpcmFormat } from './adpcm-format.js' */

/**
 * @callback BlockDecodeFunction  Decodifica un bloque de `frames` frames en `planes`, desde `at`.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} frames
 * @param {ReadonlyArray<Float32Array>} planes
 * @param {number} at
 * @returns {void}
 */

/**
 * Códec por bloques para un ADPCM (ver block-codec.js). El decodificador de la variante
 * guarda su estado entre bloques: hace falta en «ima4» y ahorra crearlo en las demás.
 * @param {AdpcmFormat} format  Ya validado con isSupportedAdpcm.
 * @returns {BlockCodec}
 */
export function createAdpcmCodec(format) {
  const { blockAlign, framesPerBlock, channels } = format;
  /** @type {BlockDecodeFunction} */
  let decodeBlock;
  if (format.variant === 'ms') {
    const decoder = new MsAdpcmBlockDecoder(channels, format.coefficients);
    decodeBlock = (bytes, offset, frames, planes, at) => decoder.decode(bytes, offset, frames, planes, at);
  } else if (format.variant === 'ima') {
    const decoder = new ImaWavBlockDecoder(channels, format.bitsPerSample);
    decodeBlock = (bytes, offset, frames, planes, at) => decoder.decode(bytes, offset, frames, planes, at);
  } else {
    const decoder = new ImaQtBlockDecoder(channels);
    decodeBlock = (bytes, offset, _frames, planes, at) => decoder.decode(bytes, offset, planes, at);
  }
  return {
    blockAlign,
    framesPerBlock,
    decodeBlocks(bytes, offset, blocks, planes) {
      for (let b = 0; b < blocks; b++) {
        decodeBlock(bytes, offset + b * blockAlign, framesPerBlock, planes, b * framesPerBlock);
      }
    },
    decodeTail(bytes, offset, length, planes) {
      const frames = adpcmFramesIn(format, length);
      if (frames > 0) decodeBlock(bytes, offset, frames, planes, 0);
      return frames;
    },
  };
}
