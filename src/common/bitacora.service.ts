import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

export interface EntradaBitacora {
  sedeId?: string | null;
  actorPerfilId?: string | null;
  recepcionistaId?: number | null;
  accion: string;
  entidad: string;
  entidadId: string | number;
  datos?: unknown;
}

/** Registro de auditoría: quién hizo qué y cuándo. Solo se agregan filas. */
/** Bitácoras por tema (el admin las ve por separado). */
export type TipoBitacora = 'ventas' | 'incidencias' | 'otros';
export const ACCIONES_VENTAS = ['turno.abrir', 'turno.cerrar', 'cobro.membresia', 'venta.productos', 'inventario.entrada', 'inventario.ajuste'];
/** Lo que pasa en la tablet o en la puerta y hay que revisar. */
export const ACCIONES_INCIDENCIAS = [
  'checador.alta_manual',
  'checador.acceso_ajeno',
  'checador.acceso_sin_membresia',
  'checador.borrado_en_equipo',
  'checador.rostro_borrado_en_equipo',
  'checador.rostro_rechazado',
  'checador.abrir_puerta_pin_incorrecto',
  'asistencia.rechazada_passback',
  'asistencia.rechazada_sin_membresia',
];
/** Las aperturas tienen su propia bitácora (tabla AperturaPuerta). */
const ACCIONES_APERTURAS = ['checador.abrir_puerta', 'checador.abrir_puerta_sospechosa', 'checador.abrir_puerta_emergencia'];

@Injectable()
export class BitacoraService {
  private readonly log = new Logger('Bitacora');
  constructor(private readonly prisma: PrismaService) {}

  /**
   * No bloquea: la respuesta no espera a que se escriba el registro (ahorra un viaje a la base).
   * Los errores quedan en el log. `pendientes()` sirve para esperar en pruebas o al apagar.
   */
  registrar(e: EntradaBitacora): Promise<void> {
    const p: Promise<void> = this.escribir(e).finally(() => this.enVuelo.delete(p));
    this.enVuelo.add(p);
    return Promise.resolve();
  }

  private readonly enVuelo = new Set<Promise<void>>();
  pendientes() {
    return Promise.all([...this.enVuelo]);
  }

  private async escribir(e: EntradaBitacora) {
    try {
      await this.prisma.db.orm.public.Bitacora.create({
        sedeId: e.sedeId ?? null,
        actorPerfilId: e.actorPerfilId ?? null,
        recepcionistaId: e.recepcionistaId ?? null,
        accion: e.accion,
        entidad: e.entidad,
        entidadId: String(e.entidadId),
        datos: e.datos === undefined ? null : JSON.stringify(e.datos),
      });
    } catch (err) {
      // La bitácora nunca debe tumbar la operación, pero sí dejar rastro en los logs.
      this.log.error(`No se pudo registrar "${e.accion}" ${e.entidad}#${e.entidadId}: ${(err as Error).message}`);
    }
  }

  listar(sedeId: string | null, limite = 100, tipo?: TipoBitacora) {
    const base = this.prisma.db.orm.public.Bitacora;
    const q = sedeId ? base.where({ sedeId }) : base;
    const filtrada =
      tipo === 'ventas' ? q.where((b) => b.accion.in(ACCIONES_VENTAS))
        : tipo === 'incidencias' ? q.where((b) => b.accion.in(ACCIONES_INCIDENCIAS))
          : tipo === 'otros' ? q.where((b) => b.accion.notIn([...ACCIONES_VENTAS, ...ACCIONES_INCIDENCIAS, ...ACCIONES_APERTURAS]))
            : q;
    return filtrada
      .orderBy((b) => b.id.desc())
      .limit(Math.min(limite, 500))
      .all();
  }
}
