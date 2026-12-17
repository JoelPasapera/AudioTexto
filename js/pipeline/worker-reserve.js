// @ts-check
/**
 * Reserva de un worker ya arrancado.
 *
 * Arrancar un worker de módulo (descargar y compilar su grafo de módulos) cuesta del orden
 * de 0.1 s. Con un worker preparado de antemano, la conversión empieza sin esperarlo. Un
 * worker usado que quedó limpio puede volver a la reserva (`give`): además de no arrancar
 * otro, conserva el código que el JIT ya optimizó.
 */
export class WorkerReserve {
  /** @param {() => Worker} create */
  constructor(create) {
    /** @private */
    this.create = create;
    /** @private @type {Worker | null} */
    this.spare = null;
  }

  /** Arranca un worker para la próxima vez, si no hay ya uno esperando. */
  prepare() {
    if (this.spare === null) this.spare = this.create();
  }

  /**
   * Entrega el worker preparado (o uno nuevo si no lo hay); desde ese momento es de quien lo toma.
   * @returns {Worker}
   */
  take() {
    const worker = this.spare ?? this.create();
    this.spare = null;
    return worker;
  }

  /**
   * Devuelve un worker usado que puede atender otra tarea. Si ya hay uno preparado, el
   * devuelto se termina.
   * @param {Worker} worker
   */
  give(worker) {
    if (this.spare === null) this.spare = worker;
    else worker.terminate();
  }

  /** Termina el worker preparado, si lo hay. */
  release() {
    this.spare?.terminate();
    this.spare = null;
  }
}
