# Alambique

Extrae el audio de un video y lo guarda como MP3, 100 % en el navegador: el archivo nunca
sale del equipo, no hay servidor ni dependencias, y no hace falta instalar nada. También
convierte archivos de audio (MP3, M4A, WAV, AIFF, FLAC, OGG, Opus, AAC, también con ADPCM).

| Entrada | Cómo se lee |
| --- | --- |
| MP4, MOV, M4A, WebM, MKV | Demultiplexor propio + `AudioDecoder` (AAC, Opus, Vorbis, MP3, FLAC) |
| MP3, AAC (ADTS), FLAC, OGG/Opus/Vorbis (también encadenados) | Lector propio del flujo + `AudioDecoder` |
| WAV (también RF64/BW64), AIFF/AIFF-C y PCM dentro de MOV, MP4 o MKV | Lector propio: el PCM se convierte sin decodificador |
| ADPCM de Microsoft, IMA e `ima4` de Apple, en WAV, AIFF-C, MOV o MKV | Decodificador propio, idéntico muestra a muestra al de FFmpeg |
| MP3 y AAC-LC en un navegador sin WebCodecs | Web Audio (`decodeAudioData`) por trozos de 15 s |
| Cualquier otro que el navegador sepa reproducir | Respaldo con Web Audio, de una vez |

Salvo el último respaldo, todo se lee por partes: la memoria no crece con la duración del
archivo. La duración sale exacta: se recorta el retardo y el relleno que añadió el codificador
de origen, si el archivo lo dice. Un WMA se reconoce al momento y se avisa de que ningún
navegador lo lee.

## Uso

Sirve la carpeta con cualquier servidor estático y abre `index.html`:

```bash
python3 -m http.server 8000      # http://localhost:8000
```

Los módulos ES y los Workers de módulo no funcionan desde `file://`. Funciona tal cual en
GitHub Pages: no usa `SharedArrayBuffer`, así que no necesita cabeceras COOP/COEP.

## Arquitectura

Módulos ES por capas, sin dependencias circulares (lo comprueba `tests/architecture.test.mjs`).

```text
js/
├── main.js                 Raíz de composición: crea controlador, vistas y workers y los conecta.
├── ui/                     Solo DOM. Vistas, presentador y textos de error.
├── app/                    Lógica de negocio sin DOM: conversión, ajustes, capacidades.
├── pipeline/               Orquestación entre hilos: segmentador y calendario de tamaños de
│   │                       segmento, camino del PCM hasta los codificadores, repartidor por
│   │                       MessagePort, pool de codificadores que dura entre conversiones,
│   │                       reserva de workers, sesión con el worker de decodificación,
│   │                       colector de partes MP3, copia de MP3 (decisión y cabecera Xing) y
│   │                       respaldo Web Audio (qué intentar y, con MP3 y AAC, por trozos).
│   └── decoding/           Decodificación de corrido y en paralelo por tramos (calentamiento,
│                           fusión en orden con fundido en las fronteras, plan por códec),
│                           «decodificación» por bloques de PCM y ADPCM, recorte exacto del
│                           retardo y el relleno, y cambio de pista en un Ogg encadenado.
├── transcription/          Reconocimiento de voz local: motor, sesión continua, pista de
│                           reproducción y formato de la transcripción.
├── workers/                Puntos de entrada de los workers y contrato de mensajes.
├── media/                  Demultiplexores propios, todos por partes y con lectura anticipada,
│   │                       y la posición de cada altavoz (WAV extensible, CHAN, chan):
│   ├── mp4/                MP4/MOV/M4A (progresivo y fragmentado, plan de lecturas que salta
│   │                       el video, lista de ediciones; PCM y ADPCM por trozos de
│   │                       fragmento, sin expandir la tabla),
│   ├── webm/               WebM/Matroska (tamaños desconocidos, lacing, PCM, ADPCM),
│   ├── ogg/                Ogg (páginas con CRC, paquetes a través de páginas, pistas
│   │                       encadenadas; Opus y Vorbis),
│   ├── elementary/         flujos sin contenedor: MP3 (ID3, Xing/Info/VBRI con la extensión
│   │                       de LAME), AAC en ADTS y FLAC (frames por su numeración y CRC-8),
│   │                       con resincronización,
│   ├── pcm/                WAV/RF64/BW64 (también con ADPCM o MP3 dentro), AIFF/AIFF-C y la
│   │                       conversión de PCM a flotante,
│   ├── adpcm/              ADPCM de Microsoft, IMA de 2 a 5 bits e ima4: tablas y
│   │                       decodificadores de bloque,
│   └── codecs/             AudioSpecificConfig de AAC, cabecera y paquetes de Opus, cabecera
│                           de frame MP3 y cabecera Xing (lectura y escritura).
├── dsp/                    Núcleos de PCM: mezcla de canales según la posición de cada
│                           altavoz, remuestreo polifásico por posición absoluta (paralelizable,
│                           y en flujo para las pistas encadenadas), bloques.
├── codec/mp3/              Codificador MPEG-1 Layer III escrito desde cero (núcleos críticos).
│   └── wasm/               El mismo codificador compilado a WebAssembly con SIMD y su enlace JS.
└── shared/                 Utilidades puras: cola circular, aviso asíncrono, formato, errores.

wasm/src/                   El codificador en C++ (traducción fiel de js/codec/mp3), sin
                            biblioteca estándar. Tablas generadas desde los módulos JS.
wasm/build/                 Compilación de validación en double (solo para las pruebas).
tools/                      Generadores (DCT-32 en línea recta, tablas para C++) y compilación.
tools/quality/              Medida de calidad sin escucha (NMR frente al original) para validar
                            cambios en el codificador; no forma parte de la aplicación.
```

`node tools/build-wasm.mjs` regenera las tablas y compila `js/codec/mp3/wasm/mp3-encoder.wasm`
(producción) y `wasm/build/mp3-encoder-f64.wasm` (validación). Necesita `clang` y `wasm-ld`
(LLVM ≥ 15); los `.wasm` compilados van incluidos, así que para usar la aplicación no hace falta
compilar nada.

| Capa | Puede importar de |
| --- | --- |
| `codec`, `dsp`, `media`, `shared` | solo de sí misma |
| `transcription` | `shared` |
| `pipeline` | `codec`, `dsp`, `media`, `shared` |
| `workers` | `pipeline`, `codec`, `dsp`, `media`, `shared` |
| `app` | `pipeline`, `transcription`, `codec`, `dsp`, `shared` |
| `ui` | `app`, `shared` |

Fuera de `ui/` y `main.js` ningún módulo toca `document` ni `window` (también se comprueba).

### Flujo de datos

```text
File ─► decode.worker ─────────────────────────────── MessagePort ──► encode.worker × núcleos
        demux propio con lectura anticipada                            remuestreo del tramo
        + AudioDecoder nativo (1 a 4 a la vez, por tramos)             (si hace falta)
          o, con PCM y ADPCM, decodificación propia por bloques
        + recorte del retardo y el relleno del origen
        + mezcla de canales                                            + MP3 (WASM/SIMD) → bytes
        + Segmenter: segmentos de 48 a 256 frames + contexto,                 │
          escritos directamente por el decodificador                          │
        + repartidor con contrapresión ◄──── planos de vuelta ────────────────┤
              │                                                               ▼
              └──► hilo principal: avance y segmentos MP3 ──► Blob audio/mpeg (en orden,
                                                                  plegado cada 8 MiB)

        Si el audio ya es MP3 y la copia cumple los ajustes, el worker envía los frames
        originales tal cual, con su cabecera Xing o Info delante (o una escrita al final si
        resultó variable sin ella), y no se decodifica ni se codifica nada.

        Sin WebCodecs, o con un códec que el worker no lee, el hilo principal decodifica con
        Web Audio (por trozos de 15 s con MP3 y AAC-LC) y reparte el PCM a los mismos workers.
```

Salvo en el respaldo Web Audio, el PCM no pasa por el hilo principal: el pool le presta sus
workers de codificación al de decodificación con un `MessageChannel` cada uno, y la interfaz
solo recibe el avance y los segmentos MP3. Dentro del worker el PCM se escribe una sola vez:
cada salida del decodificador se copia directamente en los planos del segmento que viajará
(transferido, sin copia) al codificador. La memoria queda acotada por la cola de trabajo, no por
el tamaño del archivo: la entrega de PCM espera mientras los codificadores tengan 2 segmentos en
cola por worker, y en paralelo nunca hay más de `decodificadores + 1` tramos en memoria. En el
hilo principal, los segmentos MP3 se juntan en orden y se pliegan en Blobs cada 8 MiB
(`pipeline/segment-collector.js`): el navegador guarda esos bytes en su almacén de blobs, fuera
de la página, así que tampoco ahí crece la memoria con la duración.

## Decisiones técnicas

**APIs nativas primero.** La decodificación usa `AudioDecoder` de WebCodecs dentro de un
worker (AAC, Opus, Vorbis, MP3, FLAC). Si el contenedor o el códec no se pueden tratar ahí, o
el decodificador rechaza el audio antes de dar una sola muestra, se recurre a `decodeAudioData`
de Web Audio, que acepta cualquier formato que el navegador sepa reproducir (ver «Respaldo Web
Audio»). Ningún navegador expone un codificador MP3 ni decodifica ADPCM, así que esos son los
únicos núcleos de audio propios.

**Lectores propios para no cargar el archivo entero.** `decodeAudioData` necesita el archivo
completo en memoria y devuelve todo el audio decodificado de una vez: una hora de estéreo a
44,1 kHz son 1,3 GB solo de muestras, y en la práctica la pestaña llegaba a 3–4,7 GB (y con un
MOV con PCM de una hora se cerraba). Por eso el worker lee también, por partes, lo que antes
caía en Web Audio:

- **PCM** (WAV, RF64/BW64, AIFF/AIFF-C, y PCM dentro de MOV, MP4 y Matroska): no necesita
  decodificador. Los bytes se convierten a flotante por bloques de 2 MiB directamente en los
  planos del segmento que irá al codificador (`media/pcm/pcm-converter.js`, una función por
  codificación y tamaño, con DataView: 1,3–2,6 ns por muestra; WebAssembly no compensaría en
  un bucle que ya va al ritmo de la memoria). Enteros de 8 a 32 bits, flotantes de 32 y 64,
  A-law y μ-law, en los dos órdenes de bytes. En MOV, cada muestra de la tabla es un frame (159
  millones por hora): expandir la tabla costaba gigas, así que se recorre por trozos de
  fragmento. Bit a bit, lo leído coincide con FFmpeg en 48 variantes.
- **MP3, AAC en ADTS, FLAC y Ogg** (Opus, Vorbis): lectores pequeños que cortan el flujo en
  paquetes para el mismo `AudioDecoder` que ya se usaba con MP4 y WebM. Saltan las etiquetas
  ID3, aceptan una posición solo si el frame siguiente también es válido y se resincronizan si
  aparece basura; en FLAC, cuyos frames no dicen su tamaño, el siguiente se reconoce por su
  CRC-8 y su número; en Ogg se comprueba el CRC de cada página. Con AAC y Opus vale también la
  decodificación en paralelo por tramos. Un Ogg puede encadenar varias pistas (ver «Ogg
  encadenado») y un MP3 que cumple los ajustes se copia sin recodificar (ver «Si el audio ya
  es MP3, se copia»).
- **ADPCM** (WAV, AIFF-C, MOV y Matroska): se decodifica en el propio worker, por bloques (ver
  «ADPCM propio»).

Web Audio queda para lo que el worker no lee (AMR, por ejemplo) y para los navegadores sin
WebCodecs.

**ADPCM propio, idéntico al de FFmpeg.** Ningún navegador decodifica ADPCM, el formato de
grabadoras, contestadores, juegos y cámaras antiguas, así que el worker lo hace él mismo
(`media/adpcm/`): ADPCM de Microsoft, IMA de WAV (de 2, 3, 4 y 5 bits) e `ima4` de Apple, en
WAV, AIFF-C, MOV y Matroska. La salida coincide muestra a muestra con la de FFmpeg 6.1, en
archivos que codifica FFmpeg y en bloques al azar (también de varios canales, con coeficientes
propios o dañados), porque se siguen sus reglas finas: la predicción de Microsoft trunca hacia
cero (con enteros: desplazamientos y una corrección para los negativos, sin divisiones), `ima4`
conserva el estado entre paquetes si la cabecera no se aparta de él, y con más de dos canales,
que Microsoft no define, se sigue la disposición de FFmpeg. Los bloques se decodifican por
tandas directamente en los planos del segmento que irá al codificador. En IMA, la diferencia con
signo y el paso siguiente de cada combinación de paso y código están precalculados en dos tablas
(89 × 16), así que el bucle no tiene saltos: 3,3 ns por muestra en IMA y 2,5 en `ima4`, frente a
8,7 y 14 de la primera versión, con saltos; Microsoft, 5,1 con aritmética entera (antes 10,2).
Una hora de ADPCM se convierte en 9–10 s con unos 280 MB, como un WAV con PCM: lo que manda es
la codificación.

**Duración exacta: se recorta lo que añadió el codificador de origen.** Los códecs con pérdida
añaden audio que no es del original: un retardo delante (en AAC, 1024 muestras; en un MP3 de
LAME, 576 más las 529 del decodificador; en Opus, su pre-skip) y relleno detrás, hasta completar
el último paquete. Quitarlo hace exacta la duración y deja reproducir sin huecos un disco
cortado en pistas. Medido en Chromium: su decodificador de AAC entrega el retardo y el relleno,
el de Opus descarta él solo el pre-skip pero no el relleno, y el de MP3 lo entrega todo. Así que
el worker recorta lo que dice cada contenedor (`TrimmingSink`, que funciona con cualquier
decodificador y solo copia en los bordes):

- MP4 y MOV: la lista de ediciones de AAC-LC y Opus (en un MP4 fragmentado, solo el principio,
  porque la tabla de moov no es toda la pista);
- Matroska: el `CodecDelay` del AAC-LC y el `DiscardPadding` del último bloque de Opus;
- Ogg: la posición de gránulo de la última página de cada pista;
- MP3: la extensión de LAME, con la misma cuenta que FFmpeg (y, como él, solo si la escribió
  LAME o FFmpeg: en otros codificadores esos bytes significan otra cosa);
- ADPCM: el `fact` de un WAV y la tabla de tiempos de un MOV.

De punta a punta, el MP3 de un AAC sale alineado con el original, sin las 1024 muestras de
antes, también desde un MP4 fragmentado o un Matroska y también sin WebCodecs, y los de Opus ya
no arrastran su relleno. En AAC en ADTS y en Vorbis dentro de Matroska el archivo no lo dice, y
no se recorta (FFmpeg tampoco).

**Ogg encadenado.** Un Ogg puede llevar varias pistas seguidas, cada una con su códec, su
frecuencia y sus canales: un disco en un solo archivo, una emisión de radio grabada. El
demultiplexor las recorre en orden (`nextLink`) y cada una se decodifica con su propio
`AudioDecoder` y su recorte; al cambiar de pista, el camino del PCM cambia de mezcla y
remuestrea a la frecuencia de la primera (`dsp/stream-resampler.js`, que da exactamente lo mismo
que remuestrear la señal entera de una vez). La duración suma la de todas: si la última página
no es de la primera pista, se recorren las cabeceras de página del archivo entero. Las pistas
sin audio (un video Theora) se saltan; una que el navegador no decodifica (Speex) detiene la
conversión con un aviso, en vez de perderse en silencio. Medido: un Opus estéreo, un Vorbis mono
a 44,1 kHz y otro Opus mono salen en un MP3 de 9,5 s, cada tramo igual que el original
(correlación de 1,0, 1,0 y 0,998).

**La mezcla sabe dónde está cada altavoz.** Con más de dos canales el orden no es universal: un
WAV extensible lo dice con una máscara, pero un AIFF o un MOV pueden declarar otro (el de AAC,
por ejemplo, pone el centro delante), y antes se suponía siempre el de WAV. Ahora el worker lee
la posición de cada canal (la máscara del WAV, el fragmento `CHAN` de AIFF y la caja `chan` de
MOV, con las tres formas de Core Audio: etiqueta de disposición, mapa de bits o lista de
altavoces) y la mezcla a estéreo o mono pesa cada canal según su altavoz. Comprobado con FFmpeg:
un 5.1 en el orden de AAC con su `CHAN` da el mismo MP3 que el mismo audio en el orden de WAV
(correlación de 1,0), y un 4.0 (cuadrafónico) sale con la mezcla correcta, donde la suposición
anterior daba correlaciones de 0,93 y 0,84.

**Respaldo Web Audio: qué intentar y por trozos.** `decodeAudioData` necesita el archivo entero
en memoria y solo existe en el hilo principal, así que es el último recurso, y aun así se usa
con cuidado:

- El worker dice qué conviene intentar (`pipeline/fallback-hint.js`). Un WMA no lo lee ningún
  navegador: se avisa al momento, sin cargar nada. Un códec desconocido se prueba primero con el
  primer MiB y solo si el navegador lo decodifica se carga el resto (un AMR, que Chromium no
  lee, falla en 0,4 s).
- Se decodifica a la frecuencia del original (o a la pedida, si es menor), no a la del contexto
  de audio: así no se remuestrea dos veces.
- Sin WebCodecs (Safari anterior a la 26, por ejemplo), un MP3 o un AAC-LC no se cargan enteros:
  el demultiplexor propio los corta en trozos de 15 s, cada uno con unos paquetes de
  calentamiento delante (2 en AAC, que viaja con cabeceras ADTS escritas al vuelo; en MP3, al
  menos 3 y 1 KiB, por el depósito de bits) cuyas muestras se descartan. El primer trozo se
  comprueba: si el navegador no da exactamente las muestras esperadas, se decodifica el archivo
  entero, sin riesgo de saltos. Una hora de MP3 pasa de 2,97 GB a 292 MB, y una de AAC de
  4,75 GB a 294 MB; el MP3 resultante es idéntico byte a byte al del camino con WebCodecs.

**El codificador va en WebAssembly con SIMD, con respaldo en JavaScript.** `wasm/src` es una
traducción a C++ de `js/codec/mp3`, módulo por módulo, con las mismas decisiones. Se compila dos
veces con el mismo código:

- **Validación** (`real` = double, sin SIMD, funciones trascendentes importadas de `Math`): su
  salida coincide **byte a byte** con la de JavaScript, comprobado con 32 s de señales en 8
  configuraciones y los dos esfuerzos (y en las pruebas). Demuestra que la traducción es fiel.
- **Producción** (`real` = float, `-msimd128`, sumas reasociables para que el compilador
  vectorice, y SIMD explícito donde no lo hace solo): 3.8–4.1 veces más rápida que JavaScript,
  medido en tiempo de CPU en el mismo proceso. El MP3 no es idéntico byte a byte (cambia el
  redondeo), pero la calidad sí: el NMR de las señales de prueba coincide hasta la centésima
  (+1.58 dB a 128 kbps, +5.64 a 64), y las pruebas comprueban tamaños de frame, ventanas,
  decodificación sin errores y SNR.

El SIMD explícito va solo en la de producción, detrás de `ALAMBIQUE_SIMD`; la de validación
sigue los bucles escalares, que hacen las mismas operaciones que JavaScript. El núcleo que más
ganó es la búsqueda de picos tonales del modelo psicoacústico: antes recorría las 576 líneas
con un salto por línea para seguir la banda y comparaciones con saltos imprevisibles (en un
espectro ruidoso, un tercio de las líneas son máximos locales); ahora suma la energía banda a
banda y prueba los picos de 4 en 4 con comparaciones sin saltos, en grupos alineados para que
ninguno cruce las fronteras de alcance (líneas 64 y 128). Casi todos los grupos se descartan
con una sola prueba.

Las tablas del C++ se generan desde los módulos JS (`tools/generate-wasm-tables.mjs`), así que
las dos versiones parten de los mismos valores. Un segmento se codifica entero dentro del módulo,
con una sola llamada; con remuestreo, el PCM se remuestrea directamente sobre la memoria del
módulo. El módulo pesa 125 KB (62 KB comprimido) y usa SIMD de 128 bits, memoria masiva y
conversiones sin trampa (Chrome 91, Firefox 89, Safari 16.4); si el navegador no puede
compilarlo, el worker codifica con la versión JavaScript, cuyos segmentos encajan con los de
WebAssembly. WebGPU no aplica: el empaquetado del MP3 (Huffman, depósito de bits) es
secuencial y el trabajo por frame es pequeño.

**Si el audio ya es MP3, se copia.** Recodificar MP3 a MP3 es lento y suma una segunda pérdida.
Si la pista ya es MP3 y la copia cumple lo pedido (frecuencia original o la misma, sin pasar a
mono un audio estéreo y con un bitrate de origen que no supera el elegido), el worker envía los
frames originales tal cual, también sin WebCodecs. En uno de bitrate variable cuenta su media,
que dicen su cabecera Xing o VBRI o, en MP4, la tabla de muestras; si nada la dice (Matroska,
WAV, un .mp3 sin cabecera), se estima con sus primeros 30 s. La cabecera Xing, Info o VBRI del
original (un frame sin audio con el número de frames, la tabla para saltar y, si es de LAME, el
retardo y el relleno) se copia delante: la duración, los saltos y la reproducción sin huecos
siguen valiendo, porque los frames son los mismos. Si el original no la tenía y resultó
variable, al terminar la copia se escribe una con el mismo método que LAME y FFmpeg (su tabla
coincide con la de FFmpeg ±1) y se pone delante: sin ella, los reproductores calculan la
duración con el bitrate del primer frame, y un MP3 variable de 28 s que empezaba en silencio
aparecía como de 1:14. El panel lo indica y explica por qué el bitrate puede ser menor que el
elegido.

**Codificación en paralelo sin memoria compartida.** El PCM se corta en segmentos alineados
a frames. Cada segmento viaja con dos frames de contexto previo y uno posterior: el banco de
filtros se ceba con el anterior y el plan de ventanas ve los vecinos, así que cada worker
elige en la frontera las mismas ventanas que una codificación continua. Como el depósito de
bits arranca vacío en cada segmento, los segmentos se concatenan en un flujo válido. Las
pruebas comprueban que tamaños de frame y ventanas coinciden con una codificación de corrido.

**Segmentos pequeños en los extremos, grandes en medio.** El tamaño de cada segmento lo decide
un calendario (`pipeline/segment-schedule.js`) que solo depende de la posición: el primero es
de 48 frames (~1 s) y cada uno dobla al anterior hasta 256 (~6 s), para que los codificadores
empiecen a trabajar en cuanto se decodifica el primer segundo; si el contenedor anuncia la
duración, cada segmento abarca 1/(1.5 · workers) de lo que queda (planificación guiada, como en
los bucles paralelos), así que los últimos se achican hasta 48 frames y todos los workers
terminan casi a la vez. En medio conviene que sean grandes: cada corte reinicia el depósito de
bits. Con segmentos fijos de ~10 s, el primero tardaba ~70 ms en llegar a un codificador y el
último dejaba a uno solo trabajando 40–70 ms al final; ahora son ~15 ms y ~5–10 ms.

**El remuestreo también va en paralelo.** El remuestreador lleva la posición como fracción
exacta: la salida n cae en la entrada en floor(n·M/L) con fase n·M mod L (M y L son las
frecuencias divididas por su máximo común divisor), sin depender de lo calculado antes. Por
eso el segmentador guarda la entrada en su frecuencia original y entrega a cada worker el
tramo que usan sus salidas, con el margen del filtro, y el worker lo remuestrea antes de
codificar. El resultado es idéntico bit a bit al de remuestrear de corrido: comparando el MP3
completo del flujo anterior (remuestreo en serie) con el nuevo, coinciden byte a byte en 36
combinaciones de frecuencias, canales, duraciones y tamaños de segmento.

**Decodificación en paralelo por tramos.** Con un solo `AudioDecoder`, la conversión no pasa
de unas 313 veces el tiempo real con AAC ni de 164 con Opus, tenga los núcleos que tenga. Con
AAC-LC y Opus, el worker corta el flujo en tramos de 15 s y decodifica varios a la vez, cada uno
con su `AudioDecoder` (Chromium los reparte entre hilos también dentro de un mismo worker).
Cada tramo empieza unos paquetes antes (2 con AAC; 320 ms con Opus) y descarta esas salidas,
contándolas: el estado del decodificador converge al de una decodificación de corrido. Medido
en Chromium: con AAC sin PNS la salida es idéntica bit a bit; con Opus la mayor diferencia es
3·10⁻⁵. La última trama de cada tramo se funde con la del calentamiento del siguiente, que es
la misma trama decodificada por el otro decodificador, así que la frontera no tiene saltos
(con PNS el ruido sintético es aleatorio en cualquier caso). Si el navegador no da una salida
por paquete, se nota al terminar el segundo tramo y se sigue de corrido, sin repetir ni perder
muestras. El primer tramo, que no descarta nada, se entrega mientras se decodifica; los demás,
al terminar. Los tramos nuevos empiezan en cuanto hay un decodificador libre, aunque los
codificadores vayan atrasados (es la entrega la que espera): así decodificar y codificar se
solapan en vez de turnarse. Se usa un decodificador cada 2 núcleos, hasta 4: en 2 núcleos, un
segundo decodificador ya no acelera ni con AAC ni con Opus y gasta un 6–10 % más de CPU en
calentamientos, copias y fundidos; con más núcleos, uno solo frenaría.

**Workers que duran.** El controlador es dueño de los workers. El pool de codificación los
conserva entre conversiones, con el código ya optimizado por el compilador JIT, y siempre hay
un worker de decodificación arrancado esperando; tras una conversión limpia vuelve a la reserva
y atiende la siguiente con el JIT caliente (si algo falla o se cancela, se termina y se arranca
otro). Hay un worker de codificación por núcleo: la decodificación nativa corre en hilos
del navegador y ocupa una fracción de núcleo (en 2 núcleos, 2 codificadores en vez de 1
aceleran la conversión un 13 %). Al cargar la página se arrancan uno de decodificación y dos
de codificación, y tras cada conversión se prepara el siguiente de decodificación; ambas cosas
en momentos libres del navegador, para no competir con la interfaz en equipos de pocos
núcleos. Cancelar detiene al instante los workers prestados que siguen ocupados. Tras un
minuto sin conversiones se liberan los libres para devolver memoria.

**Lectura anticipada.** Leer un tramo de un `File` tarda milisegundos (7–19 ms por 4 MiB en
Chromium) y, en serie, el decodificador se queda sin paquetes mientras tanto. El demultiplexor
MP4 pide el tramo siguiente al entregar cada lote, y el lector de WebM la ventana siguiente al
cargar una (también cuando una lectura cruza el final de la ventana: se une con la anticipada).
Las primeras lecturas son pequeñas (256 KiB en MP4; en WebM, lotes de 16 KiB que doblan hasta
256 KiB) para empezar a decodificar enseguida: antes, el primer lote WebM eran 16 s de Opus.

**Bucle de ruido con las pasadas justas.** El bucle de ruido (reparto de bits entre bandas) era
la mitad del tiempo del codificador. Ahora hace las mismas comprobaciones con muchas menos
evaluaciones (cuantizar todo el gránulo y contar sus bits):

- cada búsqueda del paso global arranca donde probablemente está la respuesta: en la primera
  vuelta, en el paso de la primera vuelta del gránulo anterior; en las siguientes, en el paso
  anterior más lo que encarece la amplificación (2·(1 + scalefac_scale) pasos por la fracción
  de líneas amplificadas). Así casi siempre bastan dos evaluaciones: el paso que cabe y el
  inmediatamente más fino, que no cabe;
- el resultado del último paso que cabe se guarda al evaluarlo, en vez de volver a cuantizar y
  contar al terminar la búsqueda;
- el bucle externo para tras 3 vueltas sin mejora (antes 4), o tras una sola si la vuelta deja
  4 o más bandas con ruido audible de más que la mejor: la amplificación ya se alejó.

Las dos primeras cosas no cambian el resultado (salvo en algún gránulo raro en que el costo no
crece de forma monótona con el paso); la tercera sí, y se validó midiendo la calidad antes de
adoptarla (ver «Menos pasadas en el bucle de ruido» en Rendimiento). Un dato pesó en la
decisión: medido con un modelo de enmascaramiento independiente del del codificador, las vueltas
tardías no mejoran el sonido: con paciencia ilimitada el bucle reduce sus propias bandas
«audibles» entre un 18 y un 25 %, pero el NMR empeora 1 dB a 64 kbps.

**Modo rápido opcional.** El ajuste «Codificación: rápida» deja el bucle de ruido en una sola
vuelta: busca el paso global más fino que cabe y no amplifica bandas. Codifica unas 1.4 veces
más deprisa que el modo estándar y, con el medidor de NMR del proyecto, el ruido no empeora en
la media (128 kbps: +1.53 → +1.26 dB), aunque sí en algunos sonidos (la voz sintética a 64 kbps,
+0.8 dB). No es el modo por defecto porque falta confirmarlo con escucha a ciegas.

**Entrada saneada.** El codificador no se fía del PCM que recibe: un decodificador defectuoso o
un PCM en coma flotante corrupto pueden traer NaN, infinitos o magnitudes absurdas, y un solo
NaN contamina el estado del banco de filtros y del modelo psicoacústico. Al entrar cada segmento,
NaN pasa a 0 y lo que se sale de ±2 (+6 dBFS, infinitos incluidos) se recorta (`pcm-guard.js`,
y `guard.h` con SIMD en WebAssembly). +6 dBFS queda por encima de cualquier señal legítima y
dentro de lo que reproducen los decodificadores de MP3 reales; como todo reproductor recorta a ±1
al pasar a enteros, una entrada fuera de rango suena igual que reproducida tal cual. Con entradas
normales no cambia nada: el MP3 sale idéntico byte a byte.

### El codificador MP3 (`js/codec/mp3/`)

Cadena por frame: detección de ataques y plan de ventanas → banco polifásico → MDCT híbrida
→ paso bajo → modelo psicoacústico → decisión M/S → reparto de bits por entropía perceptual
→ bucle de ruido (factores de escala + paso global) → Huffman → depósito de bits.

| Módulo | Qué hace |
| --- | --- |
| `attack-detector.js` | Detecta transitorios: energía de la primera diferencia en subbloques de 2 ms, ataque si supera en 10 dB a los cuatro anteriores. |
| `block-planner.js` | Elige ventana larga, de inicio, corta o de parada. Solo mira los gránulos g−2 a g+2, así que los workers coinciden en las fronteras. |
| `polyphase-filterbank.js` | Banco de 32 subbandas; matrizado plegado a una DCT-III de 32 puntos. |
| `dct32.generated.js` | Esa DCT-III en línea recta (80 multiplicaciones, sin bucles), generada por `tools/generate-dct32.mjs`. |
| `fast-dct.js` | DCT-III recursiva de Lee: la referencia de la que sale el código generado y contra la que se prueba. |
| `mdct.js` | MDCT larga plegada a DCT-IV de 18 puntos, resuelta con una FFT de 9 puntos (ventanas normal, inicio y parada), y MDCT corta 3 × 12 escrita en el orden del flujo. |
| `lowpass.js` | Paso bajo por bitrate (17 kHz a 128 kbps, 11 kHz a 64 kbps), con transición en coseno alzado. |
| `psychoacoustic-model.js` | Umbral de enmascaramiento por banda: tonalidad por máximos locales, dispersión de Schroeder en Bark, umbral absoluto de audición y control de pre-eco. |
| `stereo-coding.js` | M/S cuando E_M·E_S < E_L·E_R; en M/S cada banda admite el menor de los dos umbrales. |
| `bit-allocator.js` | Bits por gránulo y canal según la entropía perceptual y el estado del depósito. |
| `noise-allocator.js` | Bucle de ruido: sube el factor de escala de las bandas con ruido audible y busca el paso global que cabe en el presupuesto, empezando por el paso previsto y sin recalcular el que cabe. Para tras 3 vueltas sin mejora o si diverge. Solo recorre el espectro que el paso bajo deja activo. |
| `quantizer.js` | Núcleos de cuantización y medida de ruido con \|xr\|^(3/4) precalculado y tablas de factores de escala. |
| `scalefactors.js` | Elección de `scalefac_compress` y escritura de los factores (largos y cortos). |
| `huffman-coder.js` | Regiones, elección de tablas, conteo y escritura con conteo exacto al bit. Las tablas candidatas van empaquetadas por pares (una consulta suma dos) y el máximo de cada región sale de los máximos por banda. |
| `frame-assembler.js` | Depósito de bits (`main_data_begin`) con cola circular de frames. |
| `pcm-guard.js` | Saneado de la entrada: NaN a 0 y recorte a ±2. Escanea de ocho en ocho mirando un solo bit del exponente, así que con PCM normal cuesta ~0.7 ns por muestra. |
| `mp3-encoder.js` | Fachada: orquesta la cadena, relleno CBR exacto y segmentos con contexto (`encodeSegment`, la misma operación que exporta el módulo WebAssembly). |
| `wasm/wasm-mp3-encoder.js` | Enlace con el módulo WebAssembly: compila, reserva la memoria del módulo y codifica un segmento por llamada. |

Las tablas (Huffman B.7, ventana B.3, bandas B.8 largas y cortas, `slen`) son datos normativos
de ISO/IEC 11172-3, verificados contra implementaciones de referencia.

### Calidad medida

Comparación con una medida objetiva aproximada: relación ruido-máscara (NMR) con un modelo
de Johnston independiente del del codificador, y pre-eco antes de chasquidos. En la NMR,
menos es mejor. Se compara la versión anterior (v1, sin modelo psicoacústico ni bloques
cortos), la actual (v2), LAME y Shine:

| 64 kbps | v1 | v2 | LAME | Shine |
| --- | --- | --- | --- | --- |
| Batería (NMR) | −2.4 dB | −9.6 dB | −5.6 dB | +2.7 dB |
| Voz sintética (NMR) | +6.0 dB | +4.0 dB | +3.0 dB | +11.1 dB |
| Orquesta (NMR) | +8.1 dB | +8.4 dB | +10.7 dB | +17.5 dB |
| Pre-eco en chasquidos | +3.8 dB | −9.5 dB | −8.2 dB | +15.7 dB |

A 128 kbps el pre-eco baja de −0.6 dB (v1) a −11.4 dB (v2); LAME queda en −7.5 dB. En sonidos
tonales sostenidos la v2 queda a ±0.5 dB de la v1. Es una medida automática: orienta, pero no
sustituye una prueba de escucha.

Los cambios del codificador se validan ahora con `tools/quality/` sobre un corpus de diez
grabaciones reales con licencia libre (vals, piano, voz leída, cuerdas, pop con voz, celesta,
electrónica, batería y bajo, trompeta, caja) y las cuatro señales sintéticas, con una regla fijada
antes de comparar: a cada bitrate la media no puede empeorar, ningún elemento más de 0.15 dB y
las tramas perturbadas no más de 0.5 puntos.

## Rendimiento

Optimizado midiendo, no a ojo: perfil de muestreo de V8 para encontrar los puntos calientes,
comparaciones intercaladas en varias rondas (el ruido de medida ronda el ±10 %, así que se dan
medianas) y, para cada cambio, la comprobación de que la salida no empeora.

### Menos pasadas en el bucle de ruido

**Dónde estaban las pasadas.** Contando en el codificador JavaScript sobre el corpus de
`tools/quality/` (212 s de audio): cada gránulo y canal hacía 5.4–6.4 vueltas del bucle externo y
21–22 evaluaciones (cuantizar y contar bits). Pero en el 75 % de los gránulos a 64 kbps, y en el
38 % a 128, la mejor vuelta era la primera: las demás solo confirmaban la paciencia de 4. Y cada
búsqueda del paso empezaba en el paso anterior, cuando tras amplificar la respuesta es casi
siempre 1 o 2 pasos más gruesa.

**Variantes medidas.** Con el mismo corpus a 64 y 128 kbps (trabajo = evaluaciones + medidas de
ruido, respecto al original; ΔNMR medio y del elemento que más empeora; menos es mejor):

| Variante | Trabajo 64 / 128 kbps | ΔNMR medio | Peor elemento |
| --- | --- | --- | --- |
| Arranque previsto + guardar el paso que cabe | 71 / 79 % | 0.000 dB | 0.000 dB |
| … + paciencia 3 | 59 / 66 % | −0.01 / −0.03 dB | +0.10 / +0.05 dB |
| … + paciencia 2 | 45 / 50 % | −0.04 / −0.07 dB | +0.24 / +0.27 dB (no pasa) |
| … + paciencia 3 y parada por divergencia (**elegida**) | 56 / 59 % | −0.05 / −0.05 dB | +0.10 / +0.07 dB |
| Amplificar 2 o 3 pasos de una vez | 71–80 / 69–71 % | +0.02 a +0.08 dB | hasta +0.51 dB (no pasa) |
| Paciencia ilimitada | 195 / 135 % | +1.00 / +0.17 dB | +2.60 dB |

**Validación de la elegida**, con la regla fijada de antemano (ver «Calidad medida»):

| | Trabajo | ΔNMR medio | Peor elemento | ΔRDF |
| --- | --- | --- | --- | --- |
| 44.1 kHz estéreo, 64 / 96 / 128 / 160 kbps | 56 / 57 / 59 / 66 % | −0.05 / −0.03 / −0.05 / −0.09 dB | ≤ +0.10 dB | ≤ +0.11 |
| 44.1 kHz estéreo, 192 / 256 / 320 kbps | 74 / 81 / 82 % | −0.07 / −0.04 / −0.07 dB | ≤ +0.02 dB | ≤ −0.04 |
| 48 kHz, 128 / 192 kbps | 58 / 74 % | −0.04 / −0.05 dB | ≤ +0.08 dB | ≤ +0.06 |
| 32 kHz, 64 / 128 kbps | 57 / 66 % | −0.02 / −0.07 dB | ≤ +0.05 dB | ≤ +0.04 |
| Mono, 64 / 96 kbps | 60 / 77 % | −0.03 / −0.01 dB | ≤ +0.01 dB | ≤ −0.04 |

Con la aplicación real a 192 kbps (el bitrate por omisión), 3 minutos de música: el NMR pasa de
−6.87 a −7.03 dB desde AAC y de −4.78 a −4.87 dB desde Opus. La compilación de validación sigue
coincidiendo byte a byte con JavaScript.

**Velocidad del codificador** (tiempo de CPU, versiones alternadas en el mismo proceso):

| | Antes | Ahora |
| --- | --- | --- |
| WebAssembly, señales de prueba, 64 kbps | 342× tiempo real | 432× (1.27 veces) |
| WebAssembly, señales de prueba, 128 / 192 kbps | 303× / 284× | 361× / 340× (1.19–1.20 veces) |
| WebAssembly, 3 min de música, 128 kbps (44.1 / 48 kHz) | 271× / 262× | 344× / 319× (1.27 / 1.22 veces) |
| WebAssembly, 3 min de música, 192 kbps (44.1 / 48 kHz) | 313× / 286× | 347× / 319× (1.11 / 1.12 veces) |
| JavaScript, señales de prueba, 64 / 128 / 192 kbps | 111× / 94× / 86× | 136× / 108× / 100× |

**De punta a punta** (Chromium 158, 2 núcleos, medianas intercaladas): el CPU total de una
conversión baja un 2–10 % (por ejemplo, 3 min de música desde AAC a 192 kbps: de 1346 a
1247 ms de CPU y de 732 a 685 ms de pared). Es menos que la ganancia del codificador porque en 2
núcleos el codificador es algo menos de la mitad del CPU; el resto es decodificar (nativo) y
mover el audio.

### Sin esperas en el pipeline y un codificador más rápido

**Dónde se iba el tiempo.** Se midió la línea de tiempo de una conversión (marcas en todos los
hilos con el reloj común `performance.timeOrigin`), el CPU de cada hilo de Chromium
(`/proc/<pid>/task/*/schedstat`) y la ocupación de la máquina (`/proc/stat`). Con 2 núcleos, un
video de 64 s tenía algún núcleo parado el 16–18 % del tiempo y el worker de decodificación
gastaba ~120 ms de CPU en JavaScript, más que el propio decodificador AAC nativo (~90 ms):

- arranque y cola: con segmentos fijos de ~10 s, ~70 ms hasta que el primero llegaba a un
  codificador y 40–70 ms al final con uno solo trabajando;
- lectura en serie: el decodificador se quedaba sin paquetes durante cada lectura de 4 MiB
  (7–19 ms), y en WebM no se decodificaba nada hasta leer el primer lote (16 s de Opus);
- despertares: el bucle que alimenta al decodificador despertaba por cada paquete, con un
  `setTimeout`/`clearTimeout` en cada espera (miles por conversión);
- copias: el PCM se copiaba tres veces dentro del worker antes de viajar al codificador;
- en paralelo, decodificar y codificar se turnaban: el primer tramo no se entregaba hasta
  terminar (165 ms sin PCM con Opus) y no empezaban tramos nuevos con los codificadores
  atrasados;
- JIT en frío: el worker de decodificación era de un solo uso.

**Qué se cambió.** Calendario de segmentos (pequeños en los extremos, ver «Segmentos pequeños en
los extremos»), escritura directa del PCM en los segmentos, lectura anticipada con primeras
lecturas pequeñas, espera con histéresis en la cola del decodificador (se rellena de 16 a 48
paquetes de una vez) y un solo temporizador de seguridad, entrega del primer tramo mientras se
decodifica, reutilización del worker de decodificación y un decodificador cada 2 núcleos
también con Opus. En el codificador WebAssembly, la búsqueda de picos tonales con SIMD
(1.08–1.14 veces más rápido todo el codificador). Probado y descartado por no medir ganancia:
cuantizar todo el espectro de una vez, polinomios más baratos para log/exp (se quedan por más
simples, con error < 10⁻¹¹), la conversión a entero sin saturación, dos decodificadores AAC en
2 núcleos y parar la animación del matraz (ahorra 8 ms de CPU por conversión, dentro del ruido).

**De punta a punta** (Chromium 158, 2 núcleos, 64 s a 128 kbps, segunda conversión, medianas de
13 rondas intercalando las dos versiones en el mismo navegador):

| Archivo | Antes | Después | CPU de toda la conversión |
| --- | --- | --- | --- |
| Video MP4 con AAC | 344 ms (186×) | 272 ms (235×) | 573 → 499 ms |
| Video WebM con Opus | 432 ms (148×) | 363 ms (176×) | 739 → 632 ms |
| Audio M4A con AAC | 311 ms (206×) | 233 ms (275×) | 508 → 406 ms |

La ocupación de la máquina sube del 81–84 % al 84–90 %, y el worker de decodificación baja de
~120 a ~65 ms de CPU. Con AAC, de los ~460 ms de CPU que quedan, ~225 son del codificador,
~80 del decodificador nativo, ~65 del worker de decodificación y ~70 de la interfaz y el
navegador; con Opus el decodificador nativo sube a ~230 ms. Lo que más queda es CPU, no
esperas.

**Codificador solo** (Node 22, tiempo de CPU, 32 s de señales de prueba): 305–383× el tiempo
real a 128 kbps (4.1 veces JavaScript), 337–365× a 64 kbps y 504–550× en modo rápido.

**Coste en calidad.** Un video de 64 s pasa de 6 a 16 segmentos y cada corte reinicia el
depósito de bits: el NMR medido empeora 0.05 dB con el AAC y 0.07 dB con el Opus (la
diferencia entre el modo estándar y el rápido es de 0.3 dB). El codificador en sí no cambia la
calidad: a 128 kbps da exactamente los mismos bytes que antes y a 64 kbps el mismo NMR.

### WebAssembly, decodificación en paralelo y PCM fuera del hilo principal

**Codificador solo** (Node 22, tiempo de CPU, versiones alternadas en el mismo proceso, 32 s de
señales de prueba en estéreo a 44.1 kHz):

| | JavaScript | WebAssembly con SIMD |
| --- | --- | --- |
| 128 kbps | 74–86× tiempo real | 274–324× (3.7 veces más) |
| 64 kbps | 90–100× | 313–340× (3.5 veces más) |
| 128 kbps, modo rápido | 120–151× | 446–541× |

Antes de pasar a WebAssembly se aplicaron cuatro mejoras que no cambian ni un byte del MP3
(|xr|^¾ sin ramas, bandas que cuantizan a cero sin recorrerlas, una escritura por código Huffman
con sus signos, modelo psicoacústico y MDCT solo hasta el paso bajo): entre un 5 % y un 13 % más
en JavaScript, comprobado byte a byte en 8 configuraciones.

**Decodificación** (Chromium 158, 2 núcleos, 64 s, sin codificar): AAC de 232 a 158 ms con 2
decodificadores y a 127 ms con 4; Opus de 388 a 260 ms y a 208 ms.

**De punta a punta** (Chromium 158, 2 núcleos, video de 64 s a 128 kbps, segunda conversión,
medianas de 3 rondas intercaladas):

| Video | Antes de esta ronda | Ahora | Modo rápido |
| --- | --- | --- | --- |
| MP4 con AAC | 1023 ms (63×) | 420 ms (152×) | 370 ms (173×) |
| WebM con Opus | 1194 ms (54×) | 515 ms (124×) | 469 ms (136×) |

En 2 núcleos la decodificación ya pesa tanto como la codificación, por eso el modo rápido
aporta poco aquí; con más núcleos se reparten las dos y la ganancia crece. (La máquina varía de
una sesión a otra: en la última ronda, esta misma versión medía 344 y 432 ms.) Las secciones
siguientes describen rondas anteriores, medidas en otra máquina.

**Codificador.** Un primer grupo de cambios no altera ni un byte del MP3 (salida idéntica en 42
combinaciones de señal, frecuencia, bitrate y canales):

- la DCT-III de 32 puntos del banco polifásico pasa a código en línea recta, generado a partir
  de la misma recursión;
- el bucle de cuantización no recorre la parte del espectro que el paso bajo dejó a cero, ni
  calcula allí |xr|^(3/4);
- el máximo de cada región Huffman sale de los máximos por banda en vez de recorrer las líneas;
- las tablas candidatas se cuentan empaquetadas por pares;
- se reutilizan cálculos repetidos (energías por línea en el modelo psicoacústico, energías por
  subbloque en el detector de ataques) y se evitan vistas temporales al ensamblar frames.

La MDCT se resolvió además con una FFT de 9 puntos (unas 110 multiplicaciones en vez de 324
por subbanda): cambia el redondeo, pero la NMR medida es idéntica hasta el segundo decimal en
todas las señales de prueba a 64 y 128 kbps, igual que el pre-eco.

| Codificador solo | Antes | Ahora |
| --- | --- | --- |
| Node, 128 kbps (por núcleo) | ~81× tiempo real | ~114× |
| Node, 64 kbps | ~72× | ~127× |
| Chrome, 128 kbps | 72–74× | 88–96× |

**Lectura del archivo.** Era el verdadero cuello de botella en el navegador: en un MP4
progresivo el audio va intercalado con el video en trozos de pocas muestras y cada trozo se
leía por separado. En Chrome cada lectura de un `File` es una llamada asíncrona de ~1 ms, así
que lo caro es el número de llamadas, no los bytes. Ahora:

- `media/mp4/read-plan.js` planifica las lecturas con la tabla de muestras: une dos trozos si
  el hueco de video intermedio no pasa de 512 KiB (leerlo cuesta menos que otra llamada) y cada
  lectura abarca como mucho 4 MiB;
- `media/read-ahead-reader.js` sirve las lecturas pequeñas (cabeceras, `moof`) desde una ventana
  de 64 KiB.

En un video de 60 s las lecturas bajan de 1507 a 4 y el demultiplexado en Chrome, de ~1350 ms a
~25 ms. Antes la lectura, que es en serie, limitaba todo el proceso a unas 40 veces el tiempo
real, hubiera los workers que hubiera.

**Remuestreo.** En estéreo ambos canales comparten cada coeficiente del filtro en la misma
pasada: salida idéntica bit a bit y de ~95× a 125–180× tiempo real por núcleo. Además ya no
corre en serie en el worker de decodificación: se reparte entre los workers de codificación
(ver «El remuestreo también va en paralelo»), así que deja de poner un techo al proceso.

**De punta a punta.** Medido dentro de la página con `performance.now()`, desde el evento
`change` del selector de archivos hasta que el panel de resultado deja de estar oculto. Chrome,
máquina de pruebas de un solo núcleo, 128 kbps, medianas de 3 rondas, comparando la versión
anterior a estas optimizaciones con la actual:

| Escenario | Antes | Ahora |
| --- | --- | --- |
| MP4 de 12 s, primera conversión al abrir la página | 1135 ms | 569 ms |
| MP4 de 12 s, segunda conversión | 1128 ms | 315 ms |
| Video de 60 s, primera conversión | 3500 ms (17× tiempo real) | 1317 ms (46×) |
| Video de 60 s, segunda conversión | 3473 ms (17×) | 981 ms (61×) |
| Video de 60 s pasando de 48 a 44.1 kHz | 4623 ms (13×) | 1626 ms (37×) |
| MP4 de 12 s con audio MP3 | 899 ms (recodificaba) | 26 ms (copia) |

La segunda conversión es más rápida que la primera porque los workers que duran conservan el
código ya optimizado por el JIT; antes cada conversión empezaba con workers nuevos y en frío.
En esta máquina todo comparte un núcleo; con varios, la lectura, la decodificación y la
codificación se solapan y el remuestreo se reparte, así que la ganancia debería ser mayor.

Nota de método: medir desde fuera con la espera de visibilidad de Playwright añade hasta
0.5 s por su intervalo de sondeo, así que esas medidas se descartaron.

## Transcripción

Tras convertir, el MP3 se puede transcribir en el mismo panel, con el texto en vivo, marcas de
tiempo opcionales y descarga en `.txt`.

**Cómo funciona.** Usa el reconocimiento de voz del propio navegador en modo local
(`processLocally = true`). El audio no sale del equipo; si el navegador solo ofrece
reconocimiento en la nube, la función se desactiva en lugar de enviar el audio a un servidor.
La primera vez, el navegador descarga el paquete del idioma (`SpeechRecognition.install`).

El reconocedor solo acepta pistas en vivo. Por eso el MP3 se reproduce en tiempo real con un
elemento de audio cuya salida Web Audio lleva a un `MediaStreamAudioDestinationNode`, y esa
pista se pasa a `start(pista)`; si se pide, también suena por los altavoces. El elemento
decodifica a trozos sobre la marcha, así que la memoria no depende de la duración (decodificar
el MP3 entero costaba 1.3 GB por hora de audio y, en 21 minutos, 3 s de espera antes de empezar).
El elemento lo crea `main.js` y llega inyectado, como el contexto de audio: fuera de `ui/` nadie
toca el DOM. Cuando el motor cierra la sesión tras un silencio, se reabre sobre la misma pista.
Los fragmentos llevan la posición de reproducción como marca de tiempo aproximada, y las pausas
largas abren párrafo.

**Por qué no un modelo propio.** Un Whisper sobre WebGPU iría más rápido que el tiempo real,
pero obligaría a cada usuario a descargar decenas o cientos de MB de pesos y a mantener un
motor de inferencia completo, cuando el navegador ya trae un modelo local. Siguiendo la regla de
priorizar las APIs nativas, queda como alternativa si la velocidad llega a ser el límite.

**Requisitos y límites.**

- Funciona en navegadores con reconocimiento local, como Chrome y Edge recientes; en Edge el
  español figura entre los idiomas locales. En los demás la sección explica que no está disponible.
- Va al ritmo de la reproducción: un audio de cinco minutos tarda cinco minutos.
- Las marcas de tiempo son aproximadas. Puntuación y mayúsculas dependen del motor del navegador.

## Robustez y recursos

### Archivos largos de audio, por partes

Antes, todo lo que no fuera MP4 o WebM (un WAV, un MP3, un FLAC, un MOV con PCM…) pasaba por
`decodeAudioData`, que carga el archivo entero y lo decodifica de una vez en el hilo principal.
Ahora el worker lo lee por partes (ver «Lectores propios» en Decisiones técnicas). Memoria
máxima de la pestaña (con sus workers) y tiempo total con 63 minutos de música, 2 núcleos,
Chromium:

| Archivo de 63 min | Antes | Ahora |
| --- | --- | --- |
| WAV, 16 bits (667 MB) | 3649 MB, 12,9 s | 336 MB, 13,0 s |
| MOV con PCM (667 MB) | la pestaña se cerraba (5,7 GB) | 336 MB, 14,0 s |
| MP3 a 128 kbps (61 MB), pidiendo 128 kbps | 2951 MB, 18,6 s | 239 MB, 0,7 s (copia directa) |
| El mismo MP3, pidiendo 96 kbps | (como arriba) | 290 MB, 13,7 s |
| FLAC (530 MB) | 3201 MB, 19,6 s | 324 MB, 16,1 s |
| Opus en Ogg (47 MB) | 3071 MB, 28,6 s | 287 MB, 20,9 s |
| AAC en ADTS (60 MB) | 4745 MB, 18,1 s | 291 MB, 12,7 s |

La memoria ya no depende de la duración (con 21 minutos de WAV: 1310 MB antes, 285 MB ahora) y
el tiempo queda igual o mejor: lo que manda es la codificación, repartida entre los workers. El
Opus, además, se codifica a 48 kHz sin remuestrear (Web Audio lo pasaba a 44,1). El MP3 que sale
es el mismo que antes: entre el de Web Audio y el del lector propio hay más de 54 dB de SNR, con
la misma duración y el mismo alineamiento; los de MP4 y WebM salen idénticos byte a byte.

Quedaba lo que aún pasaba por Web Audio: el ADPCM, que Chromium ni siquiera decodifica, y todo
lo demás en un navegador sin WebCodecs. Medido igual, con el mismo audio de 63 minutos, en otra
sesión de la misma máquina (en ella, el WAV con PCM: 331 MB y 9,9 s):

| Archivo de 63 min | Antes | Ahora |
| --- | --- | --- |
| WAV con ADPCM IMA (168 MB) | no se convertía (Chromium no lo decodifica) | 279 MB, 9,2 s |
| WAV con ADPCM de Microsoft (169 MB) | no se convertía | 283 MB, 9,8 s |
| MP3 a 128 kbps (61 MB), pidiendo 96, sin WebCodecs | 2966 MB, 15,7 s | 292 MB, 13,4 s |
| El mismo MP3, pidiendo 128, sin WebCodecs | 2959 MB, 16,2 s (se recodificaba) | 274 MB, 0,5 s (copia directa) |
| AAC en ADTS (60 MB), sin WebCodecs | 4750 MB, 17,4 s | 294 MB, 16,6 s |

### Auditoría de fallos y recursos

Revisión anterior: una auditoría en busca de fallos, fugas y recursos desaprovechados. Se probaron
entradas extremas en los dos motores, fuzzing del segmentador y de los decodificadores,
archivos raros o dañados, conversiones y cancelaciones en serie, y la memoria con audios largos.
Lo que apareció y cómo quedó:

| Hallazgo | Antes | Ahora |
| --- | --- | --- |
| NaN o infinitos en el PCM (decodificador defectuoso, PCM en coma flotante corrupto) | Un NaN suelto estropeaba unos 2 frames; uno cada 997 muestras dejaba mudo el 95 % del MP3, y un infinito cada 1501, la mitad | Saneado al entrar al codificador: ningún frame mudo y la forma de onda se conserva (correlación de 0.97 a 0.99 con la señal limpia) |
| Magnitudes enormes | Desde ~10⁶, un MP3 roto o mudo; ya a +30 dBFS, uno que FFmpeg reproduce mal (un seno salía con menos de la mitad de su nivel) | Recortadas a +6 dBFS: suenan como la entrada recortada que daría cualquier reproductor |
| La transcripción decodificaba el MP3 entero a un `AudioBuffer` | Con 21 min de audio, +406 MB en la pestaña y 3 s de espera antes de empezar | Reproducción en streaming con un elemento de audio: la memoria no sube y empieza en ~5 ms |
| Las partes MP3 se quedaban en la página hasta el final | 63 min a 320 kbps (144 MB de MP3): pico del renderer de 459–486 MB | Plegadas en Blobs cada 8 MiB: pico de 294 MB, el mismo que con 21 min |
| Un segmento que faltara (riesgo latente, no observado) | El hueco habría acabado como el texto «undefined» dentro del MP3 | Se comprueba que estén todos y, si no, la conversión falla con un error claro |

El saneado no se nota en la velocidad: en WebAssembly son cuatro instrucciones SIMD por cada
cuatro muestras, dentro del ruido de medida; en JavaScript, ~0.5 ms por segmento de 256 frames
estéreo (un 1 % de lo que tarda en codificarlo). Con entradas normales nada cambia: cinco
conversiones (21 min de AAC, Opus, PCM —entonces por Web Audio—, copia de MP3 y 96 kHz
remuestreado a 48) salían idénticas byte a byte a las de antes, también con el motor JavaScript.

Lo que se revisó y estaba bien:

- **Segmentador:** 400 pruebas al azar (remuestreo de 16 a 44.1 kHz incluido, bloques vacíos,
  escrituras directas y copias mezcladas, planos reciclados llenos de NaN): 1457 segmentos
  exactos.
- **Decodificadores:** 120 pruebas con contrapresión intermitente, caída a la decodificación de
  corrido, errores inyectados y recorte de Opus: sin fallos ni bloqueos.
- **Fugas:** 18 conversiones seguidas de 6 tipos: el montículo de la página se queda en ~2 MB,
  con 3 workers y 23 hilos; tras un minuto sin uso quedan 0 workers.
- **Cancelar:** 30 cancelaciones a destiempo con 8 núcleos simulados vuelven siempre al inicio, y
  la conversión siguiente sale bien.
- **Archivos raros o dañados:** se convierten los truncados (con y sin índice al final),
  fragmentados, FLAC, Opus en MP4, Vorbis, PCM en MOV, 7.1, 22 y 96 kHz, 0.13 s y silencio, y
  FFmpeg decodifica los 16 MP3 sin un error; AC-3, basura, vacío, sin audio y un HE-AAC dañado
  dan un mensaje claro.
- **Canales entre workers:** los `MessagePort` prestados se cierran en todos los caminos (al
  terminar los cierra el repartidor; en la copia y el respaldo, el aviso `disconnect` del pool; si
  algo falla, se termina el worker de decodificación).

## Verificación

- `node --test "tests/**/*.test.mjs"` ejecuta 109 pruebas (Node 22, sin dependencias):
  - el codificador en WebAssembly: la compilación de validación coincide byte a byte con
    JavaScript en 6 configuraciones (frecuencias, canales, bitrates, estéreo y los dos
    esfuerzos); la de producción da los mismos tamaños de frame, ventanas válidas, decodifica
    sin errores en ffmpeg y queda a menos de 0.5 dB de SNR de JavaScript; sus segmentos
    encajan con los de JavaScript en un mismo flujo; y con NaN, infinitos y magnitudes enormes
    salpicados, JavaScript y la de validación siguen coincidiendo y la de producción sanea
    exactamente con la misma regla;
  - el saneado de la entrada (casos límite y 300 tramos al azar frente a la regla escrita
    aparte) y que un NaN o un infinito sueltos ya no silencian ningún frame;
  - la decodificación en paralelo con decodificadores simulados: idéntica a la de corrido, con
    pre-skip como Opus, entregando el primer tramo antes de que termine, fundido en la frontera,
    y retomar de corrido sin huecos cuando el decodificador no da una salida por paquete; el
    calentamiento, el plan por códec y el repartidor por MessagePort;
  - la DCT rápida, las tablas Huffman y el escritor de bits;
  - el bucle de ruido en 120 gránulos aleatorios, largos y cortos: el paso elegido cabe en el
    presupuesto y el inmediatamente más fino no, y los valores, los bits y los campos Huffman
    guardados son exactamente los de cuantizar de nuevo con ese paso y esos factores;
  - las optimizaciones: la DCT-32 generada es idéntica bit a bit a la recursiva, la DCT-IV por
    FFT coincide con la definición, y contar bits con máximos por banda da exactamente lo mismo
    que recorrer las líneas (300 espectros);
  - el paso bajo, el modelo psicoacústico y el reparto de bits;
  - la validez del flujo: tamaños, relleno, `main_data_begin` y secuencia de ventanas;
  - que los transitorios usan bloques cortos y un tono estable no;
  - que codificar por segmentos da los mismos frames y ventanas que hacerlo de corrido;
  - el remuestreador (calidad, y que calcular por tramos sueltos da exactamente lo mismo que de
    una vez), la mezcla de canales y el segmentador con contexto, también con remuestreo: las
    salidas de cada segmento, calculadas como en su worker, coinciden bit a bit con las de la
    señal entera; con segmentos de tamaño variable cada uno trae su tramo exacto, y escribir
    directamente en el segmento da lo mismo que copiar, con bloques de cualquier tamaño;
  - el calendario de segmentos: arranque que dobla, crucero y cierre que no crece;
  - el pool de codificación duradero (reutiliza workers, cancelar solo detiene los ocupados,
    liberar termina los libres, presta y recupera sus workers) y la reserva de workers, que
    también reutiliza uno devuelto;
  - el colector de partes MP3: con llegadas desordenadas junta los bytes en orden, lo que queda
    en el montículo es solo lo que espera turno más menos de un pliegue, y detecta partes que
    faltan o se repiten;
  - los demultiplexores contra ffprobe, el plan de lecturas (con la primera lectura pequeña), el
    lector con lectura previa y el lector secuencial con lectura anticipada, que no vuelve a
    pedir ningún tramo aunque una lectura cruce el final de la ventana;
  - la cabecera de frame MP3 (con su tamaño) y cuándo se puede copiar un MP3 de origen;
  - el PCM: la conversión de cada codificación (enteros de 8 a 32 bits en los dos órdenes,
    flotantes, A-law y μ-law con sus valores extremos, relleno dentro del frame); WAV con RIFF,
    RIFX, RF64, extensible, los datos antes que el formato, fragmentos impares, datos truncados o sin
    cerrar y códecs que no son PCM; AIFF y AIFF-C con `sowt`, flotante, μ-law, `COMM` detrás de
    los datos y frecuencias de 80 bits; la lectura por bloques de frames completos; la
    conversión por tandas acotadas con contrapresión; y, con ffmpeg, PCM en MOV (`sowt`, `twos`,
    `in24`, `fl32`, `lpcm` de 6 canales a 96 kHz, μ-law), MP4 (`ipcm`, `fpcm`) y Matroska
    idéntico muestra a muestra al de FFmpeg (y el de 24 bits que FFmpeg 6 escribe mal, bien);
  - los flujos sin contenedor y Ogg, contra ffprobe paquete a paquete: MP3 con ID3 e Info o
    Xing (bitrate variable), con basura en medio y una etiqueta ID3v1 al final; AAC en ADTS;
    FLAC (también tras una etiqueta ID3 y con un frame dañado); Opus y Vorbis con sus
    `description`, la duración de cada paquete Opus y una página con el CRC roto;
  - la sesión de reconocimiento con un reconocedor simulado: modo local obligatorio,
    reapertura, errores y bucles; la pista de reproducción con un elemento multimedia simulado
    (margen antes de sonar, fin, fallos al leer o reproducir y que lo libera todo: pista, nodo,
    elemento y URL); y el controlador de punta a punta, también cuando el audio no se puede
    preparar;
  - el ADPCM (Microsoft, IMA de 2 a 5 bits e `ima4`), idéntico muestra a muestra al de FFmpeg en
    WAV, AIFF-C, MOV y Matroska codificados por él y en bloques al azar (de Microsoft con 1, 2,
    3, 4 y 6 canales; IMA de varios canales frente a la misma señal en mono y estéreo;
    coeficientes propios; un bloque dañado), la geometría de cada formato y los archivos
    truncados;
  - el recorte exacto: la lista de ediciones de MP4 (AAC, Opus, la pista de audio de un video,
    un MP4 fragmentado y uno sin ediciones), el `CodecDelay` y el `DiscardPadding` de Matroska,
    la posición de gránulo final de Ogg y la extensión de LAME (también que con otro codificador
    no se recorta), con los mismos totales que FFmpeg;
  - el Ogg encadenado (Opus estéreo, Vorbis mono a 44,1 kHz y Opus a 24 kHz) paquete a paquete
    como ffprobe, con la duración total y el total de cada pista; un Ogg pegado consigo mismo,
    una pista de video en medio que se salta y una de Speex que se rechaza; y, en el camino de
    codificación, el cambio de pista con otra frecuencia y otros canales;
  - las posiciones de los altavoces (máscara de WAV, `CHAN` de AIFF y `chan` de MOV, con
    etiqueta, mapa de bits o lista de altavoces, frente a FFmpeg) y la mezcla según ellas; y el
    remuestreo en flujo, idéntico bit a bit al de la señal entera;
  - la copia de MP3: con qué bitrate se decide (cabecera, tabla de MP4 o los primeros 30 s) y la
    cabecera Xing que se escribe para una copia variable, que este lector y FFmpeg leen con la
    duración exacta y cuya tabla coincide con su definición y con la de FFmpeg (±1);
  - qué se intenta con Web Audio y a qué frecuencia, y las cabeceras ADTS escritas al vuelo;
  - las reglas de arquitectura.

  Si hay `ffmpeg` instalado, además hace una ida y vuelta completa y un fuzzing de 24
  combinaciones (frecuencia, bitrate, canales, señales extremas) que sus dos decodificadores
  deben leer sin errores.
- Tipos: todo el JavaScript usa `// @ts-check` con JSDoc y pasa
  `tsc -p jsconfig.json && tsc -p js/workers/jsconfig.json` sin errores.
- De extremo a extremo en Chromium 158, con la aplicación real:
  - **Decodificación en paralelo** frente a la de corrido sobre los mismos archivos: AAC sin PNS
    idéntico bit a bit; Opus con una diferencia máxima de 3·10⁻⁵ y la misma longitud.
  - **Conversiones** de AAC y Opus con 1, 2, 4 y 8 núcleos simulados, en modo estándar y rápido:
    MP3 válidos que ffmpeg decodifica sin errores y con la duración esperada.
  - **Escenarios** tras los cambios de la última ronda: copia directa de MP3, remuestreo de 44.1
    a 48 kHz, Opus a mono, WAV por Web Audio, 5.1 a estéreo y dos cancelaciones seguidas antes
    de una conversión: todos válidos, sin errores en ffmpeg y con la duración esperada.
  - **Auditoría** (ver «Robustez y recursos»): 21 archivos raros o dañados, 18 conversiones
    seguidas, 30 cancelaciones a destiempo con 8 núcleos simulados, memoria con 21 y 63 minutos,
    y la transcripción con un reconocedor simulado que mide el nivel de la pista que recibe.
  - **Lectores propios:** 59 archivos (47 variantes de PCM en WAV, AIFF, MOV, MP4 y MKV, y MP3,
    AAC, FLAC, Opus y Vorbis) se convierten y su MP3 se compara con el original: correlación de
    0,999 o más, nivel a menos de 0,03 dB (los de 5.1, con la mezcla propia) y ninguno con
    errores en ffmpeg. 15 archivos dañados (truncados, con huecos, basura, WAV vacío, ADPCM):
    los legibles salen válidos y los demás dan un mensaje claro. 24 cancelaciones a destiempo y
    18 conversiones seguidas de los formatos nuevos sin fugas. Los 12 archivos MP4, WebM y MKV
    de las pruebas anteriores salen idénticos byte a byte a la versión anterior.
  - **Pendientes de la ronda 7:** 17 archivos nuevos (ADPCM en WAV, AIFF, MOV y MKV; MP3 dentro
    de un WAV; AAC; Opus en WebM y en Ogg; un MP3 de LAME; 4.0 en WAV, AIFF y MOV; un 5.1 en el
    orden de AAC con su `CHAN`, y un Ogg encadenado) se convierten bien: correlación de 0,9994 o
    más con el original, nivel a ~0 dB y ningún error en ffmpeg; el WMA da su aviso al instante
    y el AMR, en 0,4 s. El AAC de un MP4 fragmentado y el de un Matroska salen alineados a la
    muestra como el de un MP4 normal, también sin WebCodecs. Copias de MP3: uno variable dentro
    de MP4 o de Matroska sale con su cabecera escrita (ffprobe da la duración exacta y los
    frames son los del original), uno constante sale sin ella y uno de LAME, con la suya; uno
    variable de 84 kbps de media se copia pidiendo 96 y se recodifica pidiendo 64. Sin
    WebCodecs, MP3 y AAC por trozos y las copias salen idénticos byte a byte al camino con
    WebCodecs. 16 cancelaciones a destiempo (5 canceladas, 11 terminadas, la siguiente bien) y
    16 conversiones seguidas de estos formatos: el montículo se queda en 2,1 MB y los workers se
    liberan tras la inactividad.
  - **Regresión:** los 59 archivos de la ronda anterior salen idénticos byte a byte salvo 7,
    todos por los cambios de esta: dos copias de MP3 llevan ahora delante la cabecera Info del
    original; un MP3 de LAME recodificado y tres Opus pierden el relleno final, y el AAC de un
    MP4, sus 1024 muestras de retardo.
  - **Formato del README:** `npm run lint:md` (markdownlint, prosa a 100 columnas) sin avisos.
- De extremo a extremo en Chrome (rondas anteriores):
  - **Conversión:** 15 archivos (MP4 progresivo y fragmentado, MOV, M4A a 22 kHz y en 5.1, MP3
    dentro de MP4, Opus, Vorbis, AAC en MKV, WebM en vivo y WAV) decodifican en ffmpeg sin
    errores; el AC-3 informa de que el navegador no tiene decodificador para él.
  - **Ajustes:** el MP3 sale con el bitrate, los canales y la frecuencia elegidos (también
    cuando hay que remuestrear); cancelar a mitad y volver a convertir funciona.
  - **Copia directa:** desde MP4 y MKV la salida tiene exactamente los bytes de los frames
    originales; pedir otra frecuencia sí recodifica.
  - **Cancelar:** dos cancelaciones seguidas a mitad de un video devuelven la interfaz a su
    estado inicial, y la conversión siguiente (con remuestreo) sale válida.
  - **Transcripción:** probada con un reconocedor simulado, porque el entorno de pruebas no tiene
    red para bajar paquetes de idioma: descarga del idioma, reapertura, detener, copiar,
    descargar y el caso sin reconocimiento local.

## Limitaciones conocidas

- Lo que codifica es solo CBR, sin etiqueta ID3 ni cabecera Xing/LAME: los reproductores
  calculan la duración por el tamaño, que en CBR es exacta. (La cabecera solo se escribe al
  copiar un MP3 variable que no la traía.)
- Sin bloques mixtos, `preflag` ni reutilización de factores entre gránulos (`scfsi`): son
  ahorros de unos pocos bits por frame.
- Cada segmento se codifica por separado y su depósito de bits arranca vacío: un video de 64 s
  se corta en unos 16 segmentos y pierde unas centésimas de dB de NMR (0.05–0.07 dB medidos) a
  cambio de que los workers empiecen y terminen a la vez.
- WMA y AMR no tienen decodificador propio (portarlos sería mucho código para formatos en
  desuso): ningún navegador lee el WMA, y se avisa al momento; el AMR se convierte solo si el
  navegador lo decodifica, y Chromium no lo hace. AC-3 y E-AC-3 dependen igualmente del
  navegador, y la mayoría no los decodifica.
- Sin WebCodecs, el respaldo Web Audio va por trozos solo con MP3 y AAC-LC; lo demás (Opus,
  Vorbis, FLAC y los códecs que solo lee el navegador) se sigue decodificando entero, de una
  vez.
- No se recorta el retardo de HE-AAC (sin un codificador de HE-AAC en las pruebas no se pudo
  medir qué entrega el decodificador del navegador), ni lo que el archivo no dice: el retardo
  del AAC en ADTS, el relleno de Vorbis en Matroska y el del final de un MP4 fragmentado.
- Un Ogg que encadena pistas con el mismo número de serie (dos archivos idénticos pegados, por
  ejemplo) se convierte entero, pero su duración anunciada es solo la de la última.
- La copia de un MP3 que no dice su media (en Matroska, en un WAV o en un .mp3 sin cabecera) la
  estima con sus primeros 30 s: si el resto pesa mucho más, la media final puede superar la
  elegida (el panel lo dice).
- El saneado protege al codificador, pero no arregla el audio: los NaN se vuelven silencios de
  una muestra y los picos fuera de rango quedan recortados.
- Tras un minuto sin conversiones se liberan los workers; la conversión siguiente vuelve a pagar
  su arranque (~0.1–0.15 s por worker) y el JIT en frío.
- El demultiplexado va en serie, en un worker. La decodificación va en paralelo solo con AAC-LC
  y Opus; HE-AAC, MP3, Vorbis y FLAC se decodifican de corrido (el PCM y el ADPCM no lo
  necesitan: van al ritmo de la memoria).
- El remuestreo (solo cuando se pide otra frecuencia que la de origen, o en un Ogg encadenado
  con pistas de otra frecuencia) sigue en JavaScript, repartido entre los workers de
  codificación.
- El modo rápido no se ha comparado a ciegas con el estándar, ni el bucle de ruido con menos
  pasadas con el anterior: ambos se validaron con la medida objetiva de `tools/quality/`.
