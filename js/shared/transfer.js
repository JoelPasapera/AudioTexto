// @ts-check
/**
 * Búferes subyacentes de varias vistas, para transferirlos entre hilos sin copiarlos.
 * @param {ReadonlyArray<ArrayBufferView>} views
 * @returns {ArrayBuffer[]}
 */
export function transferables(views) {
  return views.map((view) => /** @type {ArrayBuffer} */ (view.buffer));
}
