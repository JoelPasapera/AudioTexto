// Compila el codificador MP3 en C++ a WebAssembly.
//
//  - js/codec/mp3/wasm/mp3-encoder.wasm: producción. float con SIMD de 128 bits
//    (-msimd128) y aritmética reasociable para que el compilador vectorice las sumas.
//  - wasm/build/mp3-encoder-f64.wasm: validación. double, sin SIMD y con las funciones
//    trascendentes importadas de Math: su salida debe coincidir byte a byte con la versión
//    JavaScript (lo comprueban las pruebas). No se distribuye.
//
// Requiere clang y wasm-ld (LLVM ≥ 15). Uso: node tools/build-wasm.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = `${root}wasm/src/api.cpp`;

execFileSync('node', [`${root}tools/generate-dct32.mjs`], { stdio: 'inherit' });
execFileSync('node', [`${root}tools/generate-wasm-tables.mjs`], { stdio: 'inherit' });

const common = [
  '--target=wasm32',
  '-std=c++20',
  '-nostdlib',
  '-fno-exceptions',
  '-fno-rtti',
  '-ffp-contract=off',
  '-fno-math-errno',
  '-mbulk-memory',
  '-mnontrapping-fptoint',
  '-Wall',
  '-Wextra',
  '-Wl,--no-entry',
  '-Wl,--strip-all',
  '-Wl,--initial-memory=1048576',
  '-Wl,--stack-first',
  '-Wl,-z,stack-size=131072',
];

const builds = [
  {
    output: `${root}js/codec/mp3/wasm/mp3-encoder.wasm`,
    flags: ['-O3', '-msimd128', '-fassociative-math', '-fno-signed-zeros', '-fno-trapping-math', '-freciprocal-math'],
  },
  {
    output: `${root}wasm/build/mp3-encoder-f64.wasm`,
    flags: ['-O2', '-DALAMBIQUE_F64', '-Wl,--allow-undefined'],
  },
];

for (const build of builds) {
  mkdirSync(new URL('.', `file://${build.output}`), { recursive: true });
  execFileSync('clang++', [...common, ...build.flags, '-o', build.output, source], { stdio: 'inherit' });
  console.log(`${build.output.replace(root, '')}: ${statSync(build.output).size} bytes`);
}
