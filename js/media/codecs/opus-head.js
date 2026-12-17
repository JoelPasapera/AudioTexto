// @ts-check
/**
 * Convierte la caja `dOps` de MP4 (big-endian, sin firma) en la cabecera `OpusHead`
 * (little-endian) que WebCodecs espera como `description`.
 * @param {Uint8Array} dOps  Contenido de la caja, sin cabecera de caja.
 * @returns {Uint8Array | null}
 */
export function opusHeadFromDops(dOps) {
  if (dOps.length < 11) return null;
  const view = new DataView(dOps.buffer, dOps.byteOffset, dOps.byteLength);
  const channels = dOps[1];
  const preSkip = view.getUint16(2);
  const inputRate = view.getUint32(4);
  const gain = view.getInt16(8);
  const family = dOps[10];
  const mapping = family === 0 ? new Uint8Array(0) : dOps.subarray(11, 11 + 2 + channels);
  const head = new Uint8Array(19 + mapping.length);
  const out = new DataView(head.buffer);
  head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0); // "OpusHead"
  head[8] = 1;
  head[9] = channels;
  out.setUint16(10, preSkip, true);
  out.setUint32(12, inputRate, true);
  out.setInt16(16, gain, true);
  head[18] = family;
  head.set(mapping, 19);
  return head;
}

/**
 * Muestras que el decodificador de Opus descarta al principio (el pre-skip de OpusHead): el
 * decodificador de WebCodecs ya las descarta él solo.
 * @param {Uint8Array | undefined} head  OpusHead (la `description` de WebCodecs).
 * @returns {number}
 */
export function opusHeadPreSkip(head) {
  return head !== undefined && head.length >= 12 ? head[10] | (head[11] << 8) : 0;
}
