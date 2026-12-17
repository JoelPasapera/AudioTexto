// @ts-check
/**
 * Busca un elemento por id y comprueba su tipo; falla pronto si el HTML no coincide.
 * @template {Element} T
 * @param {string} id
 * @param {new () => T} type
 * @returns {T}
 */
export function byId(id, type) {
  const element = document.getElementById(id);
  if (!(element instanceof type)) throw new Error(`Falta el elemento #${id} (${type.name}) en el HTML.`);
  return element;
}

/**
 * Rellena una lista de definiciones con pares [término, valor].
 * @param {HTMLElement} list
 * @param {ReadonlyArray<readonly [string, string]>} entries
 */
export function renderFacts(list, entries) {
  const fragment = document.createDocumentFragment();
  for (const [term, value] of entries) {
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    dd.textContent = value;
    fragment.append(dt, dd);
  }
  list.replaceChildren(fragment);
}
