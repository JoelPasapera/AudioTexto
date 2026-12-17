// @ts-check
import { normalizeSettings } from '../app/conversion-settings.js';
import { ConversionError } from '../shared/conversion-error.js';
import {
  formatBytes,
  formatChannels,
  formatDuration,
  formatSampleRate,
  formatSeconds,
  formatSpeed,
  mp3FileName,
} from '../shared/format.js';
import { describeError } from './messages.js';
/** @import { ConversionController } from '../app/conversion-controller.js' */
/** @import { ConversionProgress, ConversionResult } from '../app/conversion-job.js' */
/** @import { SourceTrack } from '../workers/protocol.js' */
/** @import { DropZoneView } from './drop-zone-view.js' */
/** @import { ErrorPanel } from './error-panel.js' */
/** @import { ProgressPanel } from './progress-panel.js' */
/** @import { ResultPanel } from './result-panel.js' */
/** @import { SettingsView } from './settings-view.js' */
/** @import { StatusView } from './status-view.js' */

/** @type {Readonly<Record<SourceTrack['container'], string>>} */
const CONTAINER_NAMES = Object.freeze({
  mp4: 'MP4/MOV',
  webm: 'WebM/Matroska',
  wav: 'WAV',
  aiff: 'AIFF',
  ogg: 'Ogg',
  mp3: 'ninguno (MP3)',
  adts: 'ninguno (AAC en ADTS)',
  flac: 'ninguno (FLAC)',
  otro: 'leído por el navegador',
});

/**
 * @typedef {object} PresenterParts
 * @property {ConversionController} controller
 * @property {DropZoneView} dropZone
 * @property {SettingsView} settings
 * @property {StatusView} status
 * @property {ProgressPanel} progress
 * @property {ResultPanel} result
 * @property {ErrorPanel} errorPanel
 * @property {() => void} openPicker
 * @property {(audio: Blob, fileName: string) => void} onResult  Hay un MP3 nuevo.
 * @property {() => void} onClear  El MP3 actual deja de estar disponible.
 */

/**
 * Coordina las vistas con el controlador: traduce eventos de la interfaz en conversiones y
 * el avance y los resultados en cambios de la interfaz. Es la única pieza de la capa de
 * interfaz que conoce la lógica de negocio.
 */
export class ConverterPresenter {
  /** @param {PresenterParts} parts */
  constructor(parts) {
    /** @private */
    this.parts = parts;
    /** @private @type {string | null} */
    this.objectUrl = null;
    /** @private @type {ConversionProgress | null} */
    this.pendingProgress = null;
    /** @private */
    this.frame = 0;
    /** @private */
    this.baseTitle = document.title;
  }

  /** @param {File} file */
  async convert(file) {
    const { controller, dropZone, settings, status, progress } = this.parts;
    if (controller.busy) return;
    // Se leen antes de bloquear el formulario: los controles deshabilitados no se leen.
    const chosen = normalizeSettings(settings.read());
    this.releaseResult();
    dropZone.setBusy(true);
    settings.setDisabled(true);
    dropZone.setState('working');
    dropZone.setLevel(0);
    dropZone.setReading('0 %');
    progress.start(file.name);
    status.show('working');
    try {
      const result = await controller.convert(file, chosen, {
        onSource: (source) => progress.showSource(describeSource(source)),
        onProgress: (value) => this.scheduleProgress(value),
      });
      this.cancelFrame();
      this.showResult(result, mp3FileName(file.name));
    } catch (error) {
      this.cancelFrame();
      if (error instanceof ConversionError && error.code === 'cancelled') this.reset();
      else this.showError(error);
    } finally {
      dropZone.setBusy(false);
      settings.setDisabled(false);
      document.title = this.baseTitle;
    }
  }

  cancel() {
    this.parts.controller.cancel();
  }

  /** Vuelve al estado inicial y abre el selector de archivos. */
  chooseAnother() {
    this.reset();
    this.parts.openPicker();
  }

  /** @private */
  reset() {
    this.releaseResult();
    const { dropZone, status } = this.parts;
    dropZone.setLevel(0);
    dropZone.setReading(null);
    dropZone.setState('idle');
    status.show('idle');
  }

  /**
   * Agrupa las notificaciones de avance en un solo repintado por fotograma.
   * @private
   * @param {ConversionProgress} value
   */
  scheduleProgress(value) {
    this.pendingProgress = value;
    if (this.frame !== 0) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const latest = this.pendingProgress;
      if (latest !== null) this.renderProgress(latest);
    });
  }

  /** @private */
  cancelFrame() {
    if (this.frame !== 0) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.pendingProgress = null;
  }

  /**
   * @private
   * @param {ConversionProgress} value
   */
  renderProgress(value) {
    const { dropZone, progress } = this.parts;
    const percent = Math.floor(value.encodeFraction * 100);
    progress.update(value.readFraction, value.encodeFraction);
    dropZone.setLevel(value.encodeFraction);
    dropZone.setReading(`${percent} %`);
    document.title = `${percent} % – ${this.baseTitle}`;
  }

  /**
   * @private
   * @param {ConversionResult} result
   * @param {string} fileName
   */
  showResult(result, fileName) {
    const { dropZone, result: panel, status } = this.parts;
    this.objectUrl = URL.createObjectURL(result.blob);
    dropZone.setLevel(1);
    dropZone.setReading(null);
    dropZone.setState('done');
    panel.show({ fileName, url: this.objectUrl, facts: summaryFacts(result), technical: technicalFacts(result) });
    this.parts.onResult(result.blob, fileName);
    status.show('done', panel.heading);
  }

  /**
   * @private
   * @param {unknown} error
   */
  showError(error) {
    const { dropZone, errorPanel, status } = this.parts;
    const { title, text } = describeError(error);
    dropZone.setLevel(0);
    dropZone.setReading(null);
    dropZone.setState('error');
    errorPanel.show(title, text);
    status.show('error', errorPanel.heading);
  }

  /** @private */
  releaseResult() {
    if (this.objectUrl === null) return;
    this.parts.onClear();
    this.parts.result.clear();
    URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
  }
}

/**
 * @param {SourceTrack} source
 * @returns {string}
 */
function describeSource(source) {
  const parts = [source.codecName];
  if (source.sampleRate > 0) parts.push(formatSampleRate(source.sampleRate));
  if (source.channels > 0) parts.push(formatChannels(source.channels));
  if (source.durationSeconds !== null) parts.push(formatDuration(source.durationSeconds));
  return `Audio de origen: ${parts.join(', ')}`;
}

/**
 * @param {ConversionResult} result
 * @returns {Array<readonly [string, string]>}
 */
function summaryFacts(result) {
  const { format } = result;
  const channels = format.channels === 1 ? 'mono' : format.stereoMode === 'joint' ? 'estéreo conjunto' : 'estéreo';
  const seconds = result.elapsedMs / 1000;
  const speed = seconds > 0 ? `, ${formatSpeed(result.durationSeconds / seconds)} más rápido que reproducirlo` : '';
  return [
    ['Duración', formatDuration(result.durationSeconds)],
    ['Tamaño', formatBytes(result.blob.size)],
    [
      'Formato',
      `${bitrateText(result)}, ${formatSampleRate(format.sampleRate)}, ${channels}${result.copied ? ': el MP3 original, sin recodificar' : ''}`,
    ],
    ['Tiempo', `${formatSeconds(seconds)}${speed}`],
  ];
}

/**
 * @param {ConversionResult} result
 * @returns {string}  El bitrate, o su media si es variable.
 */
function bitrateText(result) {
  return result.variableBitrate ? `${result.bitrateKbps} kbps de media (variable)` : `${result.bitrateKbps} kbps`;
}

/**
 * Por qué se copió el MP3 original en vez de recodificarlo.
 * @param {ConversionResult} result
 * @returns {string}
 */
function copyReason(result) {
  const settings = 'los ajustes no piden otra frecuencia ni pasar a mono; recodificar solo añadiría pérdida';
  if (result.exceedsRequestedBitrate) {
    return `El archivo no decía la media del MP3 y la de sus primeros 30 s no superaba el bitrate elegido, así que se copió; el resto pesaba más y la media final es de ${result.bitrateKbps} kbps (variable). Además, ${settings}`;
  }
  return `El original (${bitrateText(result)}) no supera el bitrate elegido y ${settings}`;
}

/**
 * @param {ConversionResult} result
 * @returns {Array<readonly [string, string]>}
 */
function technicalFacts(result) {
  const { format, source } = result;
  const origin = source === null ? 'desconocido' : `${source.codecName}, contenedor ${CONTAINER_NAMES[source.container]}`;
  if (result.copied) {
    return [
      ['Origen', origin],
      ['Proceso', 'Copia directa: los frames MP3 del original se copiaron tal cual, sin decodificar ni recodificar, así que no hay pérdida adicional'],
      ['Motivo', copyReason(result)],
    ];
  }
  /** @type {string[]} */
  const adaptation = [];
  if (result.decodedSampleRate !== format.sampleRate) {
    adaptation.push(`remuestreo de ${formatSampleRate(result.decodedSampleRate)} a ${formatSampleRate(format.sampleRate)}`);
  }
  if (result.decodedChannels !== format.channels) {
    adaptation.push(`mezcla de ${formatChannels(result.decodedChannels)} a ${formatChannels(format.channels)}`);
  }
  return [
    ['Origen', origin],
    ['Audio decodificado', `${formatSampleRate(result.decodedSampleRate)}, ${formatChannels(result.decodedChannels)}`],
    ['Adaptación', adaptation.length > 0 ? adaptation.join('; ') : 'ninguna'],
    ['Decodificación', decodingFact(result)],
    ['Codificación', encodingFact(result)],
  ];
}

/**
 * @param {ConversionResult} result
 * @returns {string}
 */
function decodingFact(result) {
  if (result.decoder === 'PCM') return 'Ninguna: el PCM se convierte directamente a flotante, por bloques, dentro de un worker';
  if (result.decoder === 'ADPCM') return 'Propia: el ADPCM se decodifica por bloques dentro de un worker (los navegadores no lo traen)';
  if (result.decoder === 'Web Audio por trozos') return 'Web Audio en el hilo principal, por trozos de unos segundos (respaldo sin WebCodecs)';
  if (result.decoder !== 'WebCodecs') return 'Web Audio en el hilo principal, de una vez (respaldo)';
  if (result.decoders > 1) return `WebCodecs, nativa, con ${result.decoders} decodificadores a la vez por tramos, dentro de un worker`;
  return 'WebCodecs, nativa y en streaming dentro de un worker';
}

/**
 * @param {ConversionResult} result
 * @returns {string}
 */
function encodingFact(result) {
  const workers = `${result.workers} ${result.workers === 1 ? 'worker' : 'workers'}`;
  const engine = result.engine === 'wasm' ? 'en WebAssembly con SIMD' : 'en JavaScript (este navegador no admite el módulo WebAssembly con SIMD)';
  const mode = result.speed === 'fast' ? ', en modo rápido (una sola pasada del bucle de ruido)' : '';
  return `MP3 propio ${engine}, repartido en ${workers}${mode}`;
}
