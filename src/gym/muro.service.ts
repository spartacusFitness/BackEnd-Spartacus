import { or } from '@prisma/orm-postgres/orm-client';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { BitacoraService } from '../common/bitacora.service.js';
import { hoy } from '../common/fechas.js';
import { config } from '../config.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type Actor } from './gym.service.js';
import { ComunidadService } from './comunidad.service.js';
import { nombrePublico } from './logros.js';

/** Bucket PÚBLICO con las fotos del muro (solo se publican ahí fotos que el socio eligió compartir). */
const BUCKET = 'muro';
/** Con este número de reportes de socios distintos la publicación se oculta sola. */
export const REPORTES_PARA_OCULTAR = 3;
/** Publicaciones por socio al día (evita que alguien inunde el muro). */
export const PUBLICACIONES_POR_DIA = 10;
const POR_PAGINA = 20;
/** Lo que publicaron quienes sigues en estas horas sale arriba del muro. */
export const HORAS_DESTACADAS = 72;

const storage = (ruta: string, init: { method?: string; body?: string } = {}) =>
  fetch(`${config.supabase.url}/storage/v1/${ruta}`, {
    method: init.method ?? 'GET',
    body: init.body,
    headers: {
      apikey: config.supabase.secretKey,
      Authorization: `Bearer ${config.supabase.secretKey}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });

export const urlMuro = (path: string | null) => (path ? `${config.supabase.url}/storage/v1/object/public/${BUCKET}/${path}` : null);

/** Lo que se comparte de un logro o reto (se guarda tal cual se veía al publicarlo). */
export interface Insignia {
  clave: string;
  titulo: string;
  descripcion: string;
}

/**
 * Muro de la comunidad de cada sede: los socios publican texto y fotos, comparten sus medallas
 * (logros) y retos cumplidos, se dan "ánimo" y comentan. Moderación: cada quien borra lo suyo, con
 * 3 reportes se oculta sola y la administración de la sede decide.
 */
@Injectable()
export class MuroService {
  private readonly log = new Logger(MuroService.name);
  private bucketListo = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly comunidad: ComunidadService,
    private readonly bitacora: BitacoraService,
  ) {}

  private get orm() {
    return this.prisma.db.orm.public;
  }

  /* ---------------- Fotos ---------------- */

  /** Crea el bucket público la primera vez (idempotente: si ya existe, sigue). */
  private async asegurarBucket() {
    if (this.bucketListo) return;
    const r = await storage('bucket', {
      method: 'POST',
      body: JSON.stringify({ id: BUCKET, name: BUCKET, public: true, file_size_limit: 3 * 1024 * 1024, allowed_mime_types: ['image/jpeg'] }),
    });
    if (!r.ok && r.status !== 409 && r.status !== 400) this.log.warn(`No se pudo crear el bucket ${BUCKET}: ${r.status}`);
    this.bucketListo = true;
  }

  async urlSubida(sedeId: string, perfilId: string) {
    await this.asegurarBucket();
    const path = `${sedeId}/${perfilId}/${Date.now()}.jpg`;
    const res = await storage(`object/upload/sign/${BUCKET}/${path}`, { method: 'POST' });
    const data = (await res.json().catch(() => ({}))) as { url?: string };
    const token = data.url ? new URL(data.url, 'http://x').searchParams.get('token') : null;
    if (!res.ok || !token) throw new BadRequestException('No se pudo preparar la subida de la foto.');
    return { path, token };
  }

  /* ---------------- Muro ---------------- */

  /**
   * Publicaciones de la sede, de la más nueva a la más vieja (20 por página; `antesDe` = id de la última
   * que ya tiene). Las ocultas solo las ve su autor (marcadas) y la administración (`moderador`).
   */
  async feed(sedeId: string, perfilId: string, antesDe: number | null, moderador = false) {
    let q = this.orm.Publicacion.where({ sedeId });
    if (antesDe) q = q.where((p) => p.id.lt(antesDe));
    if (!moderador) q = q.where((p) => or(p.oculta.eq(false), p.perfilId.eq(perfilId)));
    const filas = await q.orderBy((p) => p.id.desc()).limit(POR_PAGINA).all();
    // `cursor` = última fila leída (para "Ver más"), aunque se haya movido arriba por ser de alguien que sigue.
    const pagina = { hayMas: filas.length === POR_PAGINA, cursor: filas.at(-1)?.id ?? null };
    if (moderador) return { publicaciones: await this.armar(filas, perfilId, true), ...pagina };

    // Lo reciente de quienes sigue va primero (en la primera página) y no se repite en las siguientes.
    const seguidos = (await this.orm.Seguimiento.where({ seguidorId: perfilId }).select('seguidoId').all()).map((x) => x.seguidoId);
    const corte = new Date(Date.now() - HORAS_DESTACADAS * 3600_000);
    const esDestacada = (f: { perfilId: string; createdAt: Date }) => seguidos.includes(f.perfilId) && f.createdAt >= corte;
    let destacadas: typeof filas = [];
    if (!antesDe && seguidos.length) {
      destacadas = await this.orm.Publicacion.where({ sedeId, oculta: false })
        .where((p) => p.perfilId.in(seguidos))
        .where((p) => p.createdAt.gte(corte))
        .orderBy((p) => p.id.desc())
        .limit(POR_PAGINA)
        .all();
    }
    const resto = filas.filter((f) => !esDestacada(f));
    const [arriba, abajo] = await Promise.all([this.armar(destacadas, perfilId, false), this.armar(resto, perfilId, false)]);
    return { publicaciones: [...arriba.map((p) => ({ ...p, deSeguido: true })), ...abajo], ...pagina };
  }

  /** Publicaciones de una persona (su perfil). Las ocultas solo las ve ella misma. */
  async deAutor(sedeId: string, perfilId: string, autorId: string, antesDe: number | null) {
    let q = this.orm.Publicacion.where({ sedeId, perfilId: autorId });
    if (antesDe) q = q.where((p) => p.id.lt(antesDe));
    if (autorId !== perfilId) q = q.where({ oculta: false });
    const filas = await q.orderBy((p) => p.id.desc()).limit(POR_PAGINA).all();
    return { publicaciones: await this.armar(filas, perfilId, false), hayMas: filas.length === POR_PAGINA, cursor: filas.at(-1)?.id ?? null };
  }

  /** Publicaciones reportadas u ocultas (para la administración de la sede). */
  async reportadas(sedeId: string, perfilId: string) {
    const reportes = await this.orm.PublicacionReporte.select('publicacionId').all();
    const ids = [...new Set(reportes.map((r) => r.publicacionId))];
    const filas = await this.orm.Publicacion.where({ sedeId })
      .where((p) => (ids.length ? or(p.oculta.eq(true), p.id.in(ids)) : p.oculta.eq(true)))
      .orderBy((p) => p.id.desc())
      .limit(100)
      .all();
    return this.armar(filas, perfilId, true);
  }

  private async armar(filas: { id: number; perfilId: string; tipo: string; texto: string | null; fotoPath: string | null; ref: string | null; oculta: boolean; createdAt: Date }[], perfilId: string, moderador: boolean) {
    if (!filas.length) return [];
    const pids = filas.map((f) => f.id);
    const autores = [...new Set(filas.map((f) => f.perfilId))];
    const [perfiles, reacciones, comentarios, reportes, sigo] = await Promise.all([
      this.orm.Perfil.where((p) => p.id.in(autores)).select('id', 'apodo', 'nombre', 'fotoUrl').all(),
      this.orm.PublicacionReaccion.where((r) => r.publicacionId.in(pids)).select('publicacionId', 'perfilId').all(),
      this.orm.PublicacionComentario.where((c) => c.publicacionId.in(pids)).select('publicacionId').all(),
      this.orm.PublicacionReporte.where((r) => r.publicacionId.in(pids)).select('publicacionId', 'perfilId').all(),
      this.orm.Seguimiento.where({ seguidorId: perfilId }).where((s) => s.seguidoId.in(autores)).select('seguidoId').all(),
    ]);
    const siguiendo = new Set(sigo.map((s) => s.seguidoId));
    const autor = new Map(perfiles.map((p) => [p.id, { id: p.id, nombre: nombrePublico(p.apodo, p.nombre), fotoUrl: p.fotoUrl, loSigo: siguiendo.has(p.id) }]));
    const cuenta = <T extends { publicacionId: number }>(xs: T[], id: number) => xs.filter((x) => x.publicacionId === id).length;
    return filas.map((f) => ({
      id: f.id,
      tipo: f.tipo,
      texto: f.texto,
      fotoUrl: urlMuro(f.fotoPath),
      insignia: f.ref ? (JSON.parse(f.ref) as Insignia) : null,
      autor: autor.get(f.perfilId) ?? { id: f.perfilId, nombre: 'Socio', fotoUrl: null, loSigo: false },
      mia: f.perfilId === perfilId,
      oculta: f.oculta,
      fecha: f.createdAt,
      animos: cuenta(reacciones, f.id),
      meAnima: reacciones.some((r) => r.publicacionId === f.id && r.perfilId === perfilId),
      comentarios: cuenta(comentarios, f.id),
      reportada: reportes.some((r) => r.publicacionId === f.id && r.perfilId === perfilId),
      ...(moderador ? { reportes: cuenta(reportes, f.id) } : {}),
    }));
  }

  async publicar(perfilId: string, sedeId: string, x: { texto?: string | null; fotoPath?: string | null; logro?: string | null; retoId?: number | null }) {
    const desde = new Date(`${hoy()}T00:00:00-06:00`);
    const hoyN = (await this.orm.Publicacion.where({ perfilId }).where((p) => p.createdAt.gte(desde)).select('id').all()).length;
    if (hoyN >= PUBLICACIONES_POR_DIA) throw new BadRequestException(`Puedes publicar hasta ${PUBLICACIONES_POR_DIA} veces al día.`);

    let tipo = 'texto';
    let insignia: Insignia | null = null;
    if (x.logro || x.retoId) {
      // Solo se comparte lo que de verdad obtuvo (se recalcula aquí, no se confía en el navegador).
      const c = await this.comunidad.comunidad(perfilId, sedeId);
      if (x.logro) {
        const l = c.logros.find((y) => y.clave === x.logro && y.obtenido);
        if (!l) throw new BadRequestException('Todavía no tienes esa medalla.');
        tipo = 'logro';
        insignia = { clave: l.clave, titulo: l.titulo, descripcion: l.descripcion };
      } else {
        const r = c.retos.find((y) => y.id === x.retoId && y.cumplido);
        if (!r) throw new BadRequestException('Todavía no cumples ese reto.');
        tipo = 'reto';
        insignia = { clave: `reto:${r.id}`, titulo: r.nombre, descripcion: `Reto cumplido: ${r.dias} de ${r.meta} días.` };
      }
    }
    if (x.fotoPath) {
      if (!x.fotoPath.startsWith(`${sedeId}/${perfilId}/`) || !/^[\w-]+\/[\w-]+\/\d+\.jpg$/.test(x.fotoPath)) throw new BadRequestException('Foto inválida.');
      const head = await fetch(urlMuro(x.fotoPath)!, { method: 'HEAD' });
      if (!head.ok) throw new BadRequestException('No encontramos la foto. Súbela de nuevo.');
    }
    if (!x.texto && !x.fotoPath && !insignia) throw new BadRequestException('Escribe algo o agrega una foto.');
    const p = await this.orm.Publicacion.create({ sedeId, perfilId, tipo, texto: x.texto ?? null, fotoPath: x.fotoPath ?? null, ref: insignia ? JSON.stringify(insignia) : null });
    // Aviso a quienes lo siguen (no detiene la publicación si falla).
    const seguidores = await this.orm.Seguimiento.where({ seguidoId: perfilId }).select('seguidorId').all();
    if (seguidores.length) {
      try {
        await this.orm.Notificacion.createAll(seguidores.map((s) => ({ perfilId: s.seguidorId, tipo: 'publicacion', actorPerfilId: perfilId, publicacionId: p.id })));
      } catch (e) {
        this.log.warn(`No se pudieron crear los avisos de la publicación ${p.id}: ${String(e)}`);
      }
    }
    const [armada] = await this.armar([p], perfilId, false);
    return armada;
  }

  private async deSede(id: number, sedeId: string) {
    const p = await this.orm.Publicacion.first({ id });
    if (!p || p.sedeId !== sedeId) throw new NotFoundException('Publicación no encontrada.');
    return p;
  }

  /** La borra su autor o la administración de la sede (queda en la bitácora). */
  async borrar(actor: Actor, sedeId: string, id: number, moderador: boolean) {
    const p = await this.deSede(id, sedeId);
    if (p.perfilId !== actor.perfilId && !moderador) throw new ForbiddenException('Solo puedes borrar tus publicaciones.');
    await this.orm.Publicacion.where({ id }).deleteAll();
    if (p.fotoPath) void storage(`object/${BUCKET}`, { method: 'DELETE', body: JSON.stringify({ prefixes: [p.fotoPath] }) }).catch(() => undefined);
    if (p.perfilId !== actor.perfilId) {
      void this.bitacora.registrar({ sedeId, actorPerfilId: actor.perfilId, accion: 'muro.borrar', entidad: 'Publicacion', entidadId: id, datos: { autor: p.perfilId, texto: p.texto } });
    }
  }

  /** Mostrar u ocultar (administración). Al mostrarla se limpian sus reportes. */
  async moderar(actor: Actor, sedeId: string, id: number, oculta: boolean) {
    await this.deSede(id, sedeId);
    await this.orm.Publicacion.where({ id }).update({ oculta });
    if (!oculta) await this.orm.PublicacionReporte.where({ publicacionId: id }).deleteAll();
    void this.bitacora.registrar({ sedeId, actorPerfilId: actor.perfilId, accion: oculta ? 'muro.ocultar' : 'muro.mostrar', entidad: 'Publicacion', entidadId: id });
  }

  /** Dar o quitar "ánimo". Devuelve el total y si quien llama la anima. */
  async animar(perfilId: string, sedeId: string, id: number, si: boolean) {
    const p = await this.deSede(id, sedeId);
    if (p.oculta) throw new NotFoundException('Publicación no encontrada.');
    if (si) {
      await this.orm.PublicacionReaccion.upsert({ create: { publicacionId: id, perfilId }, update: {}, conflictOn: { publicacionId: id, perfilId } });
    } else {
      await this.orm.PublicacionReaccion.where({ publicacionId: id, perfilId }).deleteAll();
    }
    const n = (await this.orm.PublicacionReaccion.where({ publicacionId: id }).select('id').all()).length;
    return { animos: n, meAnima: si };
  }

  async comentarios(perfilId: string, sedeId: string, id: number, moderador = false) {
    const p = await this.deSede(id, sedeId);
    if (p.oculta && !moderador && p.perfilId !== perfilId) throw new NotFoundException('Publicación no encontrada.');
    const cs = await this.orm.PublicacionComentario.where({ publicacionId: id }).orderBy((c) => c.id.asc()).limit(200).all();
    const ids = [...new Set(cs.map((c) => c.perfilId))];
    const perfiles = ids.length ? await this.orm.Perfil.where((x) => x.id.in(ids)).select('id', 'apodo', 'nombre', 'fotoUrl').all() : [];
    const autor = new Map(perfiles.map((x) => [x.id, { nombre: nombrePublico(x.apodo, x.nombre), fotoUrl: x.fotoUrl }]));
    return cs.map((c) => ({ id: c.id, texto: c.texto, fecha: c.createdAt, autor: autor.get(c.perfilId) ?? { nombre: 'Socio', fotoUrl: null }, mio: c.perfilId === perfilId }));
  }

  async comentar(perfilId: string, sedeId: string, id: number, texto: string) {
    const p = await this.deSede(id, sedeId);
    if (p.oculta) throw new NotFoundException('Publicación no encontrada.');
    await this.orm.PublicacionComentario.create({ publicacionId: id, perfilId, texto });
    return this.comentarios(perfilId, sedeId, id);
  }

  async borrarComentario(actor: Actor, sedeId: string, id: number, comentarioId: number, moderador: boolean) {
    await this.deSede(id, sedeId);
    const c = await this.orm.PublicacionComentario.first({ id: comentarioId });
    if (!c || c.publicacionId !== id) throw new NotFoundException('Comentario no encontrado.');
    if (c.perfilId !== actor.perfilId && !moderador) throw new ForbiddenException('Solo puedes borrar tus comentarios.');
    await this.orm.PublicacionComentario.where({ id: comentarioId }).deleteAll();
    if (c.perfilId !== actor.perfilId) {
      void this.bitacora.registrar({ sedeId, actorPerfilId: actor.perfilId, accion: 'muro.borrar_comentario', entidad: 'PublicacionComentario', entidadId: comentarioId, datos: { autor: c.perfilId, texto: c.texto } });
    }
  }

  /** Un socio reporta una publicación; con 3 reportes se oculta hasta que la administración decida. */
  async reportar(perfilId: string, sedeId: string, id: number, motivo: string | null) {
    const p = await this.deSede(id, sedeId);
    if (p.perfilId === perfilId) throw new BadRequestException('No puedes reportar tu propia publicación.');
    if (await this.orm.PublicacionReporte.where({ publicacionId: id, perfilId }).select('id').first()) throw new ConflictException('Ya reportaste esta publicación.');
    await this.orm.PublicacionReporte.create({ publicacionId: id, perfilId, motivo });
    const n = (await this.orm.PublicacionReporte.where({ publicacionId: id }).select('id').all()).length;
    if (n >= REPORTES_PARA_OCULTAR && !p.oculta) {
      await this.orm.Publicacion.where({ id }).update({ oculta: true });
      void this.bitacora.registrar({ sedeId, accion: 'muro.oculta_por_reportes', entidad: 'Publicacion', entidadId: id, datos: { reportes: n } });
    }
    return { oculta: n >= REPORTES_PARA_OCULTAR };
  }
}
