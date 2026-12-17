// @ts-check
import { BLOCK_TYPE } from './constants.js';

/** Huecos de factores de escala: 22 bandas largas, o 13 × 3 cortas con índice 3·banda + ventana. */
const SCALEFACTOR_SLOTS = 39;

/**
 * Información lateral de un gránulo y canal. Objeto de forma fija y reutilizable: el
 * codificador preasigna uno por gránulo y canal, y el bucle de ruido copia el mejor
 * resultado con `copyFrom` sin reservar memoria.
 */
export class GranuleInfo {
  constructor() {
    /** @type {number} */
    this.blockType = BLOCK_TYPE.NORMAL;
    /** Bits de datos principales del gránulo: factores de escala + Huffman. */
    this.part23Length = 0;
    /** Bits de los factores de escala. */
    this.part2Length = 0;
    /** Pares en la región big_values. */
    this.bigValues = 0;
    /** Cuádruplas en la región count1. */
    this.count1 = 0;
    this.globalGain = 210;
    this.scalefacCompress = 0;
    /** 0: factores en pasos de √2; 1: en pasos de 2. */
    this.scalefacScale = 0;
    this.table0 = 0;
    this.table1 = 0;
    this.table2 = 0;
    this.region0Count = 0;
    this.region1Count = 0;
    /** 0 = tabla A, 1 = tabla B. */
    this.count1Table = 0;
    /** Inicio de la región 1 (línea), ya acotado a 2·big_values. */
    this.address1 = 0;
    /** Inicio de la región 2 (línea), ya acotado a 2·big_values. */
    this.address2 = 0;
    this.sf = new Int32Array(SCALEFACTOR_SLOTS);
  }

  /** Deja el gránulo en silencio conservando el tipo de bloque. */
  clear() {
    this.part23Length = 0;
    this.part2Length = 0;
    this.bigValues = 0;
    this.count1 = 0;
    this.globalGain = 210;
    this.scalefacCompress = 0;
    this.scalefacScale = 0;
    this.table0 = 0;
    this.table1 = 0;
    this.table2 = 0;
    this.region0Count = 0;
    this.region1Count = 0;
    this.count1Table = 0;
    this.address1 = 0;
    this.address2 = 0;
    this.sf.fill(0);
  }

  /** @param {GranuleInfo} other */
  copyFrom(other) {
    this.blockType = other.blockType;
    this.part23Length = other.part23Length;
    this.part2Length = other.part2Length;
    this.bigValues = other.bigValues;
    this.count1 = other.count1;
    this.globalGain = other.globalGain;
    this.scalefacCompress = other.scalefacCompress;
    this.scalefacScale = other.scalefacScale;
    this.table0 = other.table0;
    this.table1 = other.table1;
    this.table2 = other.table2;
    this.region0Count = other.region0Count;
    this.region1Count = other.region1Count;
    this.count1Table = other.count1Table;
    this.address1 = other.address1;
    this.address2 = other.address2;
    this.sf.set(other.sf);
  }

  /**
   * Copia solo los campos que fija el conteo Huffman (regiones, tablas y count1).
   * @param {GranuleInfo} other
   */
  copyHuffmanFrom(other) {
    this.bigValues = other.bigValues;
    this.count1 = other.count1;
    this.count1Table = other.count1Table;
    this.table0 = other.table0;
    this.table1 = other.table1;
    this.table2 = other.table2;
    this.region0Count = other.region0Count;
    this.region1Count = other.region1Count;
    this.address1 = other.address1;
    this.address2 = other.address2;
  }
}
