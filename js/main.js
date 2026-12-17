// @ts-check
/**
 * Raíz de composición: crea la lógica de negocio y las vistas y las conecta.
 * Es el único módulo que conoce a la vez el DOM, los workers y el controlador.
 */
import { detectCapabilities } from './app/capabilities.js';
import { ConversionController } from './app/conversion-controller.js';
import { TranscriptionController } from './app/transcription-controller.js';
import { SpeechEngine } from './transcription/speech-engine.js';
import { ConverterPresenter } from './ui/converter-presenter.js';
import { byId } from './ui/dom.js';
import { DropZoneView } from './ui/drop-zone-view.js';
import { ErrorPanel } from './ui/error-panel.js';
import { ProgressPanel } from './ui/progress-panel.js';
import { ResultPanel } from './ui/result-panel.js';
import { SettingsView } from './ui/settings-view.js';
import { StatusView } from './ui/status-view.js';
import { TranscriptionPanel } from './ui/transcription-panel.js';
import { TranscriptionPresenter } from './ui/transcription-presenter.js';

const DECODE_WORKER_URL = new URL('./workers/decode.worker.js', import.meta.url);
const ENCODE_WORKER_URL = new URL('./workers/encode.worker.js', import.meta.url);

/**
 * Tareas no urgentes, cuando el navegador queda libre (con un plazo máximo).
 * @param {() => void} task
 */
function scheduleIdle(task) {
  if ('requestIdleCallback' in window) window.requestIdleCallback(() => task(), { timeout: 3000 });
  else setTimeout(task, 500);
}

const controller = new ConversionController(
  detectCapabilities(),
  {
    createDecodeWorker: () => new Worker(DECODE_WORKER_URL, { type: 'module', name: 'decodificador' }),
    createEncodeWorker: () => new Worker(ENCODE_WORKER_URL, { type: 'module', name: 'codificador' }),
  },
  scheduleIdle,
);

// Workers arrancados por adelantado, para que la primera conversión no los espere.
controller.prepare();

const fileInput = byId('file-input', HTMLInputElement);

/** @type {TranscriptionPresenter} */
let transcription;

const transcriptionPanel = new TranscriptionPanel(
  {
    section: byId('transcription', HTMLElement),
    controls: byId('transcription-controls', HTMLElement),
    language: byId('transcription-language', HTMLSelectElement),
    audible: byId('transcription-audible', HTMLInputElement),
    start: byId('transcription-start', HTMLButtonElement),
    note: byId('transcription-note', HTMLElement),
    meter: byId('transcription-meter', HTMLElement),
    phase: byId('transcription-phase', HTMLElement),
    time: byId('transcription-time', HTMLElement),
    bar: byId('transcription-bar', HTMLProgressElement),
    output: byId('transcription-output', HTMLElement),
    text: byId('transcription-text', HTMLElement),
    interim: byId('transcription-interim', HTMLElement),
    actions: byId('transcription-actions', HTMLElement),
    stop: byId('transcription-stop', HTMLButtonElement),
    copy: byId('transcription-copy', HTMLButtonElement),
    download: byId('transcription-download', HTMLAnchorElement),
    timestampsOption: byId('transcription-timestamps-option', HTMLElement),
    timestamps: byId('transcription-timestamps', HTMLInputElement),
    message: byId('transcription-message', HTMLElement),
  },
  {
    onStart: () => void transcription.start(),
    onStop: () => transcription.stop(),
    onCopy: () => void transcription.copy(),
    onTimestamps: () => transcription.render(),
  },
);

transcription = new TranscriptionPresenter(
  new TranscriptionController(
    SpeechEngine.fromGlobal(),
    () => new AudioContext(),
    () => new Audio(),
  ),
  transcriptionPanel,
);

/** @type {ConverterPresenter} */
let presenter;

const dropZone = new DropZoneView(
  {
    zone: byId('drop-zone', HTMLLabelElement),
    input: fileInput,
    liquid: byId('flask-liquid', SVGGElement),
    reading: byId('flask-reading', HTMLElement),
    title: byId('drop-title', HTMLElement),
    hint: byId('drop-hint', HTMLElement),
  },
  (file) => void presenter.convert(file),
);

const progress = new ProgressPanel(
  {
    file: byId('working-file', HTMLElement),
    source: byId('working-source', HTMLElement),
    readBar: byId('read-bar', HTMLProgressElement),
    readValue: byId('read-value', HTMLElement),
    encodeBar: byId('encode-bar', HTMLProgressElement),
    encodeValue: byId('encode-value', HTMLElement),
    cancel: byId('cancel-button', HTMLButtonElement),
  },
  () => presenter.cancel(),
);

const result = new ResultPanel(
  {
    heading: byId('done-name', HTMLElement),
    facts: byId('done-facts', HTMLElement),
    audio: byId('done-audio', HTMLAudioElement),
    download: byId('download-link', HTMLAnchorElement),
    again: byId('again-button', HTMLButtonElement),
    technical: byId('technical-facts', HTMLElement),
  },
  () => presenter.chooseAnother(),
);

const errorPanel = new ErrorPanel(
  {
    title: byId('error-title', HTMLElement),
    text: byId('error-text', HTMLElement),
    retry: byId('retry-button', HTMLButtonElement),
  },
  () => presenter.chooseAnother(),
);

presenter = new ConverterPresenter({
  controller,
  dropZone,
  settings: new SettingsView(byId('settings', HTMLFormElement)),
  status: new StatusView({
    idle: byId('panel-idle', HTMLElement),
    working: byId('panel-working', HTMLElement),
    done: byId('panel-done', HTMLElement),
    error: byId('panel-error', HTMLElement),
  }),
  progress,
  result,
  errorPanel,
  openPicker: () => fileInput.click(),
  onResult: (audio, fileName) => transcription.setSource(audio, fileName),
  onClear: () => transcription.clear(),
});
