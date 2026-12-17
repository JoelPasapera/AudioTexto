// @ts-check
/** @import { AudioDataLike } from './decoding-types.js' */

/**
 * Copia los canales de un AudioData a planos float32 (uno por canal), a partir de `offset`.
 * El navegador convierte a float32 planar si el audio viene en otro formato.
 * @param {AudioDataLike} data
 * @param {ReadonlyArray<Float32Array>} planes  Al menos `numberOfChannels` planos con sitio desde `offset`.
 * @param {number} offset
 */
export function copyAudioData(data, planes, offset) {
  const frames = data.numberOfFrames;
  for (let c = 0; c < data.numberOfChannels; c++) {
    data.copyTo(planes[c].subarray(offset, offset + frames), { planeIndex: c, format: 'f32-planar' });
  }
}
