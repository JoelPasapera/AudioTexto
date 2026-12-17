# Medir la calidad del codificador

Herramientas para comprobar, sin escucha, que un cambio en el codificador no empeora el MP3.
No forman parte de la aplicación.

- `encode-corpus.mjs` codifica archivos WAV con el codificador del proyecto (WebAssembly, como
  la aplicación, o JavaScript) a los bitrates pedidos.
- `measure.py` compara cada MP3 con su original: NMR total, tramas perturbadas y NMR de la peor
  banda, con un modelo de enmascaramiento de Johnston independiente del modelo psicoacústico del
  codificador. Necesita Python 3 con numpy y `ffmpeg`.

## Uso

```sh
# Antes del cambio
node tools/quality/encode-corpus.mjs --label antes --kbps 64,128,192 --out /tmp/calidad corpus/*.wav
# … aplicar el cambio y compilar (node tools/build-wasm.mjs) …
node tools/quality/encode-corpus.mjs --label nuevo --kbps 64,128,192 --out /tmp/calidad corpus/*.wav
python3 tools/quality/measure.py --refs corpus --compare antes,nuevo /tmp/calidad/*.mp3
```

`--engine js` usa el codificador JavaScript, `--speed fast` el modo rápido y `--mono` codifica en
mono. La frecuencia de salida es la del WAV (32, 44.1 o 48 kHz).

## El corpus de la última validación

Catorce fragmentos de 5 a 20 s en estéreo a 44.1 kHz (y sus versiones a 48 y 32 kHz y en mono):

- diez grabaciones reales con licencia libre, de los audios de ejemplo de librosa
  (`github.com/librosa/data`): vals, piano ragtime, voz leída, orquesta de cuerdas, pop con voz,
  celesta con orquesta, electrónica, batería y bajo, trompeta y caja acelerando;
- las cuatro señales sintéticas de las pruebas de rendimiento: acordes, voz sintética, batería y
  aplausos.

Regla de decisión, fijada antes de comparar las variantes: a cada bitrate, la media de ΔNMR no
puede empeorar, ningún elemento puede empeorar más de 0.15 dB y las tramas perturbadas no pueden
subir más de 0.5 puntos.

Es una medida automática y aproximada: orienta y detecta regresiones, pero no sustituye una
prueba de escucha a ciegas.
