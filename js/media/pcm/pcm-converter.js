// @ts-check
/** @import { PcmFormat } from './pcm-format.js' */

/**
 * Conversión de PCM entrelazado (como viene en el archivo) a muestras flotantes en planos
 * separados, uno por canal, que es lo que consume el resto del camino.
 *
 * Es el bucle más caliente de la lectura de PCM, así que cada combinación de codificación y
 * tamaño tiene su propia función, sin ramas dentro del bucle. Todas leen con DataView:
 * en V8 rinde igual que una vista tipada (medido: 1,3-1,6 ns por muestra de 16 o 32 bits) y,
 * a diferencia de ella, admite cualquier alineación y los dos órdenes de bytes. Cada canal se
 * recorre por separado: las escrituras van seguidas en su plano y las lecturas saltan un
 * frame cada vez.
 *
 * Escalas: los enteros se dividen por 2^(bits-1), así que su rango es [-1, 1). Los flotantes
 * pasan tal cual; si traen NaN o valores enormes, el codificador los sanea a la entrada.
 */

/**
 * @callback PcmConverter
 * @param {Uint8Array} bytes
 * @param {number} offset  Byte de `bytes` donde empieza el primer frame.
 * @param {number} frames
 * @param {ReadonlyArray<Float32Array>} planes  Destino: un plano por canal, escrito desde la posición 0.
 * @returns {void}
 */

const SCALE_8 = 1 / 128;
const SCALE_16 = 1 / 32768;
const SCALE_24 = 1 / 8388608;
const SCALE_32 = 1 / 2147483648;

/**
 * Valor lineal de cada byte A-law, con la misma tabla que FFmpeg (escala de 16 bits).
 * @param {number} code
 * @returns {number}
 */
function alawToLinear(code) {
  const value = code ^ 0x55;
  const segment = (value & 0x70) >> 4;
  let magnitude = (value & 0x0f) * 2 + 1;
  magnitude = segment === 0 ? magnitude << 3 : (magnitude + 32) << (segment + 2);
  return (value & 0x80) !== 0 ? magnitude : -magnitude;
}

/**
 * Valor lineal de cada byte μ-law, con la misma tabla que FFmpeg (escala de 16 bits).
 * @param {number} code
 * @returns {number}
 */
function ulawToLinear(code) {
  const value = ~code & 0xff;
  const magnitude = (((value & 0x0f) << 3) + 0x84) << ((value & 0x70) >> 4);
  return (value & 0x80) !== 0 ? 0x84 - magnitude : magnitude - 0x84;
}

/**
 * @param {(code: number) => number} toLinear
 * @returns {Float32Array}
 */
function buildTable(toLinear) {
  const table = new Float32Array(256);
  for (let code = 0; code < 256; code++) table[code] = toLinear(code) * SCALE_16;
  return table;
}

const ALAW_TABLE = buildTable(alawToLinear);
const ULAW_TABLE = buildTable(ulawToLinear);

/**
 * Crea la función de conversión para un formato (que ya pasó `isSupportedPcm`).
 * @param {PcmFormat} format
 * @returns {PcmConverter}
 */
export function createPcmConverter(format) {
  const { channels, blockAlign, littleEndian } = format;
  /**
   * @param {(view: DataView, start: number, frames: number, plane: Float32Array, stride: number, littleEndian: boolean) => void} convertChannel
   * @returns {PcmConverter}
   */
  const perChannel = (convertChannel) => (bytes, offset, frames, planes) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let c = 0; c < channels; c++) {
      convertChannel(view, offset + c * format.bytesPerSample, frames, planes[c], blockAlign, littleEndian);
    }
  };
  switch (format.encoding) {
    case 'int':
      if (format.bytesPerSample === 1) return perChannel(convertInt8);
      if (format.bytesPerSample === 2) return perChannel(convertInt16);
      if (format.bytesPerSample === 3) return perChannel(littleEndian ? convertInt24Le : convertInt24Be);
      return perChannel(convertInt32);
    case 'uint':
      return perChannel(convertUint8);
    case 'float':
      return perChannel(format.bytesPerSample === 4 ? convertFloat32 : convertFloat64);
    case 'alaw':
      return perChannel((view, start, frames, plane, stride) => convertByTable(view, start, frames, plane, stride, ALAW_TABLE));
    case 'ulaw':
      return perChannel((view, start, frames, plane, stride) => convertByTable(view, start, frames, plane, stride, ULAW_TABLE));
    default:
      throw new Error(`Codificación PCM desconocida: ${format.encoding}`);
  }
}

/**
 * @param {DataView} view
 * @param {number} start  Byte de la primera muestra de este canal.
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride  Bytes entre dos muestras seguidas del canal (un frame).
 */
function convertInt8(view, start, frames, plane, stride) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = view.getInt8(at) * SCALE_8;
  }
}

/**
 * @param {DataView} view
 * @param {number} start
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride
 */
function convertUint8(view, start, frames, plane, stride) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = (view.getUint8(at) - 128) * SCALE_8;
  }
}

/**
 * @param {DataView} view
 * @param {number} start
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride
 * @param {boolean} littleEndian
 */
function convertInt16(view, start, frames, plane, stride, littleEndian) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = view.getInt16(at, littleEndian) * SCALE_16;
  }
}

/**
 * 24 bits en dos lecturas: los 16 bajos sin signo y el byte alto con signo.
 * @param {DataView} view
 * @param {number} start
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride
 */
function convertInt24Le(view, start, frames, plane, stride) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = ((view.getInt8(at + 2) << 16) | view.getUint16(at, true)) * SCALE_24;
  }
}

/**
 * @param {DataView} view
 * @param {number} start
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride
 */
function convertInt24Be(view, start, frames, plane, stride) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = ((view.getInt16(at, false) << 8) | view.getUint8(at + 2)) * SCALE_24;
  }
}

/**
 * @param {DataView} view
 * @param {number} start
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride
 * @param {boolean} littleEndian
 */
function convertInt32(view, start, frames, plane, stride, littleEndian) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = view.getInt32(at, littleEndian) * SCALE_32;
  }
}

/**
 * @param {DataView} view
 * @param {number} start
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride
 * @param {boolean} littleEndian
 */
function convertFloat32(view, start, frames, plane, stride, littleEndian) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = view.getFloat32(at, littleEndian);
  }
}

/**
 * @param {DataView} view
 * @param {number} start
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride
 * @param {boolean} littleEndian
 */
function convertFloat64(view, start, frames, plane, stride, littleEndian) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = view.getFloat64(at, littleEndian);
  }
}

/**
 * @param {DataView} view
 * @param {number} start
 * @param {number} frames
 * @param {Float32Array} plane
 * @param {number} stride
 * @param {Float32Array} table  Valor de cada uno de los 256 códigos.
 */
function convertByTable(view, start, frames, plane, stride, table) {
  for (let i = 0, at = start; i < frames; i++, at += stride) {
    plane[i] = table[view.getUint8(at)];
  }
}
