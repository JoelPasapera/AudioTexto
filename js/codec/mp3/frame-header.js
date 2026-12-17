// @ts-check
import { BLOCK_TYPE } from './constants.js';
/** @import { BitWriter } from './bit-writer.js' */
/** @import { GranuleInfo } from './granule-info.js' */

/**
 * @typedef {object} FrameHeaderFields
 * @property {number} bitrateIndex    1..14
 * @property {number} sampleRateCode  0 = 44.1 kHz, 1 = 48 kHz, 2 = 32 kHz
 * @property {number} padding         0 o 1
 * @property {number} channelMode     Ver CHANNEL_MODE
 * @property {number} modeExtension   Bit 1 = estéreo M/S, bit 0 = intensidad (no usado)
 */

/** Bytes de cabecera (sin CRC). */
export const HEADER_BYTES = 4;

/**
 * @param {number} channels
 * @returns {number} Bytes de información lateral en MPEG-1.
 */
export function sideInfoBytes(channels) {
  return channels === 1 ? 17 : 32;
}

/**
 * Cabecera de 32 bits: sincronía, MPEG-1, Layer III, sin CRC.
 * @param {BitWriter} out
 * @param {FrameHeaderFields} f
 */
export function writeFrameHeader(out, f) {
  out.write(0xfff, 12); // syncword
  out.write(1, 1); // ID: MPEG-1
  out.write(1, 2); // layer: III
  out.write(1, 1); // protection_bit: sin CRC
  out.write(f.bitrateIndex, 4);
  out.write(f.sampleRateCode, 2);
  out.write(f.padding, 1);
  out.write(0, 1); // private_bit
  out.write(f.channelMode, 2);
  out.write(f.modeExtension, 2);
  out.write(0, 1); // copyright
  out.write(1, 1); // original
  out.write(0, 2); // emphasis: ninguna
}

/**
 * Información lateral de MPEG-1 (sin reutilización de factores entre gránulos).
 * Los bloques de inicio, cortos y de parada usan window_switching_flag = 1, con dos
 * regiones Huffman implícitas y subblock_gain nulo.
 * @param {BitWriter} out
 * @param {number} mainDataBegin  Bytes hacia atrás donde empiezan los datos de este frame.
 * @param {number} channels
 * @param {ReadonlyArray<ReadonlyArray<GranuleInfo>>} granules  [gránulo][canal]
 */
export function writeSideInfo(out, mainDataBegin, channels, granules) {
  out.write(mainDataBegin, 9);
  out.write(0, channels === 1 ? 5 : 3); // private_bits
  for (let ch = 0; ch < channels; ch++) out.write(0, 4); // scfsi
  for (let gr = 0; gr < 2; gr++) {
    for (let ch = 0; ch < channels; ch++) {
      const g = granules[gr][ch];
      out.write(g.part23Length, 12);
      out.write(g.bigValues, 9);
      out.write(g.globalGain, 8);
      out.write(g.scalefacCompress, 4);
      if (g.blockType === BLOCK_TYPE.NORMAL) {
        out.write(0, 1); // window_switching_flag
        out.write(g.table0, 5);
        out.write(g.table1, 5);
        out.write(g.table2, 5);
        out.write(g.region0Count, 4);
        out.write(g.region1Count, 3);
      } else {
        out.write(1, 1); // window_switching_flag
        out.write(g.blockType, 2);
        out.write(0, 1); // mixed_block_flag
        out.write(g.table0, 5);
        out.write(g.table1, 5);
        out.write(0, 9); // subblock_gain[0..2]
      }
      out.write(0, 1); // preflag
      out.write(g.scalefacScale, 1);
      out.write(g.count1Table, 1);
    }
  }
}
