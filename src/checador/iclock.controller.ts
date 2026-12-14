import { Controller, Get, Header, HttpCode, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { ChecadorService } from './checador.service.js';

type RawReq = Request & { rawBody?: Buffer };

/** Cuerpo tal cual: el equipo manda text/plain u octet-stream, que Nest no interpreta. */
async function cuerpo(req: RawReq): Promise<string> {
  // json/urlencoded ya los leyó Nest (y con rawBody: true guardó los bytes); lo demás sigue en el stream.
  if (req.rawBody) return req.rawBody.toString('utf8');
  if (req.readableEnded) return '';
  const partes: Buffer[] = [];
  for await (const p of req) partes.push(p as Buffer);
  return Buffer.concat(partes).toString('utf8');
}

/**
 * Protocolo PUSH de ZKTeco: el checador llama aquí (no hay sesión ni firma; se identifica con su
 * número de serie y, opcionalmente, su IP). Las respuestas son texto plano.
 */
@Controller('iclock')
export class IclockController {
  constructor(private readonly checador: ChecadorService) {}

  private async equipo(req: RawReq, sn: string | undefined) {
    const c = await this.checador.equipo(sn ?? null, req.ip);
    if (!c) throw new UnauthorizedException('Checador no registrado');
    return c;
  }

  /** GET /iclock/cdata?SN=…&options=all — saludo inicial: el equipo pide su configuración. */
  @Get('cdata')
  @Header('Content-Type', 'text/plain')
  async saludo(@Req() req: RawReq, @Query('SN') sn?: string) {
    return this.checador.opciones(await this.equipo(req, sn));
  }

  /** POST /iclock/cdata?SN=…&table=ATTLOG|OPERLOG|options — checadas, usuarios y datos del equipo. */
  @Post('cdata')
  @HttpCode(200)
  @Header('Content-Type', 'text/plain')
  async datos(@Req() req: RawReq, @Query('SN') sn?: string, @Query('table') tabla?: string, @Query('Stamp') stamp?: string) {
    const c = await this.equipo(req, sn);
    const texto = await cuerpo(req);
    switch ((tabla ?? '').toUpperCase()) {
      case 'ATTLOG':
        return `OK: ${await this.checador.recibirChecadas(c, texto, stamp ?? null)}`;
      case 'OPERLOG':
      case 'USERINFO':
      case 'BIODATA':
      case 'BIOPHOTO':
      case 'FACE':
        // Usuarios ("USER PIN=…") y caras ("BIODATA Pin=…") pueden venir aquí: se leen ambos.
        return `OK: ${await this.checador.recibirUsuarios(c, texto, (tabla ?? '').toUpperCase() === 'OPERLOG' ? stamp ?? null : null)}`;
      case 'OPTIONS':
        await this.checador.recibirOpciones(c, texto);
        return 'OK';
      default:
        return 'OK';
    }
  }

  /** POST /iclock/querydata — respuesta a DATA QUERY (usuarios o caras), en firmwares que la usan. */
  @Post('querydata')
  @HttpCode(200)
  @Header('Content-Type', 'text/plain')
  async consulta(@Req() req: RawReq, @Query('SN') sn?: string) {
    const c = await this.equipo(req, sn);
    const n = await this.checador.recibirUsuarios(c, await cuerpo(req), null);
    return `OK: ${n}`;
  }

  /** GET /iclock/getrequest?SN=… — el equipo pregunta si hay comandos (cada pocos segundos). */
  @Get('getrequest')
  @Header('Content-Type', 'text/plain')
  async comandos(@Req() req: RawReq, @Query('SN') sn?: string, @Query('INFO') info?: string) {
    return this.checador.pedirComandos(await this.equipo(req, sn), info ?? null);
  }

  /** POST /iclock/devicecmd?SN=… — resultado de los comandos. */
  @Post('devicecmd')
  @HttpCode(200)
  @Header('Content-Type', 'text/plain')
  async resultado(@Req() req: RawReq, @Query('SN') sn?: string) {
    await this.checador.recibirRespuestas(await this.equipo(req, sn), await cuerpo(req));
    return 'OK';
  }

  @Get('ping')
  @Header('Content-Type', 'text/plain')
  async ping(@Req() req: RawReq, @Query('SN') sn?: string) {
    await this.equipo(req, sn);
    return 'OK';
  }
}
