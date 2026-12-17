// Interfaz exportada a JavaScript.
//
// Un módulo instanciado guarda un codificador (memoria estática) y dos regiones en su
// montículo, que reserva `mp3_reserve`: los planos de PCM de entrada (float32, uno por
// canal) y el búfer de salida. JavaScript escribe el PCM del segmento en los planos y
// llama a `mp3_encode_segment`, que lo codifica entero sin volver a JavaScript.
#include "common.h"
#include "encoder.h"
#include "guard.h"

using namespace mp3;

extern "C" unsigned char __heap_base;

/** `new` de colocación: construye en una memoria ya reservada (no hay biblioteca estándar). */
inline void* operator new(size_t, void* place) noexcept {
  return place;
}

/**
 * El codificador se construye en tiempo de ejecución sobre memoria a cero (.bss): si fuera
 * una variable global con sus valores iniciales, el módulo los llevaría escritos (~200 KB).
 */
alignas(16) static unsigned char encoderStorage[sizeof(Mp3Encoder)];
static Mp3Encoder* encoder = nullptr;
static bool configured = false;
static float* inputPlanes[MAX_CHANNELS] = {nullptr, nullptr};
static int inputCapacity = 0;
static uint8_t* outputBytes = nullptr;
static int outputCapacity = 0;

/** Hace crecer la memoria lineal hasta `end` bytes si hace falta. */
static bool ensureMemory(uintptr_t end) {
  const uintptr_t current = (uintptr_t)__builtin_wasm_memory_size(0) * 65536u;
  if (end <= current) return true;
  const uintptr_t pages = (end - current + 65535u) / 65536u;
  return __builtin_wasm_memory_grow(0, pages) != (size_t)-1;
}

/**
 * Configura el codificador. @returns 0, o negativo si la combinación no es válida.
 * @param joint 1 = estéreo conjunto (M/S adaptativo), 0 = estéreo
 * @param fast 1 = bucle de ruido de una vuelta
 */
EXPORT(mp3_configure) int32_t mp3_configure(int32_t sampleRate, int32_t channels, int32_t bitrateKbps, int32_t joint, int32_t fast) {
  if (encoder == nullptr) encoder = new (encoderStorage) Mp3Encoder();
  const int result = encoder->configure(sampleRate, channels, bitrateKbps, joint != 0, fast != 0);
  configured = result == 0;
  return result;
}

/**
 * Reserva los planos de entrada (`samplesPerChannel` muestras por canal) y la salida.
 * Puede hacer crecer la memoria: JavaScript debe rehacer sus vistas después.
 * @returns 0, o -1 si no hay memoria.
 */
EXPORT(mp3_reserve) int32_t mp3_reserve(int32_t samplesPerChannel, int32_t outputSize) {
  if (samplesPerChannel <= 0 || outputSize <= 0) return -1;
  uintptr_t at = ((uintptr_t)&__heap_base + 15u) & ~(uintptr_t)15u;
  const uintptr_t planeBytes = ((uintptr_t)samplesPerChannel * sizeof(float) + 15u) & ~(uintptr_t)15u;
  float* first = (float*)at;
  at += planeBytes;
  float* second = (float*)at;
  at += planeBytes;
  uint8_t* output = (uint8_t*)at;
  at += (uintptr_t)outputSize;
  if (!ensureMemory(at)) return -1;
  inputPlanes[0] = first;
  inputPlanes[1] = second;
  inputCapacity = samplesPerChannel;
  outputBytes = output;
  outputCapacity = outputSize;
  return 0;
}

/** Dirección del plano de entrada de un canal. */
EXPORT(mp3_input) uintptr_t mp3_input(int32_t channel) {
  return (uintptr_t)inputPlanes[channel == 1 ? 1 : 0];
}

/** Dirección del búfer de salida. */
EXPORT(mp3_output) uintptr_t mp3_output() {
  return (uintptr_t)outputBytes;
}

/**
 * Codifica un segmento: los planos traen CONTEXT_BEFORE_FRAMES frames de contexto previo,
 * `frameCount` frames a codificar y CONTEXT_AFTER_FRAMES de anticipación. Antes sanea las
 * muestras válidas en su sitio (guard.h): NaN a 0 y recorte a ±SAMPLE_LIMIT.
 * @param startFrame índice global del primer frame codificado (fija el relleno de los frames)
 * @param validSamples muestras válidas por canal en los planos (fuera de ellas, silencio)
 * @returns bytes MP3 escritos en la salida, o negativo si algo falló
 */
EXPORT(mp3_encode_segment) int32_t mp3_encode_segment(int32_t startFrame, int32_t frameCount, int32_t validSamples) {
  if (!configured) return -20;
  const int needed = (CONTEXT_BEFORE_FRAMES + frameCount + CONTEXT_AFTER_FRAMES) * SAMPLES_PER_FRAME;
  if (frameCount < 0 || needed > inputCapacity || validSamples < 0 || validSamples > inputCapacity) return -21;
  for (int ch = 0; ch < encoder->channelCount(); ch++) sanitizeSamples(inputPlanes[ch], validSamples);
  PcmView pcm;
  pcm.planes[0] = inputPlanes[0];
  pcm.planes[1] = inputPlanes[1];
  pcm.length = validSamples;
  encoder->setOutput(outputBytes, outputCapacity);
  encoder->begin(startFrame);
  encoder->prime(pcm, (CONTEXT_BEFORE_FRAMES - 1) * SAMPLES_PER_FRAME);
  encoder->encode(pcm, CONTEXT_BEFORE_FRAMES * SAMPLES_PER_FRAME, frameCount);
  return encoder->end();
}
