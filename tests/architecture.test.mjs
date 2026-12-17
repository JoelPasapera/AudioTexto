import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../js');

/** Capas que cada carpeta puede importar en tiempo de ejecución. */
const ALLOWED = {
  codec: ['codec'],
  dsp: ['dsp'],
  media: ['media'],
  shared: ['shared'],
  transcription: ['transcription', 'shared'],
  pipeline: ['pipeline', 'codec', 'dsp', 'media', 'shared'],
  workers: ['workers', 'pipeline', 'codec', 'dsp', 'media', 'shared'],
  app: ['app', 'pipeline', 'transcription', 'codec', 'dsp', 'shared'],
  ui: ['ui', 'app', 'shared'],
};

/** @param {string} dir @returns {string[]} */
function listJs(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? listJs(path) : path.endsWith('.js') ? [path] : [];
  });
}

const files = listJs(root);
/** @type {Map<string, string[]>} */
const graph = new Map();
for (const file of files) {
  const source = readFileSync(file, 'utf8');
  const imports = [...source.matchAll(/^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map((m) => resolve(dirname(file), m[1]));
  graph.set(file, imports);
}

/** @param {string} file */
const layerOf = (file) => relative(root, file).split(sep)[0];

test('no hay dependencias circulares', () => {
  /** @type {Map<string, number>} */
  const state = new Map();
  /** @param {string} node @param {string[]} path */
  const visit = (node, path) => {
    if (state.get(node) === 2) return;
    assert.notEqual(state.get(node), 1, `Ciclo: ${[...path, node].map((p) => relative(root, p)).join(' → ')}`);
    state.set(node, 1);
    for (const next of graph.get(node) ?? []) visit(next, [...path, node]);
    state.set(node, 2);
  };
  for (const file of files) visit(file, []);
});

test('cada capa importa solo de las capas permitidas', () => {
  for (const [file, imports] of graph) {
    const layer = layerOf(file);
    if (layer.endsWith('.js')) continue; // main.js: raíz de composición
    for (const target of imports) {
      const allowed = ALLOWED[/** @type {keyof typeof ALLOWED} */ (layer)];
      assert.ok(allowed?.includes(layerOf(target)), `${relative(root, file)} no debe importar ${relative(root, target)}`);
    }
  }
});

test('solo la interfaz y la raíz de composición tocan el DOM', () => {
  for (const file of files) {
    const layer = layerOf(file);
    if (layer === 'ui' || layer.endsWith('.js')) continue;
    // Se quitan comentarios y cadenas para no confundir rutas como 'filterbank-window.js'.
    const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$|'[^'\n]*'|"[^"\n]*"|`[^`]*`/gm, '');
    // Solo los globales: `this.window` (una propiedad) no cuenta.
    assert.ok(!/(?<![.\w$])(document|window)\./.test(code), `${relative(root, file)} usa el DOM`);
  }
});
