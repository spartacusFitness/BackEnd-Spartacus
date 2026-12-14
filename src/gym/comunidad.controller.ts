import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard, type AuthedRequest } from '../auth/auth.guard.js';
import { parse } from '../auth/auth.schemas.js';
import { exigirRolEn, tieneRolEn } from '../common/permisos.js';
import { CoachService } from './coach.service.js';
import { animoSchema, comentarioSchema, mensajeSchema, moderarSchema, perfilIdSchema, publicacionSchema, rankingSchema, reporteSchema, retoCrearSchema, retoEditarSchema, seguirSchema } from './comunidad.schemas.js';
import { MuroService } from './muro.service.js';
import { ComunidadService } from './comunidad.service.js';
import { SocialService } from './social.service.js';

const GESTION = ['admin', 'encargado'] as const;

@Controller()
@UseGuards(AuthGuard)
export class ComunidadController {
  constructor(
    private readonly comunidad: ComunidadService,
    private readonly coach: CoachService,
    private readonly muro: MuroService,
    private readonly social: SocialService,
  ) {}

  /** ':id' del perfil: 'yo' o el uuid de otro socio. */
  private otro(req: AuthedRequest, id: string) {
    return id === 'yo' ? req.auth.perfilId : parse(perfilIdSchema, id);
  }

  /** Sede del socio + membresía vigente (sin ella la app queda bloqueada). */
  private async socioActivo(req: AuthedRequest) {
    const sedeId = req.auth.roles.find((r) => r.rol === 'socio')?.sedeId;
    if (!sedeId) throw new BadRequestException('Primero detecta tu sede.');
    await this.coach.exigirMembresia(req.auth.perfilId, sedeId);
    return sedeId;
  }

  /** Los mensajes son entre el socio y los coaches de la sede: solo el rol coach los lee y contesta. */
  private exigirCoach(req: AuthedRequest, sedeId: string) {
    if (!tieneRolEn(req.auth, sedeId, ['coach'])) throw new ForbiddenException('Solo los coaches de la sede atienden los mensajes.');
  }

  /* ---------------- Socio ---------------- */

  /** GET /yo/comunidad — logros, ranking del mes y retos de su sede. */
  @Get('yo/comunidad')
  async miComunidad(@Req() req: AuthedRequest) {
    return this.comunidad.comunidad(req.auth.perfilId, await this.socioActivo(req));
  }

  /** PUT /yo/ranking — aparecer o no en el ranking (opcional). */
  @Put('yo/ranking')
  @HttpCode(204)
  async miRanking(@Req() req: AuthedRequest, @Body() body: unknown) {
    await this.socioActivo(req);
    await this.comunidad.participarRanking(req.auth.perfilId, parse(rankingSchema, body).participar);
  }

  @Post('yo/retos/:id')
  @HttpCode(204)
  async inscribirme(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number) {
    await this.comunidad.inscribir(req.auth.perfilId, await this.socioActivo(req), id);
  }

  @Delete('yo/retos/:id')
  @HttpCode(204)
  async salirme(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number) {
    await this.comunidad.salir(req.auth.perfilId, await this.socioActivo(req), id);
  }

  /** GET /yo/mensajes — su conversación con los coaches (marca como leído lo que le contestaron). */
  @Get('yo/mensajes')
  async misMensajes(@Req() req: AuthedRequest) {
    return this.comunidad.conversacion(req.auth.perfilId, await this.socioActivo(req), 'socio');
  }

  @Get('yo/mensajes/sin-leer')
  async misSinLeer(@Req() req: AuthedRequest) {
    return { n: await this.comunidad.sinLeerSocio(req.auth.perfilId, await this.socioActivo(req)) };
  }

  @Post('yo/mensajes')
  async escribir(@Req() req: AuthedRequest, @Body() body: unknown) {
    const { texto } = parse(mensajeSchema, body);
    return this.comunidad.enviar(req.auth.perfilId, await this.socioActivo(req), req.auth.perfilId, false, texto);
  }

  /* ---------------- Muro de la sede (socio) ---------------- */

  /** GET /yo/muro?antesDe=<id> — publicaciones de su sede, de la más nueva a la más vieja. */
  @Get('yo/muro')
  async miMuro(@Req() req: AuthedRequest, @Query('antesDe') antesDe?: string) {
    const n = Number(antesDe);
    return this.muro.feed(await this.socioActivo(req), req.auth.perfilId, Number.isInteger(n) && n > 0 ? n : null);
  }

  /** POST /yo/muro/foto — enlace firmado para subir la foto (JPEG) de una publicación. */
  @Post('yo/muro/foto')
  async fotoMuro(@Req() req: AuthedRequest) {
    return this.muro.urlSubida(await this.socioActivo(req), req.auth.perfilId);
  }

  /** POST /yo/muro { texto?, fotoPath?, logro?, retoId? } — publica (un logro o reto solo si de verdad lo tiene). */
  @Post('yo/muro')
  async publicar(@Req() req: AuthedRequest, @Body() body: unknown) {
    return this.muro.publicar(req.auth.perfilId, await this.socioActivo(req), parse(publicacionSchema, body));
  }

  @Delete('yo/muro/:id')
  @HttpCode(204)
  async borrarPublicacion(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number) {
    await this.muro.borrar({ perfilId: req.auth.perfilId }, await this.socioActivo(req), id, false);
  }

  @Put('yo/muro/:id/animo')
  async animar(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    return this.muro.animar(req.auth.perfilId, await this.socioActivo(req), id, parse(animoSchema, body).si);
  }

  @Get('yo/muro/:id/comentarios')
  async comentarios(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number) {
    return this.muro.comentarios(req.auth.perfilId, await this.socioActivo(req), id);
  }

  @Post('yo/muro/:id/comentarios')
  async comentar(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    return this.muro.comentar(req.auth.perfilId, await this.socioActivo(req), id, parse(comentarioSchema, body).texto);
  }

  @Delete('yo/muro/:id/comentarios/:cid')
  @HttpCode(204)
  async borrarComentario(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number, @Param('cid', ParseIntPipe) cid: number) {
    await this.muro.borrarComentario({ perfilId: req.auth.perfilId }, await this.socioActivo(req), id, cid, false);
  }

  @Post('yo/muro/:id/reporte')
  async reportar(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    return this.muro.reportar(req.auth.perfilId, await this.socioActivo(req), id, parse(reporteSchema, body ?? {}).motivo ?? null);
  }

  /* ---------------- Seguir, perfiles y notificaciones (socio) ---------------- */

  /** GET /yo/perfiles/:id — perfil público de un socio de su sede ('yo' = el propio). */
  @Get('yo/perfiles/:id')
  async perfil(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.social.perfil(req.auth.perfilId, await this.socioActivo(req), this.otro(req, id));
  }

  @Get('yo/perfiles/:id/publicaciones')
  async publicacionesDe(@Req() req: AuthedRequest, @Param('id') id: string, @Query('antesDe') antesDe?: string) {
    const n = Number(antesDe);
    return this.social.publicacionesDe(req.auth.perfilId, await this.socioActivo(req), this.otro(req, id), Number.isInteger(n) && n > 0 ? n : null);
  }

  @Get('yo/perfiles/:id/seguidores')
  async seguidores(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.social.lista(req.auth.perfilId, await this.socioActivo(req), this.otro(req, id), 'seguidores');
  }

  @Get('yo/perfiles/:id/siguiendo')
  async siguiendo(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.social.lista(req.auth.perfilId, await this.socioActivo(req), this.otro(req, id), 'siguiendo');
  }

  /** PUT /yo/perfiles/:id/seguir { si } — seguir o dejar de seguir (le llega un aviso al seguirlo). */
  @Put('yo/perfiles/:id/seguir')
  async seguir(@Req() req: AuthedRequest, @Param('id') id: string, @Body() body: unknown) {
    return this.social.seguir(req.auth.perfilId, await this.socioActivo(req), parse(perfilIdSchema, id), parse(seguirSchema, body).si);
  }

  @Get('yo/notificaciones')
  async notificaciones(@Req() req: AuthedRequest) {
    return this.social.notificaciones(req.auth.perfilId, await this.socioActivo(req));
  }

  @Get('yo/notificaciones/pendientes')
  async notificacionesPendientes(@Req() req: AuthedRequest) {
    return { n: await this.social.pendientes(req.auth.perfilId, await this.socioActivo(req)) };
  }

  /** POST /yo/notificaciones/leidas — marca todas como leídas. */
  @Post('yo/notificaciones/leidas')
  @HttpCode(204)
  async notificacionesLeidas(@Req() req: AuthedRequest) {
    await this.socioActivo(req);
    await this.social.marcarLeidas(req.auth.perfilId);
  }

  /* ---------------- Muro: moderación (admin y encargado de la sede) ---------------- */

  @Get('sedes/:id/muro')
  muroAdmin(@Req() req: AuthedRequest, @Param('id') id: string, @Query('antesDe') antesDe?: string) {
    exigirRolEn(req.auth, id, [...GESTION]);
    const n = Number(antesDe);
    return this.muro.feed(id, req.auth.perfilId, Number.isInteger(n) && n > 0 ? n : null, true);
  }

  @Get('sedes/:id/muro/reportadas')
  muroReportadas(@Req() req: AuthedRequest, @Param('id') id: string) {
    exigirRolEn(req.auth, id, [...GESTION]);
    return this.muro.reportadas(id, req.auth.perfilId);
  }

  @Get('sedes/:id/muro/:pid/comentarios')
  muroComentarios(@Req() req: AuthedRequest, @Param('id') id: string, @Param('pid', ParseIntPipe) pid: number) {
    exigirRolEn(req.auth, id, [...GESTION]);
    return this.muro.comentarios(req.auth.perfilId, id, pid, true);
  }

  @Patch('sedes/:id/muro/:pid')
  @HttpCode(204)
  async moderar(@Req() req: AuthedRequest, @Param('id') id: string, @Param('pid', ParseIntPipe) pid: number, @Body() body: unknown) {
    exigirRolEn(req.auth, id, [...GESTION]);
    await this.muro.moderar({ perfilId: req.auth.perfilId }, id, pid, parse(moderarSchema, body).oculta);
  }

  @Delete('sedes/:id/muro/:pid')
  @HttpCode(204)
  async borrarAdmin(@Req() req: AuthedRequest, @Param('id') id: string, @Param('pid', ParseIntPipe) pid: number) {
    exigirRolEn(req.auth, id, [...GESTION]);
    await this.muro.borrar({ perfilId: req.auth.perfilId }, id, pid, true);
  }

  @Delete('sedes/:id/muro/:pid/comentarios/:cid')
  @HttpCode(204)
  async borrarComentarioAdmin(@Req() req: AuthedRequest, @Param('id') id: string, @Param('pid', ParseIntPipe) pid: number, @Param('cid', ParseIntPipe) cid: number) {
    exigirRolEn(req.auth, id, [...GESTION]);
    await this.muro.borrarComentario({ perfilId: req.auth.perfilId }, id, pid, cid, true);
  }

  /* ---------------- Coach ---------------- */

  @Get('coach/:sedeId/mensajes')
  bandeja(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string) {
    this.exigirCoach(req, sedeId);
    return this.comunidad.bandeja(sedeId);
  }

  @Get('coach/:sedeId/socios/:perfilId/mensajes')
  async conversacion(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Param('perfilId') perfilId: string) {
    this.exigirCoach(req, sedeId);
    await this.coach.exigirSocio(perfilId, sedeId);
    return this.comunidad.conversacion(perfilId, sedeId, 'coach');
  }

  @Post('coach/:sedeId/socios/:perfilId/mensajes')
  async contestar(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Param('perfilId') perfilId: string, @Body() body: unknown) {
    this.exigirCoach(req, sedeId);
    const { texto } = parse(mensajeSchema, body);
    await this.coach.exigirSocio(perfilId, sedeId);
    return this.comunidad.enviar(perfilId, sedeId, req.auth.perfilId, true, texto);
  }

  /* ---------------- Administración de retos ---------------- */

  @Get('sedes/:id/retos')
  retos(@Req() req: AuthedRequest, @Param('id') id: string) {
    exigirRolEn(req.auth, id, [...GESTION]);
    return this.comunidad.retosAdmin(id);
  }

  @Post('sedes/:id/retos')
  crearReto(@Req() req: AuthedRequest, @Param('id') id: string, @Body() body: unknown) {
    exigirRolEn(req.auth, id, [...GESTION]);
    return this.comunidad.crearReto({ perfilId: req.auth.perfilId }, id, parse(retoCrearSchema, body));
  }

  @Patch('sedes/:id/retos/:rid')
  @HttpCode(204)
  async editarReto(@Req() req: AuthedRequest, @Param('id') id: string, @Param('rid', ParseIntPipe) rid: number, @Body() body: unknown) {
    exigirRolEn(req.auth, id, [...GESTION]);
    await this.comunidad.editarReto({ perfilId: req.auth.perfilId }, id, rid, parse(retoEditarSchema, body));
  }
}
