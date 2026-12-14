import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { hoy } from '../common/fechas.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { nombrePublico } from './logros.js';
import { MuroService, urlMuro } from './muro.service.js';
import { TiendaService } from './tienda.service.js';

const NOTIFICACIONES_MAX = 50;

/**
 * Red social de la sede: seguir a otros socios (sus publicaciones salen primero en el muro), perfiles
 * públicos con sus publicaciones, y notificaciones (nuevo seguidor, alguien que sigues publicó, promo de hoy).
 * Todo es dentro de la misma sede y solo entre socios.
 */
@Injectable()
export class SocialService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly muro: MuroService,
    private readonly tienda: TiendaService,
  ) {}

  private get orm() {
    return this.prisma.db.orm.public;
  }

  /** El otro perfil tiene que ser socio de la misma sede. */
  private async exigirSocioDeSede(perfilId: string, sedeId: string) {
    const r = await this.orm.RolAsignado.where({ perfilId, sedeId, rol: 'socio' }).select('id').first();
    if (!r) throw new NotFoundException('No encontramos a esa persona en tu sede.');
  }

  /* ---------------- Seguir ---------------- */

  async seguir(perfilId: string, sedeId: string, otroId: string, si: boolean) {
    if (otroId === perfilId) throw new BadRequestException('No puedes seguirte a ti mismo.');
    await this.exigirSocioDeSede(otroId, sedeId);
    const clave = `seguidor:${perfilId}`;
    if (si) {
      await this.orm.Seguimiento.upsert({ create: { seguidorId: perfilId, seguidoId: otroId }, update: {}, conflictOn: { seguidorId: perfilId, seguidoId: otroId } });
      // Un solo aviso por seguidor (si deja de seguir y vuelve, el aviso se renueva).
      await this.orm.Notificacion.where({ perfilId: otroId, clave }).deleteAll();
      await this.orm.Notificacion.create({ perfilId: otroId, tipo: 'seguidor', actorPerfilId: perfilId, clave });
    } else {
      await this.orm.Seguimiento.where({ seguidorId: perfilId, seguidoId: otroId }).deleteAll();
      await this.orm.Notificacion.where({ perfilId: otroId, clave }).deleteAll();
    }
    return this.perfil(perfilId, sedeId, otroId);
  }

  /* ---------------- Perfil público ---------------- */

  async perfil(perfilId: string, sedeId: string, otroId: string) {
    if (otroId !== perfilId) await this.exigirSocioDeSede(otroId, sedeId);
    const [p, seguidores, siguiendo, publicaciones] = await Promise.all([
      this.orm.Perfil.where({ id: otroId }).select('id', 'apodo', 'nombre', 'fotoUrl', 'createdAt').first(),
      this.orm.Seguimiento.where({ seguidoId: otroId }).select('seguidorId').all(),
      this.orm.Seguimiento.where({ seguidorId: otroId }).select('seguidoId').all(),
      this.orm.Publicacion.where({ perfilId: otroId, sedeId, oculta: false }).select('id').all(),
    ]);
    if (!p) throw new NotFoundException('No encontramos a esa persona en tu sede.');
    return {
      id: p.id,
      nombre: nombrePublico(p.apodo, p.nombre),
      fotoUrl: p.fotoUrl,
      desde: p.createdAt,
      soyYo: otroId === perfilId,
      seguidores: seguidores.length,
      siguiendo: siguiendo.length,
      publicaciones: publicaciones.length,
      loSigo: seguidores.some((s) => s.seguidorId === perfilId),
      meSigue: siguiendo.some((s) => s.seguidoId === perfilId),
    };
  }

  async publicacionesDe(perfilId: string, sedeId: string, otroId: string, antesDe: number | null) {
    if (otroId !== perfilId) await this.exigirSocioDeSede(otroId, sedeId);
    return this.muro.deAutor(sedeId, perfilId, otroId, antesDe);
  }

  /** Quiénes siguen a una persona (`seguidores`) o a quiénes sigue (`siguiendo`), con la fecha. */
  async lista(perfilId: string, sedeId: string, otroId: string, cual: 'seguidores' | 'siguiendo') {
    if (otroId !== perfilId) await this.exigirSocioDeSede(otroId, sedeId);
    const filas = cual === 'seguidores'
      ? await this.orm.Seguimiento.where({ seguidoId: otroId }).orderBy((s) => s.id.desc()).all()
      : await this.orm.Seguimiento.where({ seguidorId: otroId }).orderBy((s) => s.id.desc()).all();
    const ids = filas.map((f) => (cual === 'seguidores' ? f.seguidorId : f.seguidoId));
    if (!ids.length) return [];
    const [perfiles, misSeguidos, meSiguen] = await Promise.all([
      this.orm.Perfil.where((p) => p.id.in(ids)).select('id', 'apodo', 'nombre', 'fotoUrl').all(),
      this.orm.Seguimiento.where({ seguidorId: perfilId }).select('seguidoId').all(),
      this.orm.Seguimiento.where({ seguidoId: perfilId }).select('seguidorId').all(),
    ]);
    const info = new Map(perfiles.map((p) => [p.id, p]));
    const sigo = new Set(misSeguidos.map((s) => s.seguidoId));
    const siguen = new Set(meSiguen.map((s) => s.seguidorId));
    return filas.flatMap((f, i) => {
      const p = info.get(ids[i]);
      return p ? [{ id: p.id, nombre: nombrePublico(p.apodo, p.nombre), fotoUrl: p.fotoUrl, desde: f.createdAt, soyYo: p.id === perfilId, loSigo: sigo.has(p.id), meSigue: siguen.has(p.id) }] : [];
    });
  }

  /* ---------------- Notificaciones ---------------- */

  /** Las promos vigentes hoy en su sede se vuelven aviso (uno por promo y día) la primera vez que las pide. */
  private async avisarPromos(perfilId: string, sedeId: string) {
    const promos = await this.tienda.promociones(sedeId, true);
    const dia = hoy();
    for (const p of promos) {
      const clave = `promo:${p.id}:${dia}`;
      await this.orm.Notificacion.upsert({ create: { perfilId, tipo: 'promo', promocionId: p.id, clave }, update: {}, conflictOn: { perfilId, clave } });
    }
  }

  async pendientes(perfilId: string, sedeId: string) {
    await this.avisarPromos(perfilId, sedeId);
    return (await this.orm.Notificacion.where({ perfilId, leida: false }).select('id').all()).length;
  }

  async notificaciones(perfilId: string, sedeId: string) {
    await this.avisarPromos(perfilId, sedeId);
    const filas = await this.orm.Notificacion.where({ perfilId }).orderBy((n) => n.id.desc()).limit(NOTIFICACIONES_MAX).all();
    const actores = [...new Set(filas.flatMap((f) => (f.actorPerfilId ? [f.actorPerfilId] : [])))];
    const pubs = [...new Set(filas.flatMap((f) => (f.publicacionId ? [f.publicacionId] : [])))];
    const proms = [...new Set(filas.flatMap((f) => (f.promocionId ? [f.promocionId] : [])))];
    const [perfiles, publicaciones, promociones, misSeguidos] = await Promise.all([
      actores.length ? this.orm.Perfil.where((p) => p.id.in(actores)).select('id', 'apodo', 'nombre', 'fotoUrl').all() : Promise.resolve([]),
      pubs.length ? this.orm.Publicacion.where((p) => p.id.in(pubs)).select('id', 'texto', 'fotoPath', 'tipo', 'ref', 'oculta').all() : Promise.resolve([]),
      proms.length ? this.orm.Promocion.where((p) => p.id.in(proms)).select('id', 'nombre', 'precio').all() : Promise.resolve([]),
      this.orm.Seguimiento.where({ seguidorId: perfilId }).select('seguidoId').all(),
    ]);
    const actor = new Map(perfiles.map((p) => [p.id, p]));
    const pub = new Map(publicaciones.map((p) => [p.id, p]));
    const promo = new Map(promociones.map((p) => [p.id, p]));
    const sigo = new Set(misSeguidos.map((s) => s.seguidoId));
    return filas.flatMap((f) => {
      const a = f.actorPerfilId ? actor.get(f.actorPerfilId) : undefined;
      const p = f.publicacionId ? pub.get(f.publicacionId) : undefined;
      const pr = f.promocionId ? promo.get(f.promocionId) : undefined;
      if (f.tipo === 'publicacion' && (!p || p.oculta)) return []; // la borraron o la ocultaron
      if (f.tipo === 'promo' && !pr) return [];
      return [{
        id: f.id,
        tipo: f.tipo as 'seguidor' | 'publicacion' | 'promo',
        fecha: f.createdAt,
        leida: f.leida,
        actor: a ? { id: a.id, nombre: nombrePublico(a.apodo, a.nombre), fotoUrl: a.fotoUrl, loSigo: sigo.has(a.id) } : null,
        publicacion: p ? { id: p.id, texto: p.texto, fotoUrl: urlMuro(p.fotoPath), insignia: p.ref ? (JSON.parse(p.ref) as { titulo: string }).titulo : null } : null,
        promo: pr ? { id: pr.id, nombre: pr.nombre, precio: pr.precio } : null,
      }];
    });
  }

  async marcarLeidas(perfilId: string) {
    await this.orm.Notificacion.where({ perfilId, leida: false }).updateAll({ leida: true });
  }
}
