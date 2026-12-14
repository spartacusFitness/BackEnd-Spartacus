import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard, type AuthedRequest } from '../auth/auth.guard.js';
import { parse } from '../auth/auth.schemas.js';
import { exigirRolEn, sedesCon, tieneRolEn } from '../common/permisos.js';
import { ChecadorService } from './checador.service.js';
import { abrirSchema, checadorCrearSchema, checadorEditarSchema, rostroSchema } from './checador.schemas.js';

const GESTION = ['admin', 'encargado'] as const;
const STAFF = ['admin', 'encargado', 'recepcion'] as const;

/** Administración de checadores y bitácora de accesos (admin y encargado de la sede). */
@Controller('checadores')
@UseGuards(AuthGuard)
export class ChecadorController {
  constructor(private readonly checador: ChecadorService) {}

  /** GET /checadores?sedeId= — equipos con su estado (en línea, usuarios, cola). */
  @Get()
  listar(@Req() req: AuthedRequest, @Query('sedeId') sedeId?: string) {
    const mias = sedesCon(req.auth, [...GESTION]);
    if (mias !== null && !mias.length) throw new ForbiddenException('No tienes permiso.');
    if (sedeId) {
      exigirRolEn(req.auth, sedeId, [...GESTION]);
      return this.checador.listar([sedeId]);
    }
    return this.checador.listar(mias);
  }

  /** POST /checadores — registra un equipo (número de serie) en una sede. */
  @Post()
  registrar(@Req() req: AuthedRequest, @Body() body: unknown) {
    const input = parse(checadorCrearSchema, body);
    exigirRolEn(req.auth, input.sedeId, [...GESTION]);
    return this.checador.registrar({ perfilId: req.auth.perfilId }, input);
  }

  @Patch(':sn')
  editar(@Req() req: AuthedRequest, @Param('sn') sn: string, @Body() body: unknown) {
    const input = parse(checadorEditarSchema, body);
    return this.checador.editar({ perfilId: req.auth.perfilId }, sn, sedesCon(req.auth, [...GESTION]), input);
  }

  /** GET /checadores/aperturas/:sedeId — aperturas de puerta desde recepción (las sospechosas resaltadas). */
  @Get('aperturas/:sedeId')
  aperturas(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Query('limite') limite?: string) {
    exigirRolEn(req.auth, sedeId, [...GESTION]);
    return this.checador.aperturas(sedeId, Number(limite) || 200);
  }

  /** GET /checadores/accesos/:sedeId — bitácora de accesos por el checador. */
  @Get('accesos/:sedeId')
  accesos(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Query('limite') limite?: string) {
    exigirRolEn(req.auth, sedeId, [...GESTION]);
    return this.checador.accesos(sedeId, Number(limite) || 200);
  }
}

/** Rostro del socio para el checador: lo toma recepción desde el sistema (nunca en la tablet). */
@Controller('recepcion/:sedeId/socios/:perfilId/rostro')
@UseGuards(AuthGuard)
export class RostroController {
  constructor(private readonly checador: ChecadorService) {}

  private permiso(req: AuthedRequest, sedeId: string) {
    if (!tieneRolEn(req.auth, sedeId, [...STAFF])) throw new ForbiddenException('No tienes permiso en esta sede.');
    return { perfilId: req.auth.perfilId };
  }

  /** GET — si tiene rostro y si ya está en cada checador de la sede. */
  @Get()
  estado(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Param('perfilId') perfilId: string) {
    this.permiso(req, sedeId);
    return this.checador.estadoRostro(sedeId, perfilId);
  }

  /** POST /subida — enlace firmado para subir la foto (JPEG) al bucket privado. */
  @Post('subida')
  subida(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Param('perfilId') perfilId: string) {
    this.permiso(req, sedeId);
    return this.checador.urlSubidaRostro(sedeId, perfilId);
  }

  /** POST /reponer — vuelve a cargar al checador a un socio que borraron a mano en la tablet. */
  @Post('reponer')
  reponer(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Param('perfilId') perfilId: string) {
    return this.checador.reponerEnChecador(this.permiso(req, sedeId), sedeId, perfilId);
  }

  /** POST — guarda la foto subida y la manda a los checadores de la sede. */
  @Post()
  guardar(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Param('perfilId') perfilId: string, @Body() body: unknown) {
    const actor = this.permiso(req, sedeId);
    const { path } = parse(rostroSchema, body);
    return this.checador.guardarRostro(actor, sedeId, perfilId, path);
  }
}

/** Recepción: abrir la puerta desde el sistema y avisos de quién entra por el checador. */
@Controller('recepcion/:sedeId/checador')
@UseGuards(AuthGuard)
export class RecepcionChecadorController {
  constructor(private readonly checador: ChecadorService) {}

  private permiso(req: AuthedRequest, sedeId: string) {
    if (!tieneRolEn(req.auth, sedeId, [...STAFF])) throw new ForbiddenException('No tienes permiso en esta sede.');
    return { perfilId: req.auth.perfilId };
  }

  /** GET — checadores, pases de visita pendientes y si hay que esperar para volver a abrir. */
  @Get()
  lista(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string) {
    this.permiso(req, sedeId);
    return this.checador.puertaRecepcion(sedeId, !tieneRolEn(req.auth, sedeId, ['admin', 'encargado']));
  }

  /** POST /abrir { motivo, … } — abre la puerta (queda en la bitácora con quién, a quién y por qué). */
  @Post('abrir')
  abrir(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Body() body: unknown) {
    const actor = this.permiso(req, sedeId);
    const input = parse(abrirSchema, body ?? {});
    // Recepción abre solo con su turno abierto (responsable con nombre); admin y encargado pueden sin turno.
    const exigirTurno = !tieneRolEn(req.auth, sedeId, ['admin', 'encargado']);
    return this.checador.abrirPuerta(actor, sedeId, input, { exigirTurno });
  }

  @Get('abrir/:id')
  estadoAbrir(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Param('id') id: string) {
    this.permiso(req, sedeId);
    return this.checador.estadoAbrir(sedeId, Number(id) || 0);
  }

  /** GET /accesos?despues=<id> — accesos nuevos para el aviso en pantalla. */
  @Get('accesos')
  accesos(@Req() req: AuthedRequest, @Param('sedeId') sedeId: string, @Query('despues') despues?: string) {
    this.permiso(req, sedeId);
    const n = despues === undefined || despues === '' ? null : Number(despues);
    return this.checador.accesosRecientes(sedeId, n !== null && Number.isInteger(n) && n >= 0 ? n : null);
  }
}

/** El propio socio registra su rostro desde la app (solo la primera vez y con membresía vigente). */
@Controller('yo/rostro')
@UseGuards(AuthGuard)
export class YoRostroController {
  constructor(private readonly checador: ChecadorService) {}

  private sede(req: AuthedRequest) {
    const sedeId = req.auth.roles.find((r) => r.rol === 'socio')?.sedeId;
    if (!sedeId) throw new ForbiddenException('No eres socio de ninguna sede.');
    return sedeId;
  }

  @Get()
  estado(@Req() req: AuthedRequest) {
    return this.checador.estadoRostroSocio(this.sede(req), req.auth.perfilId);
  }

  @Post('subida')
  subida(@Req() req: AuthedRequest) {
    return this.checador.urlSubidaRostroSocio(this.sede(req), req.auth.perfilId);
  }

  @Post()
  guardar(@Req() req: AuthedRequest, @Body() body: unknown) {
    const { path } = parse(rostroSchema, body);
    return this.checador.guardarRostroSocio(this.sede(req), req.auth.perfilId, path);
  }
}
