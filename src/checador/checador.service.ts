import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { BitacoraService } from '../common/bitacora.service.js';
import { aFecha, finDelDia, hoy, sumarDias, ymd } from '../common/fechas.js';
import { config } from '../config.js';
import { GymService, type Actor } from '../gym/gym.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { cmd, horaEquipo, leerChecadas, leerInfo, leerRespuestas, leerRostros, leerUsuarios, opciones, PIN_INICIAL } from './zk-protocolo.js';

type ChecadorFila = NonNullable<Awaited<ReturnType<PrismaService['db']['orm']['public']['Checador']['first']>>>;

/** Bucket PRIVADO con las fotos de rostro (dato biométrico: solo el backend las lee). */
const BUCKET = 'rostros';
/** Cada cuánto se compara lo que hay en el equipo contra los socios vigentes. */
const SYNC_MS = 30_000;
/** Un comando enviado sin respuesta en este tiempo se vuelve a mandar (hasta 3 veces). */
const REINTENTO_MS = 2 * 60_000;
const MAX_INTENTOS = 3;
/** Cada cuánto, como máximo, se pide al equipo su lista completa de usuarios. */
const INVENTARIO_MS = 2 * 60_000;
/** Checadas más viejas que esto se guardan en la bitácora pero ya no suman asistencia. */
const DIAS_ASISTENCIA_ATRASADA = 7;
/** El equipo se considera en línea si llamó en este tiempo (consulta cada pocos segundos). */
export const EN_LINEA_MS = 2 * 60_000;
/** Una orden de abrir que el equipo no recogió en este tiempo se descarta (nunca se abre tarde). */
const ABRIR_VIGENCIA_MS = 20_000;
/** Recepción solo ve en el aviso los accesos de los últimos minutos (no lo atrasado al reconectar). */
const AVISO_RECIENTE_MS = 3 * 60_000;
/** Pasar la cara otra vez antes de esto no cuenta como otra entrada (queda como "repetido"). */
export const REPETIDO_MS = 2 * 60_000;
/** Tiempo mínimo entre dos aperturas de puerta desde recepción. */
export const ESPERA_APERTURA_MS = 20_000;
/** Más aperturas manuales que esto en una hora se marcan como sospechosas. */
const MANUALES_POR_HORA = 3;

export type MotivoApertura = 'visita' | 'socio' | 'proveedor' | 'personal' | 'emergencia' | 'otro';

const storage = (ruta: string, init: { method?: string; body?: string; json?: boolean } = {}) =>
  fetch(`${config.supabase.url}/storage/v1/${ruta}`, {
    method: init.method ?? 'GET',
    body: init.body,
    headers: {
      apikey: config.supabase.secretKey,
      Authorization: `Bearer ${config.supabase.secretKey}`,
      ...(init.json ? { 'Content-Type': 'application/json' } : {}),
    },
  });

const protegidos = (c: ChecadorFila) => new Set(c.pinsProtegidos.split(',').map((p) => p.trim()).filter(Boolean));

/**
 * Checador facial ZKTeco por protocolo PUSH. El equipo abre la puerta por su cuenta, así que el
 * sistema mantiene dentro SOLO a los socios con membresía vigente en su sede y foto de rostro, y
 * borra a cualquier otro usuario (salvo los PINs protegidos, que son los administradores del equipo).
 */
@Injectable()
export class ChecadorService {
  private readonly log = new Logger('Checador');
  private readonly ultimoSync = new Map<string, number>();
  private readonly ultimaConexion = new Map<string, number>();
  private readonly cache = new Map<string, { hasta: number; c: Promise<ChecadorFila | null> }>();
  /** El equipo reportó menos usuarios o caras que antes: revisar ya, sin esperar el intervalo. */
  private readonly bajoConteo = new Set<string>();
  private readonly ultimaConsultaRostros = new Map<string, number>();
  /** PINs con cara que el equipo mandó desde que se le pidió la lista de rostros. */
  private readonly rostrosVistos = new Map<string, Set<string>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly gym: GymService,
    private readonly bitacora: BitacoraService,
  ) {}

  private get orm() {
    return this.prisma.db.orm.public;
  }

  /* ---------------- Identificar el equipo ---------------- */

  private fila(sn: string) {
    let e = this.cache.get(sn);
    if (!e || e.hasta < Date.now()) {
      const c = this.orm.Checador.first({ sn });
      e = { hasta: Date.now() + 30_000, c };
      this.cache.set(sn, e);
      c.catch(() => this.cache.delete(sn));
    }
    return e.c;
  }

  private invalidar(sn: string) {
    this.cache.delete(sn);
  }

  /** El equipo que llama: registrado, activo y (si se configuró) desde su IP. Si no, null. */
  async equipo(sn: string | null, ip: string | undefined): Promise<ChecadorFila | null> {
    if (!sn) return null;
    const c = await this.fila(sn);
    if (!c || !c.activo) {
      this.log.warn(`Petición de un checador no registrado o inactivo: SN=${sn} IP=${ip}`);
      return null;
    }
    if (c.ipPermitida && ip?.replace(/^::ffff:/, '') !== c.ipPermitida) {
      this.log.warn(`Checador ${sn} llamó desde ${ip}, se esperaba ${c.ipPermitida}`);
      return null;
    }
    const ahora = Date.now();
    if ((this.ultimaConexion.get(sn) ?? 0) < ahora - 60_000) {
      this.ultimaConexion.set(sn, ahora);
      await this.orm.Checador.where({ sn }).update({ ultimaConexion: new Date(), ip: ip?.replace(/^::ffff:/, '') ?? null });
    }
    return c;
  }

  /* ---------------- Lo que manda el equipo ---------------- */

  opciones(c: ChecadorFila) {
    return opciones(c.sn, c.attlogStamp, c.operlogStamp);
  }

  /** POST cdata?table=options: datos del equipo ("Clave=valor" separados por coma). */
  async recibirOpciones(c: ChecadorFila, cuerpo: string) {
    const kv = new Map(
      cuerpo.split(/[,\r\n]+/).map((p) => {
        const i = p.indexOf('=');
        return [p.slice(0, i).replace(/^~/, '').trim(), p.slice(i + 1).trim()] as const;
      }),
    );
    const n = (k: string) => (kv.has(k) && Number.isFinite(Number(kv.get(k))) ? Number(kv.get(k)) : null);
    await this.orm.Checador.where({ sn: c.sn }).update({ firmware: kv.get('FWVersion') ?? c.firmware, usuarios: n('UserCount'), rostros: n('FaceCount') });
    this.invalidar(c.sn);
  }

  /** POST cdata?table=ATTLOG: checadas. Cada una va a la bitácora de accesos; la primera del día suma asistencia. */
  async recibirChecadas(c: ChecadorFila, cuerpo: string, stamp: string | null) {
    // Lo que el equipo traía de antes de registrarse en el sistema (pruebas, otro software) no se importa.
    const checadas = leerChecadas(cuerpo).filter((x) => horaEquipo(x.horaLocal)!.getTime() >= c.createdAt.getTime());
    if (checadas.length) {
      // Si el equipo reenvía algo que ya teníamos, el índice único (sn, pin, hora) lo descarta.
      const nuevas = await this.orm.AccesoChecador.createAll(
        checadas.map((x) => ({ sn: c.sn, sedeId: c.sedeId, pin: x.pin, hora: horaEquipo(x.horaLocal)!, verificacion: x.verificacion })),
        { onConflict: 'skip', conflictOn: ['sn', 'pin', 'hora'] },
      );
      for (const a of nuevas) {
        try {
          await this.procesarAcceso(c, a);
        } catch (err) {
          this.log.error(`No se pudo procesar el acceso #${a.id}: ${(err as Error).message}`);
        }
      }
    }
    if (stamp && stamp !== c.attlogStamp) {
      await this.orm.Checador.where({ sn: c.sn }).update({ attlogStamp: stamp });
      this.invalidar(c.sn);
    }
    return checadas.length;
  }

  private async procesarAcceso(c: ChecadorFila, a: { id: number; pin: string; hora: Date }) {
    // Volvió a pasar la cara en menos de 2 minutos: queda en la bitácora, pero no es otra entrada.
    const previo = await this.orm.AccesoChecador.where({ sn: c.sn, pin: a.pin })
      .where((x) => x.id.neq(a.id))
      .where((x) => x.hora.gte(new Date(a.hora.getTime() - REPETIDO_MS)))
      .where((x) => x.hora.lte(a.hora))
      .select('id')
      .first();
    if (previo) await this.orm.AccesoChecador.where({ id: a.id }).update({ repetido: true });

    const n = Number(a.pin);
    const perfil = Number.isInteger(n) && n >= PIN_INICIAL ? await this.orm.Perfil.where({ pinChecador: n }).select('id').first() : null;

    if (!perfil) {
      if (protegidos(c).has(a.pin)) return; // administrador del equipo: queda en la bitácora de accesos sin alerta
      await this.orm.AccesoChecador.where({ id: a.id }).update({ alerta: 'ajeno' });
      await this.bitacora.registrar({ sedeId: c.sedeId, accion: 'checador.acceso_ajeno', entidad: 'AccesoChecador', entidadId: a.id, datos: { sn: c.sn, pin: a.pin, hora: a.hora } });
      return;
    }

    const dia = hoy(a.hora);
    await this.orm.AccesoChecador.where({ id: a.id }).update({ perfilId: perfil.id });
    if (previo) return;
    if (dia < sumarDias(hoy(), -DIAS_ASISTENCIA_ATRASADA)) return;

    const desde = new Date(`${dia}T00:00:00-06:00`);
    const [vigente, yaVino] = await Promise.all([
      this.gym.membresiaVigente(perfil.id, c.sedeId, dia),
      this.orm.Asistencia.where({ perfilId: perfil.id, sedeId: c.sedeId, resultado: 'permitida' })
        .where((x) => x.createdAt.gte(desde))
        .where((x) => x.createdAt.lte(finDelDia(dia)))
        .select('id')
        .first(),
    ]);

    if (!vigente) {
      // El equipo lo dejó pasar pero ya no tenía membresía (p. ej. venció y aún no se borraba): alerta.
      await this.orm.AccesoChecador.where({ id: a.id }).update({ alerta: 'sin_membresia' });
      const asis = await this.orm.Asistencia.create({ perfilId: perfil.id, sedeId: c.sedeId, origen: 'facial', resultado: 'rechazada_sin_membresia', turnoId: null, createdAt: a.hora });
      await this.bitacora.registrar({ sedeId: c.sedeId, accion: 'checador.acceso_sin_membresia', entidad: 'Asistencia', entidadId: asis.id, datos: { sn: c.sn, perfilId: perfil.id, hora: a.hora } });
      this.ultimoSync.delete(c.sn); // que la próxima consulta lo saque del equipo
      return;
    }
    if (yaVino) return; // asistencia y racha cuentan una vez al día; el acceso ya quedó registrado

    await this.orm.Asistencia.create({ perfilId: perfil.id, sedeId: c.sedeId, origen: 'facial', resultado: 'permitida', turnoId: null, createdAt: a.hora });
    await this.orm.AccesoChecador.where({ id: a.id }).update({ contado: true });
  }

  /** POST cdata?table=OPERLOG (o querydata): usuarios que hay en el equipo. */
  async recibirUsuarios(c: ChecadorFila, cuerpo: string, stamp: string | null) {
    const vistos = this.rostrosVistos.get(c.sn);
    if (vistos) for (const pin of leerRostros(cuerpo)) vistos.add(pin);
    const usuarios = leerUsuarios(cuerpo);
    if (usuarios.length) {
      const pins = usuarios.map((u) => u.pin);
      const nums = pins.map(Number).filter((n) => Number.isInteger(n) && n >= PIN_INICIAL);
      const perfiles = nums.length ? await this.orm.Perfil.where((p) => p.pinChecador.in(nums)).select('id', 'pinChecador').all() : [];
      const perfilDe = new Map(perfiles.map((p) => [String(p.pinChecador), p.id]));
      // En lote: solo entran los que no conocíamos (el índice único (sn, pin) descarta el resto).
      const nuevos = await this.orm.ChecadorUsuario.createAll(
        [...new Map(usuarios.map((u) => [u.pin, u])).values()].map((u) => ({ sn: c.sn, pin: u.pin, nombre: u.nombre, perfilId: perfilDe.get(u.pin) ?? null, rostroEn: null })),
        { onConflict: 'skip', conflictOn: ['sn', 'pin'] },
      );
      // Los que ya conocíamos se "tocan" (updatedAt) para saber que siguen en el equipo; al terminar
      // una consulta completa, los que no se tocaron ya no existen allá (ver recibirRespuestas).
      const yaConocidos = pins.filter((p) => !nuevos.some((n) => n.pin === p));
      if (yaConocidos.length) {
        await this.orm.ChecadorUsuario.where({ sn: c.sn }).where((u) => u.pin.in(yaConocidos)).updateAll({ updatedAt: new Date() });
      }
      const prot = protegidos(c);
      for (const u of nuevos) {
        // Alguien dio de alta un usuario directo en la tablet (después del primer inventario): alerta.
        if (c.inventarioEn && !prot.has(u.pin) && !u.perfilId) {
          await this.bitacora.registrar({ sedeId: c.sedeId, accion: 'checador.alta_manual', entidad: 'Checador', entidadId: c.sn, datos: { pin: u.pin, nombre: u.nombre } });
        }
      }
      this.ultimoSync.delete(c.sn);
    }
    if (stamp && stamp !== c.operlogStamp) {
      await this.orm.Checador.where({ sn: c.sn }).update({ operlogStamp: stamp });
      this.invalidar(c.sn);
    }
    return cuerpo.split(/\r?\n/).filter((l) => l.trim()).length;
  }

  /* ---------------- Comandos ---------------- */

  /** GET getrequest: el equipo pide trabajo. Se sincroniza (cada 30 s) y se le mandan comandos. */
  async pedirComandos(c: ChecadorFila, infoParam: string | null) {
    const info = leerInfo(infoParam);
    if (info && (info.usuarios !== c.usuarios || info.rostros !== c.rostros || (info.firmware && info.firmware !== c.firmware))) {
      // Si bajó el número de usuarios o caras, alguien borró algo en la tablet: revisar de inmediato.
      if ((info.usuarios !== null && c.usuarios !== null && info.usuarios < c.usuarios) || (info.rostros !== null && c.rostros !== null && info.rostros < c.rostros)) {
        this.bajoConteo.add(c.sn);
        this.ultimoSync.delete(c.sn);
      }
      await this.orm.Checador.where({ sn: c.sn }).update({ usuarios: info.usuarios, rostros: info.rostros, firmware: info.firmware ?? c.firmware });
      this.invalidar(c.sn);
      c = { ...c, usuarios: info.usuarios, rostros: info.rostros };
    }

    if ((this.ultimoSync.get(c.sn) ?? 0) < Date.now() - SYNC_MS) {
      this.ultimoSync.set(c.sn, Date.now());
      try {
        await this.sincronizar(c);
      } catch (err) {
        this.ultimoSync.delete(c.sn);
        this.log.error(`No se pudo sincronizar ${c.sn}: ${(err as Error).message}`);
      }
    }
    return this.despachar(c);
  }

  /** Compara el equipo contra los socios vigentes con rostro y encola altas, fotos y bajas. */
  async sincronizar(c: ChecadorFila) {
    const dia = aFecha(hoy());
    const [vigentes, inventario, abiertos, rechazos] = await Promise.all([
      this.orm.Membresia.where({ sedeId: c.sedeId })
        .where((m) => m.inicio.lte(dia))
        .where((m) => m.fin.gte(dia))
        .where((m) => m.canceladaEn.isNull())
        .select('perfilId')
        .all(),
      this.orm.ChecadorUsuario.where({ sn: c.sn }).all(),
      this.orm.ComandoChecador.where({ sn: c.sn }).where((k) => k.estado.in(['pendiente', 'enviado'])).select('tipo', 'pin').all(),
      this.orm.ComandoChecador.where({ sn: c.sn, tipo: 'rostro', estado: 'error' }).select('pin', 'comando').all(),
    ]);
    const ids = [...new Set(vigentes.map((v) => v.perfilId))];
    const perfiles = ids.length
      ? await this.orm.Perfil.where((p) => p.id.in(ids))
          .where((p) => p.rostroPath.isNotNull())
          .where((p) => p.pinChecador.isNotNull())
          .select('id', 'nombre', 'email', 'pinChecador', 'rostroEn')
          .all()
      : [];

    const enCurso = new Set(abiertos.map((k) => `${k.tipo}:${k.pin ?? ''}`));
    // Una foto que el equipo ya rechazó no se reintenta hasta que recepción tome otra.
    const rechazada = new Set(rechazos.map((r) => `${r.pin}:${r.comando}`));
    const inv = new Map(inventario.map((u) => [u.pin, u]));
    // Los que se borraron a mano en la tablet ya no están allá (cuenta) o están sin cara (rostro).
    const enEquipo = inventario.filter((u) => u.quitado !== 'cuenta');
    const prot = protegidos(c);
    const nuevos: { sn: string; tipo: string; pin: string | null; perfilId: string | null; comando: string | null }[] = [];

    const deseados = new Set<string>();
    for (const p of perfiles) {
      const pin = String(p.pinChecador);
      deseados.add(pin);
      const fila = inv.get(pin);
      // Borrado a mano en la tablet: se respeta hasta que recepción lo vuelva a cargar.
      if (fila?.quitado) continue;
      const version = p.rostroEn?.toISOString() ?? '';
      if (!fila && !enCurso.has(`alta:${pin}`)) {
        nuevos.push({ sn: c.sn, tipo: 'alta', pin, perfilId: p.id, comando: cmd.alta(pin, p.nombre ?? p.email) });
      }
      const fotoAlDia = fila?.rostroEn && p.rostroEn && fila.rostroEn.getTime() >= p.rostroEn.getTime();
      if (!fotoAlDia && !enCurso.has(`rostro:${pin}`) && !rechazada.has(`${pin}:${version}`)) {
        // Foto nueva: se vuelve a mandar también el usuario (es idempotente), por si alguien lo borró
        // directo en la tablet y el inventario aún no se entera.
        if (fila && !enCurso.has(`alta:${pin}`)) {
          nuevos.push({ sn: c.sn, tipo: 'alta', pin, perfilId: p.id, comando: cmd.alta(pin, p.nombre ?? p.email) });
        }
        // El texto se arma al enviarlo (lleva la foto); aquí solo se guarda la versión.
        nuevos.push({ sn: c.sn, tipo: 'rostro', pin, perfilId: p.id, comando: version });
      }
    }
    for (const u of enEquipo) {
      if (deseados.has(u.pin) || prot.has(u.pin) || enCurso.has(`baja:${u.pin}`)) continue;
      nuevos.push({ sn: c.sn, tipo: 'baja', pin: u.pin, perfilId: u.perfilId, comando: cmd.baja(u.pin) });
    }

    // Si el equipo dice tener más/menos usuarios de los que conocemos, se le pide la lista completa.
    const ahora = Date.now();
    const urge = this.bajoConteo.has(c.sn);
    if (c.usuarios !== null && (urge || c.usuarios !== enEquipo.length) && !enCurso.has('consulta:') && (urge || !c.inventarioEn || c.inventarioEn.getTime() < ahora - INVENTARIO_MS)) {
      nuevos.push({ sn: c.sn, tipo: 'consulta', pin: null, perfilId: null, comando: cmd.consultarUsuarios() });
      await this.orm.Checador.where({ sn: c.sn }).update({ inventarioEn: new Date() });
      this.invalidar(c.sn);
    }
    // Caras: si el equipo tiene menos de las que le mandamos (o acaba de bajar), se le pide la lista.
    const conCara = enEquipo.filter((u) => u.rostroEn && u.perfilId).length;
    const faltanCaras = c.rostros !== null && c.rostros < conCara;
    if ((urge || faltanCaras) && conCara > 0 && !enCurso.has('consulta_rostros:') && (urge || (this.ultimaConsultaRostros.get(c.sn) ?? 0) < ahora - INVENTARIO_MS)) {
      this.ultimaConsultaRostros.set(c.sn, ahora);
      nuevos.push({ sn: c.sn, tipo: 'consulta_rostros', pin: null, perfilId: null, comando: cmd.consultarRostros() });
    }
    this.bajoConteo.delete(c.sn);

    if (nuevos.length) {
      await this.orm.ComandoChecador.createAll(nuevos.map((k) => ({ ...k, estado: 'pendiente', intentos: 0 })));
      const cuenta = (t: string) => nuevos.filter((k) => k.tipo === t).length;
      this.log.log(`${c.sn}: ${cuenta('alta')} altas, ${cuenta('rostro')} fotos, ${cuenta('baja')} bajas${cuenta('consulta') ? ', consulta de usuarios' : ''}`);
    }
  }

  /** Arma la respuesta de getrequest: hasta 20 comandos chicos, o una sola foto (es pesada). */
  private async despachar(c: ChecadorFila) {
    const limite = new Date(Date.now() - REINTENTO_MS);
    const colgados = await this.orm.ComandoChecador.where({ sn: c.sn, estado: 'enviado' }).where((k) => k.enviadoEn.lt(limite)).all();
    for (const k of colgados) {
      // Abrir la puerta nunca se reintenta: abrir minutos después sería peligroso.
      await this.orm.ComandoChecador.where({ id: k.id }).update({ estado: k.tipo === 'abrir' || k.intentos >= MAX_INTENTOS ? 'error' : 'pendiente' });
    }
    await this.orm.ComandoChecador.where({ sn: c.sn, tipo: 'abrir', estado: 'pendiente' })
      .where((k) => k.createdAt.lt(new Date(Date.now() - ABRIR_VIGENCIA_MS)))
      .updateAll({ estado: 'error', respondidoEn: new Date() });

    // Abrir la puerta va antes que todo (incluso antes de una foto pesada).
    const [abrir, cola] = await Promise.all([
      this.orm.ComandoChecador.where({ sn: c.sn, tipo: 'abrir', estado: 'pendiente' }).orderBy((k) => k.id.asc()).limit(1).all(),
      this.orm.ComandoChecador.where({ sn: c.sn, estado: 'pendiente' }).where((k) => k.tipo.neq('abrir')).orderBy((k) => k.id.asc()).limit(20).all(),
    ]);
    const pendientes = [...abrir, ...cola];
    const lineas: string[] = [];
    const enviados: number[] = [];
    for (const k of pendientes) {
      if (k.tipo === 'rostro') {
        if (lineas.length) break; // la foto va sola en su propia respuesta
        const texto = await this.comandoRostro(k);
        if (!texto) continue;
        lineas.push(`C:${k.id}:${texto}`);
        enviados.push(k.id);
        break;
      }
      if (!k.comando) continue;
      lineas.push(`C:${k.id}:${k.comando}`);
      enviados.push(k.id);
      if (k.tipo === 'consulta_rostros') this.rostrosVistos.set(c.sn, new Set());
    }
    if (!enviados.length) return 'OK';
    await this.orm.ComandoChecador.where((k) => k.id.in(enviados)).updateAll({ estado: 'enviado', enviadoEn: new Date() });
    for (const k of pendientes.filter((p) => enviados.includes(p.id))) {
      await this.orm.ComandoChecador.where({ id: k.id }).update({ intentos: k.intentos + 1 });
    }
    return lineas.join('\n') + '\n';
  }

  /** Lee la foto del socio de Storage y arma el comando BIOPHOTO. Si ya no hay foto, cancela. */
  private async comandoRostro(k: { id: number; pin: string | null; perfilId: string | null }) {
    const p = k.perfilId ? await this.orm.Perfil.where({ id: k.perfilId }).select('rostroPath').first() : null;
    if (!p?.rostroPath || !k.pin) {
      await this.orm.ComandoChecador.where({ id: k.id }).update({ estado: 'error', codigo: null, respondidoEn: new Date() });
      return null;
    }
    const res = await storage(`object/${BUCKET}/${p.rostroPath}`);
    if (!res.ok) {
      this.log.error(`No se pudo leer la foto ${p.rostroPath}: ${res.status}`);
      return null; // se queda pendiente; se reintenta en la próxima consulta
    }
    return cmd.rostro(k.pin, Buffer.from(await res.arrayBuffer()).toString('base64'));
  }

  /** POST devicecmd: el equipo responde cómo le fue con cada comando. */
  async recibirRespuestas(c: ChecadorFila, cuerpo: string) {
    for (const r of leerRespuestas(cuerpo)) {
      const k = await this.orm.ComandoChecador.where({ id: r.id, sn: c.sn }).first();
      if (!k) continue;
      const ok = r.codigo === 0;
      await this.orm.ComandoChecador.where({ id: k.id }).update({ estado: ok ? 'ok' : 'error', codigo: r.codigo, respondidoEn: new Date() });
      if (k.tipo === 'consulta' && ok && k.enviadoEn) await this.podarInventario(c, k.enviadoEn);
      if (k.tipo === 'consulta_rostros') await this.podarRostros(c, ok, k.enviadoEn);
      if (k.tipo === 'abrir') await this.respuestaAbrir(c, k, r.codigo);
      if (!k.pin) continue;
      const llave = { sn: c.sn, pin: k.pin };
      if (k.tipo === 'alta' && ok) {
        await this.orm.ChecadorUsuario.upsert({ create: { ...llave, perfilId: k.perfilId, nombre: null, rostroEn: null }, update: { perfilId: k.perfilId }, conflictOn: llave });
      } else if (k.tipo === 'rostro' && ok) {
        await this.orm.ChecadorUsuario.where(llave).update({ rostroEn: k.comando ? new Date(k.comando) : new Date() });
      } else if (k.tipo === 'rostro') {
        await this.bitacora.registrar({ sedeId: c.sedeId, accion: 'checador.rostro_rechazado', entidad: 'Perfil', entidadId: k.perfilId ?? k.pin, datos: { sn: c.sn, codigo: r.codigo } });
      } else if (k.tipo === 'baja') {
        // Aunque falle (p. ej. ya no existía), se quita del inventario; la próxima consulta lo corrige.
        // Si estaba marcado como borrado a mano, se conserva la marca (sigue sin reponerse solo).
        const fila = await this.orm.ChecadorUsuario.where(llave).first();
        if (fila?.quitado) await this.orm.ChecadorUsuario.where(llave).update({ quitado: 'cuenta', rostroEn: null });
        else await this.orm.ChecadorUsuario.where(llave).deleteAll();
        if (ok) await this.bitacora.registrar({ sedeId: c.sedeId, accion: 'checador.baja', entidad: 'Checador', entidadId: c.sn, datos: { pin: k.pin, perfilId: k.perfilId } });
      }
    }
  }

  /**
   * Tras una consulta completa (DATA QUERY USERINFO), el equipo ya mandó TODOS sus usuarios: los que
   * no aparecieron (no se tocaron desde que se envió la consulta) se borraron allá, p. ej. a mano en
   * la tablet. Se quitan del inventario para que la sincronización los vuelva a mandar si son socios.
   */
  private async podarInventario(c: ChecadorFila, enviadoEn: Date) {
    const corte = new Date(enviadoEn.getTime() - 2000); // margen por diferencia de reloj app/base
    const filas = (await this.orm.ChecadorUsuario.where({ sn: c.sn }).all()).filter((u) => u.quitado !== 'cuenta');
    // Si no llegó ningún usuario y el equipo dice tener alguno, la lista no llegó completa: no se poda.
    if (!filas.some((u) => u.updatedAt.getTime() >= corte.getTime()) && (c.usuarios ?? 0) > 0) return;
    const faltan = filas.filter((u) => u.updatedAt.getTime() < corte.getTime());
    if (faltan.length) {
      // Socios: se marcan (el perfil muestra "sin cuenta en el checador" y no se reponen solos).
      // Usuarios ajenos al sistema: simplemente se olvidan.
      const socios = faltan.filter((u) => u.perfilId);
      const ajenos = faltan.filter((u) => !u.perfilId);
      if (socios.length) {
        await this.orm.ChecadorUsuario.where((u) => u.id.in(socios.map((x) => x.id))).updateAll({ quitado: 'cuenta', quitadoEn: new Date(), rostroEn: null });
      }
      if (ajenos.length) await this.orm.ChecadorUsuario.where((u) => u.id.in(ajenos.map((x) => x.id))).deleteAll();
      this.log.log(`${c.sn}: ${faltan.length} usuarios ya no estaban en el equipo (${faltan.map((u) => u.pin).join(', ')})`);
      await this.bitacora.registrar({ sedeId: c.sedeId, accion: 'checador.borrado_en_equipo', entidad: 'Checador', entidadId: c.sn, datos: { pins: faltan.map((u) => u.pin), perfiles: socios.map((u) => u.perfilId) } });
    }
    this.ultimoSync.delete(c.sn);
  }

  /**
   * Tras DATA QUERY BIODATA el equipo ya mandó todas sus caras: los socios que tenían cara cargada y
   * no aparecieron la perdieron allá (alguien la borró en la tablet). Se marcan, no se reponen solos.
   */
  private async podarRostros(c: ChecadorFila, ok: boolean, enviadoEn: Date | null) {
    const vistos = this.rostrosVistos.get(c.sn);
    this.rostrosVistos.delete(c.sn);
    // Sin lista (error, o el firmware no la mandó en un formato que entendamos): no se toca nada.
    if (!ok || !vistos || !enviadoEn || (vistos.size === 0 && (c.rostros ?? 0) > 0)) return;
    const corte = enviadoEn.getTime() - 2000;
    const filas = await this.orm.ChecadorUsuario.where({ sn: c.sn }).where((u) => u.rostroEn.isNotNull()).where((u) => u.perfilId.isNotNull()).where((u) => u.quitado.isNull()).all();
    // Solo cuentan los que ya tenían cara antes de la consulta (una foto recién aceptada pudo no venir en la lista).
    const sinCara = filas.filter((u) => !vistos.has(u.pin) && u.updatedAt.getTime() < corte);
    if (!sinCara.length) return;
    await this.orm.ChecadorUsuario.where((u) => u.id.in(sinCara.map((x) => x.id))).updateAll({ quitado: 'rostro', quitadoEn: new Date(), rostroEn: null });
    this.log.log(`${c.sn}: ${sinCara.length} socios perdieron la cara en el equipo (${sinCara.map((u) => u.pin).join(', ')})`);
    await this.bitacora.registrar({ sedeId: c.sedeId, accion: 'checador.rostro_borrado_en_equipo', entidad: 'Checador', entidadId: c.sn, datos: { pins: sinCara.map((u) => u.pin), perfiles: sinCara.map((u) => u.perfilId) } });
  }

  /** Si el firmware no conoce AC_UNLOCK, se prueba una vez la variante de control de acceso. */
  private async respuestaAbrir(c: ChecadorFila, k: { id: number; comando: string | null; createdAt: Date }, codigo: number) {
    if (codigo === 0) {
      await this.cerrarApertura(k.id, 'ok');
      return;
    }
    if (k.comando === cmd.abrir() && k.createdAt.getTime() > Date.now() - ABRIR_VIGENCIA_MS) {
      await this.orm.ComandoChecador.where({ id: k.id }).update({ comando: cmd.abrirAlterno(), estado: 'pendiente', codigo });
      return;
    }
    this.log.warn(`${c.sn}: el equipo no abrió la puerta (código ${codigo}, ${k.comando})`);
    await this.cerrarApertura(k.id, 'error');
  }

  /** Resultado final de una apertura; si era el pase de una visita, el pase queda usado. */
  private async cerrarApertura(comandoId: number, resultado: 'ok' | 'error') {
    const ap = await this.orm.AperturaPuerta.where({ comandoId, resultado: 'pendiente' }).first();
    if (!ap) return;
    await this.orm.AperturaPuerta.where({ id: ap.id }).update({ resultado });
    if (resultado === 'ok' && ap.paseId) await this.orm.PaseVisita.where({ id: ap.paseId }).update({ usadoEn: new Date() });
  }

  /* ---------------- Recepción: puerta y avisos de acceso ---------------- */

  /** Checadores de la sede para el botón de abrir puerta. */
  async checadoresSede(sedeId: string) {
    const filas = await this.orm.Checador.where({ sedeId, activo: true }).orderBy((c) => c.nombre.asc()).select('sn', 'nombre', 'ultimaConexion').all();
    return filas.map((c) => ({ sn: c.sn, nombre: c.nombre, enLinea: !!c.ultimaConexion && c.ultimaConexion.getTime() > Date.now() - EN_LINEA_MS }));
  }

  /** Para el botón de recepción: checadores, pases de visita sin usar y hasta cuándo hay que esperar. */
  async puertaRecepcion(sedeId: string, pidePin: boolean) {
    const ahora = new Date();
    const [checadores, pases, ultima, turno] = await Promise.all([
      this.checadoresSede(sedeId),
      this.orm.PaseVisita.where({ sedeId }).where((p) => p.usadoEn.isNull()).where((p) => p.venceEn.gt(ahora)).orderBy((p) => p.id.asc()).all(),
      this.orm.AperturaPuerta.where({ sedeId }).orderBy((a) => a.id.desc()).select('createdAt').first(),
      pidePin ? this.gym.turnoAbierto(sedeId) : Promise.resolve(null),
    ]);
    const responsable = turno ? await this.orm.Recepcionista.where({ id: turno.recepcionistaId }).select('nombre').first() : null;
    const ids = [...new Set(pases.map((p) => p.perfilId).filter((x): x is string => !!x))];
    const perfiles = ids.length ? await this.orm.Perfil.where((p) => p.id.in(ids)).select('id', 'nombre', 'email').all() : [];
    const nombre = new Map(perfiles.map((p) => [p.id, p.nombre ?? p.email]));
    const espera = ultima ? ultima.createdAt.getTime() + ESPERA_APERTURA_MS : 0;
    return {
      checadores,
      // Sin nombre: "Visita de las 6:15 p. m." (hora de la venta).
      pases: pases.map((p) => ({
        id: p.id,
        perfilId: p.perfilId,
        nombre: (p.perfilId && nombre.get(p.perfilId)) || `de las ${p.createdAt.toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Mexico_City' })}`,
        venceEn: p.venceEn,
      })),
      esperaHasta: espera > Date.now() ? new Date(espera) : null,
      /** recepción confirma cada apertura a mano con el PIN de quien tiene el turno */
      pidePin,
      responsable: responsable?.nombre ?? null,
    };
  }

  /**
   * Abre la puerta desde recepción. Siempre con motivo; la visita usa su pase (un solo uso). Hay un
   * tiempo mínimo entre aperturas y lo raro se marca como sospechoso para que el admin lo revise.
   */
  async abrirPuerta(
    actor: Actor,
    sedeId: string,
    input: { sn?: string; motivo: MotivoApertura; detalle?: string; perfilId?: string; paseId?: number; pin?: string },
    opciones: { exigirTurno: boolean },
  ) {
    const lista = await this.checadoresSede(sedeId);
    const c = input.sn ? lista.find((x) => x.sn === input.sn) : lista.length === 1 ? lista[0] : undefined;
    if (!lista.length) throw new BadRequestException('Esta sede no tiene checador registrado.');
    if (!c) throw new BadRequestException('Elige qué checador abrir.');
    if (!c.enLinea) throw new BadRequestException(`${c.nombre} está desconectado: no recibe la orden de abrir.`);

    const ahora = Date.now();
    const [turno, ultima, manualesHora] = await Promise.all([
      this.gym.turnoAbierto(sedeId),
      this.orm.AperturaPuerta.where({ sedeId }).orderBy((a) => a.id.desc()).select('createdAt').first(),
      this.orm.AperturaPuerta.where({ sedeId }).where((a) => a.motivo.neq('visita')).where((a) => a.createdAt.gte(new Date(ahora - 3_600_000))).aggregate((a) => ({ n: a.count() })),
    ]);
    if (opciones.exigirTurno && !turno) throw new BadRequestException('Abre tu turno con tu PIN antes de abrir la puerta.');
    // A mano (todo menos el pase de una visita), recepción confirma con el PIN de quien tiene el turno:
    // así nadie abre con la sesión de otro. Un PIN equivocado queda en la bitácora.
    if (opciones.exigirTurno && turno && input.motivo !== 'visita') {
      if (!input.pin) throw new BadRequestException('Escribe tu PIN para abrir la puerta.');
      try {
        await this.gym.verificarPin(sedeId, turno.recepcionistaId, input.pin);
      } catch (err) {
        await this.bitacora.registrar({ sedeId, actorPerfilId: actor.perfilId, recepcionistaId: turno.recepcionistaId, accion: 'checador.abrir_puerta_pin_incorrecto', entidad: 'Turno', entidadId: turno.id, datos: { motivo: input.motivo, detalle: input.detalle ?? null } });
        throw err;
      }
    }
    if (ultima && ultima.createdAt.getTime() > ahora - ESPERA_APERTURA_MS) {
      const seg = Math.ceil((ultima.createdAt.getTime() + ESPERA_APERTURA_MS - ahora) / 1000);
      throw new BadRequestException(`La puerta se acaba de abrir. Espera ${seg} s.`);
    }

    const razones: string[] = [];
    let perfilId: string | null = null;
    let paseId: number | null = null;
    const detalle = input.detalle?.trim() || null;

    if (input.motivo === 'visita') {
      const pase = input.paseId ? await this.orm.PaseVisita.where({ id: input.paseId, sedeId }).first() : null;
      if (!pase || pase.usadoEn || pase.venceEn.getTime() < ahora) throw new BadRequestException('Ese pase de visita ya se usó o venció. Cóbrale de nuevo.');
      const enCurso = await this.orm.AperturaPuerta.where({ paseId: pase.id, resultado: 'pendiente' }).select('id').first();
      if (enCurso) throw new BadRequestException('Ya se está abriendo la puerta para esa visita.');
      perfilId = pase.perfilId;
      paseId = pase.id;
    } else if (input.motivo === 'socio') {
      if (!input.perfilId) throw new BadRequestException('Elige al socio.');
      perfilId = input.perfilId;
      const inicioDia = new Date(`${hoy()}T00:00:00-06:00`);
      const [vigente, perfil, otraHoy] = await Promise.all([
        this.gym.membresiaVigente(perfilId, sedeId),
        this.orm.Perfil.where({ id: perfilId }).select('pinChecador').first(),
        this.orm.AperturaPuerta.where({ sedeId, perfilId, motivo: 'socio' }).where((a) => a.createdAt.gte(inicioDia)).select('id').first(),
      ]);
      if (!vigente) throw new BadRequestException('No tiene membresía vigente: cóbrale antes de abrirle.');
      const pin = perfil?.pinChecador !== null && perfil?.pinChecador !== undefined ? String(perfil.pinChecador) : null;
      if (pin) {
        const [enEquipo, reciente] = await Promise.all([
          this.orm.ChecadorUsuario.where({ sn: c.sn, pin }).where((u) => u.rostroEn.isNotNull()).where((u) => u.quitado.isNull()).select('id').first(),
          this.orm.AccesoChecador.where({ sedeId, pin }).where((a) => a.hora.gte(new Date(ahora - 10 * 60_000))).orderBy((a) => a.hora.desc()).select('hora').first(),
        ]);
        if (enEquipo) razones.push('El socio tiene su cara cargada en el checador');
        if (reciente) razones.push(`Ya había entrado con su cara hace ${Math.max(1, Math.round((ahora - reciente.hora.getTime()) / 60_000))} min`);
      }
      if (otraHoy) razones.push('Ya se le había abierto a mano hoy');
    } else {
      // Siempre se escribe quién o por qué: sin eso no hay apertura manual.
      if (!detalle || detalle.length < 3) {
        throw new BadRequestException(
          input.motivo === 'proveedor' ? 'Escribe qué proveedor o repartidor es.'
            : input.motivo === 'personal' ? 'Escribe quién del personal es.'
              : input.motivo === 'emergencia' ? 'Describe la emergencia.'
                : 'Explica por qué abres la puerta.',
        );
      }
      if (input.motivo === 'otro') razones.push('Motivo "otro"');
    }
    if (input.motivo !== 'visita' && manualesHora.n >= MANUALES_POR_HORA) razones.push(`${manualesHora.n + 1}ª apertura manual en la última hora`);
    if (!turno) razones.push('Sin turno abierto');

    const k = await this.orm.ComandoChecador.create({ sn: c.sn, tipo: 'abrir', pin: null, perfilId, comando: cmd.abrir(), estado: 'pendiente', intentos: 0 });
    const ap = await this.orm.AperturaPuerta.create({
      sedeId,
      sn: c.sn,
      actorPerfilId: actor.perfilId,
      recepcionistaId: turno?.recepcionistaId ?? null,
      turnoId: turno?.id ?? null,
      motivo: input.motivo,
      detalle,
      perfilId,
      paseId,
      comandoId: k.id,
      resultado: 'pendiente',
      sospechosa: razones.length > 0,
      razones: razones.length ? razones.join(' · ') : null,
    });
    await this.bitacora.registrar({
      sedeId,
      actorPerfilId: actor.perfilId,
      recepcionistaId: turno?.recepcionistaId ?? null,
      // Las emergencias van aparte: se revisan una por una aunque no tengan nada raro.
      accion: razones.length ? 'checador.abrir_puerta_sospechosa' : input.motivo === 'emergencia' ? 'checador.abrir_puerta_emergencia' : 'checador.abrir_puerta',
      entidad: 'AperturaPuerta',
      entidadId: ap.id,
      datos: { sn: c.sn, motivo: input.motivo, detalle, perfilId, paseId, razones },
    });
    return { id: k.id, sn: c.sn, nombre: c.nombre, sospechosa: razones.length > 0 };
  }

  async estadoAbrir(sedeId: string, id: number) {
    const k = await this.orm.ComandoChecador.where({ id, tipo: 'abrir' }).first();
    const c = k ? await this.orm.Checador.where({ sn: k.sn, sedeId }).select('sn').first() : null;
    if (!k || !c) throw new NotFoundException('No existe esa orden.');
    // La orden caducó sin que el equipo la recogiera: la apertura queda como fallida.
    if (k.estado === 'error') await this.cerrarApertura(k.id, 'error');
    return { id: k.id, estado: k.estado as 'pendiente' | 'enviado' | 'ok' | 'error', codigo: k.codigo };
  }

  /** Aperturas de puerta desde recepción (admin), con quién, a quién y lo sospechoso. */
  async aperturas(sedeId: string, limite = 200) {
    const filas = await this.orm.AperturaPuerta.where({ sedeId }).orderBy((a) => a.id.desc()).limit(Math.min(limite, 500)).all();
    const perfilIds = [...new Set(filas.flatMap((a) => [a.perfilId, a.actorPerfilId]).filter((x): x is string => !!x))];
    const recIds = [...new Set(filas.map((a) => a.recepcionistaId).filter((x): x is number => x !== null))];
    const [perfiles, recs] = await Promise.all([
      perfilIds.length ? this.orm.Perfil.where((p) => p.id.in(perfilIds)).select('id', 'nombre', 'email').all() : Promise.resolve([]),
      recIds.length ? this.orm.Recepcionista.where((r) => r.id.in(recIds)).select('id', 'nombre').all() : Promise.resolve([]),
    ]);
    const nombre = new Map(perfiles.map((p) => [p.id, p.nombre ?? p.email]));
    const rec = new Map(recs.map((r) => [r.id, r.nombre]));
    return filas.map((a) => ({
      id: a.id,
      hora: a.createdAt,
      motivo: a.motivo,
      detalle: a.detalle,
      resultado: a.resultado,
      sospechosa: a.sospechosa,
      razones: a.razones,
      para: a.perfilId ? nombre.get(a.perfilId) ?? null : null,
      recepcionista: a.recepcionistaId !== null ? rec.get(a.recepcionistaId) ?? null : null,
      cuenta: a.actorPerfilId ? nombre.get(a.actorPerfilId) ?? null : null,
    }));
  }

  /**
   * Accesos por el checador después de `despues` (id), para el aviso en recepción. Sin `despues`
   * solo dice el último id (para empezar a escuchar sin mostrar lo viejo).
   */
  async accesosRecientes(sedeId: string, despues: number | null) {
    if (despues === null) {
      const [u] = await this.orm.AccesoChecador.where({ sedeId }).orderBy((a) => a.id.desc()).select('id').limit(1).all();
      return { ultimo: u?.id ?? 0, accesos: [] };
    }
    const filas = await this.orm.AccesoChecador.where({ sedeId }).where((a) => a.id.gt(despues)).orderBy((a) => a.id.asc()).limit(20).all();
    const ultimo = filas.at(-1)?.id ?? despues;
    const recientes = filas.filter((a) => a.hora.getTime() > Date.now() - AVISO_RECIENTE_MS);
    if (!recientes.length) return { ultimo, accesos: [] };

    // El PIN dice quién es (el perfilId del acceso puede no estar puesto aún: se procesa en paralelo).
    const nums = [...new Set(recientes.map((a) => Number(a.pin)).filter((n) => Number.isInteger(n) && n >= PIN_INICIAL))];
    const [perfiles, checadores] = await Promise.all([
      nums.length ? this.orm.Perfil.where((p) => p.pinChecador.in(nums)).select('id', 'nombre', 'email', 'fotoUrl', 'pinChecador', 'rostroPath').all() : Promise.resolve([]),
      this.orm.Checador.where({ sedeId }).all(),
    ]);
    const porPin = new Map(perfiles.map((p) => [String(p.pinChecador), p]));
    const porSn = new Map(checadores.map((c) => [c.sn, c]));

    const accesos = await Promise.all(
      recientes.map(async (a) => {
        const p = porPin.get(a.pin);
        // Cuántas veces ha entrado hoy (sin contar las repetidas), incluyendo esta.
        const inicioDia = new Date(`${hoy(a.hora)}T00:00:00-06:00`);
        const [previos, anterior] = await Promise.all([
          this.orm.AccesoChecador.where({ sedeId, pin: a.pin, repetido: false }).where((x) => x.hora.gte(inicioDia)).where((x) => x.id.lt(a.id)).aggregate((g) => ({ n: g.count() })),
          this.orm.AccesoChecador.where({ sedeId, pin: a.pin }).where((x) => x.id.lt(a.id)).where((x) => x.hora.gte(new Date(a.hora.getTime() - REPETIDO_MS))).orderBy((x) => x.hora.desc()).select('hora').first(),
        ]);
        const repetidoHaceSeg = anterior ? Math.max(1, Math.round((a.hora.getTime() - anterior.hora.getTime()) / 1000)) : null;
        const base = {
          id: a.id,
          hora: a.hora,
          verificacion: a.verificacion,
          checador: porSn.get(a.sn)?.nombre ?? a.sn,
          repetidoHaceSeg,
          entradaDelDia: repetidoHaceSeg === null ? previos.n + 1 : previos.n,
        };
        if (!p) {
          const c = porSn.get(a.sn);
          return { ...base, tipo: c && protegidos(c).has(a.pin) ? ('admin_equipo' as const) : ('ajeno' as const), pin: a.pin, perfil: null, membresia: null };
        }
        const [vigente, foto] = await Promise.all([this.gym.membresiaVigente(p.id, sedeId), p.rostroPath ? this.urlFirmada(p.rostroPath) : Promise.resolve(null)]);
        const plan = vigente ? await this.orm.Plan.where({ id: vigente.planId }).select('nombre').first() : null;
        return {
          ...base,
          tipo: 'socio' as const,
          pin: a.pin,
          perfil: { id: p.id, nombre: p.nombre ?? p.email, foto: foto ?? p.fotoUrl },
          membresia: vigente ? { plan: plan?.nombre ?? '', fin: ymd(vigente.fin) } : null,
        };
      }),
    );
    return { ultimo, accesos };
  }

  /** Enlace temporal (2 min) a una foto del bucket privado de rostros. */
  private async urlFirmada(path: string) {
    const res = await storage(`object/sign/${BUCKET}/${path}`, { method: 'POST', json: true, body: JSON.stringify({ expiresIn: 120 }) });
    const data = (await res.json().catch(() => ({}))) as { signedURL?: string };
    return res.ok && data.signedURL ? `${config.supabase.url}/storage/v1${data.signedURL}` : null;
  }

  /* ---------------- Rostro del socio (recepción) ---------------- */

  private async exigirSocio(sedeId: string, perfilId: string) {
    const [perfil, rol] = await Promise.all([
      this.orm.Perfil.where({ id: perfilId }).select('id', 'nombre', 'pinChecador', 'rostroPath', 'rostroEn').first(),
      this.orm.RolAsignado.where({ perfilId, sedeId, rol: 'socio' }).select('id').first(),
    ]);
    if (!perfil || !rol) throw new NotFoundException('No es socio de esta sede.');
    return perfil;
  }

  /** Enlace firmado para que el navegador de recepción suba la foto directo al bucket privado. */
  async urlSubidaRostro(sedeId: string, perfilId: string) {
    await this.exigirSocio(sedeId, perfilId);
    const path = `${perfilId}/${Date.now()}.jpg`;
    const res = await storage(`object/upload/sign/${BUCKET}/${path}`, { method: 'POST' });
    const data = (await res.json().catch(() => ({}))) as { url?: string };
    const token = data.url ? new URL(data.url, 'http://x').searchParams.get('token') : null;
    if (!res.ok || !token) throw new BadRequestException('No se pudo preparar la subida de la foto.');
    return { path, token };
  }

  /** Guarda la foto subida como el rostro del socio, le asigna PIN y avisa a los checadores. */
  async guardarRostro(actor: Actor, sedeId: string, perfilId: string, path: string, accion = 'rostro.registrar') {
    const perfil = await this.exigirSocio(sedeId, perfilId);
    if (!path.startsWith(`${perfilId}/`) || !/^[\w-]+\/\d+\.jpg$/.test(path)) throw new BadRequestException('Foto inválida.');
    const info = await storage(`object/info/${BUCKET}/${path}`);
    if (!info.ok) throw new BadRequestException('No encontramos la foto. Tómala de nuevo.');

    const pin = perfil.pinChecador ?? (await this.asignarPin(perfilId));
    await this.orm.Perfil.where({ id: perfilId }).update({ rostroPath: path, rostroEn: new Date() });
    if (perfil.rostroPath && perfil.rostroPath !== path) {
      void storage(`object/${BUCKET}`, { method: 'DELETE', json: true, body: JSON.stringify({ prefixes: [perfil.rostroPath] }) }).catch(() => undefined);
    }
    await this.bitacora.registrar({ sedeId, actorPerfilId: actor.perfilId, accion, entidad: 'Perfil', entidadId: perfilId, datos: { pin } });

    // Foto nueva: si lo habían borrado en la tablet, se vuelve a cargar.
    await this.limpiarQuitado(sedeId, String(pin));
    return this.estadoRostro(sedeId, perfilId);
  }

  /* ---------------- Rostro tomado por el propio socio (app) ---------------- */

  /**
   * El socio que ya pagó (p. ej. en línea con tarjeta) registra su cara desde su teléfono y no tiene
   * que pasar a recepción. Solo la PRIMERA foto y solo con membresía vigente: cambiarla o reponerla
   * después la hace recepción (así nadie sustituye su cara por la de otra persona).
   */
  async estadoRostroSocio(sedeId: string, perfilId: string) {
    const e = await this.estadoRostro(sedeId, perfilId);
    return { ...e, puedeRegistrar: e.vigente && !e.tieneRostro };
  }

  private async exigirAutoRegistro(sedeId: string, perfilId: string) {
    const [perfil, vigente] = await Promise.all([this.exigirSocio(sedeId, perfilId), this.gym.membresiaVigente(perfilId, sedeId)]);
    if (!vigente) throw new BadRequestException('Necesitas una membresía vigente para registrar tu rostro.');
    if (perfil.rostroPath) throw new BadRequestException('Tu rostro ya está registrado. Para cambiarlo, pásate a recepción.');
  }

  async urlSubidaRostroSocio(sedeId: string, perfilId: string) {
    await this.exigirAutoRegistro(sedeId, perfilId);
    return this.urlSubidaRostro(sedeId, perfilId);
  }

  async guardarRostroSocio(sedeId: string, perfilId: string, path: string) {
    await this.exigirAutoRegistro(sedeId, perfilId);
    await this.guardarRostro({ perfilId }, sedeId, perfilId, path, 'rostro.registrar_socio');
    return this.estadoRostroSocio(sedeId, perfilId);
  }

  /** Recepción pide volver a cargar al checador a un socio que borraron a mano en la tablet. */
  async reponerEnChecador(actor: Actor, sedeId: string, perfilId: string) {
    const perfil = await this.exigirSocio(sedeId, perfilId);
    if (perfil.pinChecador === null || !perfil.rostroPath) throw new BadRequestException('Primero toma la foto del rostro.');
    await this.limpiarQuitado(sedeId, String(perfil.pinChecador));
    await this.bitacora.registrar({ sedeId, actorPerfilId: actor.perfilId, accion: 'rostro.reponer', entidad: 'Perfil', entidadId: perfilId, datos: { pin: perfil.pinChecador } });
    return this.estadoRostro(sedeId, perfilId);
  }

  /** Quita la marca de "borrado en la tablet" y despierta la sincronización de los checadores de la sede. */
  private async limpiarQuitado(sedeId: string, pin: string) {
    const checadores = await this.orm.Checador.where({ sedeId, activo: true }).select('sn').all();
    for (const k of checadores) {
      // Sin cuenta: se olvida la fila (la sincronización da de alta). Sin cara: se manda la foto otra vez.
      await this.orm.ChecadorUsuario.where({ sn: k.sn, pin, quitado: 'cuenta' }).deleteAll();
      await this.orm.ChecadorUsuario.where({ sn: k.sn, pin, quitado: 'rostro' }).updateAll({ quitado: null, quitadoEn: null, rostroEn: null });
      this.ultimoSync.delete(k.sn); // que lo tome en su próxima consulta (cada ~2 s)
    }
  }

  /** Siguiente PIN libre (desde 100000). Si dos recepciones chocan, el índice único obliga a reintentar. */
  private async asignarPin(perfilId: string): Promise<number> {
    for (let intento = 0; intento < 5; intento++) {
      const [max] = await this.orm.Perfil.where((p) => p.pinChecador.isNotNull()).orderBy((p) => p.pinChecador.desc()).select('pinChecador').limit(1).all();
      const pin = Math.max(PIN_INICIAL, (max?.pinChecador ?? PIN_INICIAL - 1) + 1);
      try {
        await this.orm.Perfil.where({ id: perfilId }).update({ pinChecador: pin });
        return pin;
      } catch {
        /* otro socio tomó ese PIN al mismo tiempo: probar el siguiente */
      }
    }
    throw new BadRequestException('No se pudo asignar número de checador. Intenta de nuevo.');
  }

  /** Para recepción: ¿tiene rostro? ¿ya está en cada checador de la sede o hubo error? */
  async estadoRostro(sedeId: string, perfilId: string) {
    const perfil = await this.exigirSocio(sedeId, perfilId);
    const [checadores, vigente] = await Promise.all([
      this.orm.Checador.where({ sedeId, activo: true }).select('sn', 'nombre', 'ultimaConexion').all(),
      this.gym.membresiaVigente(perfilId, sedeId),
    ]);
    const pin = perfil.pinChecador === null ? null : String(perfil.pinChecador);
    const estados = await Promise.all(
      checadores.map(async (k) => {
        if (!pin || !perfil.rostroEn) return { sn: k.sn, nombre: k.nombre, estado: 'sin_rostro' as const };
        const [fila, ultimo] = await Promise.all([
          this.orm.ChecadorUsuario.where({ sn: k.sn, pin }).first(),
          this.orm.ComandoChecador.where({ sn: k.sn, pin, tipo: 'rostro' }).orderBy((x) => x.id.desc()).first(),
        ]);
        const enLinea = !!k.ultimaConexion && k.ultimaConexion.getTime() > Date.now() - EN_LINEA_MS;
        if (fila?.quitado) {
          return { sn: k.sn, nombre: k.nombre, enLinea, estado: fila.quitado === 'cuenta' ? ('quitado_cuenta' as const) : ('quitado_rostro' as const), quitadoEn: fila.quitadoEn, codigo: null };
        }
        const estado = fila?.rostroEn && fila.rostroEn.getTime() >= perfil.rostroEn.getTime()
          ? ('listo' as const)
          : !vigente
            ? ('sin_membresia' as const)
            : ultimo?.estado === 'error' && ultimo.comando === perfil.rostroEn.toISOString()
              ? ('rechazado' as const)
              : ('pendiente' as const);
        return { sn: k.sn, nombre: k.nombre, enLinea, estado, codigo: estado === 'rechazado' ? ultimo?.codigo ?? null : null };
      }),
    );
    return { pin, tieneRostro: !!perfil.rostroPath, rostroEn: perfil.rostroEn, vigente: !!vigente, checadores: estados };
  }

  /* ---------------- Administración ---------------- */

  async listar(sedes: string[] | null) {
    const q = this.orm.Checador;
    const filas = await (sedes ? q.where((c) => c.sedeId.in(sedes)) : q).orderBy((c) => c.nombre.asc()).all();
    return Promise.all(
      filas.map(async (c) => {
        const [enSistema, cola, errores] = await Promise.all([
          this.orm.ChecadorUsuario.where({ sn: c.sn }).where((u) => u.perfilId.isNotNull()).aggregate((a) => ({ n: a.count() })),
          this.orm.ComandoChecador.where({ sn: c.sn }).where((k) => k.estado.in(['pendiente', 'enviado'])).aggregate((a) => ({ n: a.count() })),
          this.orm.ComandoChecador.where({ sn: c.sn, estado: 'error' }).where((k) => k.createdAt.gte(new Date(Date.now() - 86_400_000))).aggregate((a) => ({ n: a.count() })),
        ]);
        return {
          sn: c.sn,
          sedeId: c.sedeId,
          nombre: c.nombre,
          activo: c.activo,
          pinsProtegidos: c.pinsProtegidos,
          ipPermitida: c.ipPermitida,
          enLinea: !!c.ultimaConexion && c.ultimaConexion.getTime() > Date.now() - EN_LINEA_MS,
          ultimaConexion: c.ultimaConexion,
          ip: c.ip,
          firmware: c.firmware,
          usuariosEquipo: c.usuarios,
          rostrosEquipo: c.rostros,
          sociosSincronizados: enSistema.n,
          comandosPendientes: cola.n,
          erroresHoy: errores.n,
        };
      }),
    );
  }

  async registrar(actor: Actor, input: { sn: string; sedeId: string; nombre: string; pinsProtegidos: string; ipPermitida?: string | null }) {
    await this.gym.sede(input.sedeId);
    if (await this.orm.Checador.first({ sn: input.sn })) throw new BadRequestException('Ese checador ya está registrado.');
    const c = await this.orm.Checador.create({ ...input, ipPermitida: input.ipPermitida ?? null, activo: true });
    await this.bitacora.registrar({ sedeId: input.sedeId, actorPerfilId: actor.perfilId, accion: 'checador.registrar', entidad: 'Checador', entidadId: c.sn, datos: input });
    return c;
  }

  async editar(actor: Actor, sn: string, sedesPermitidas: string[] | null, input: { nombre?: string; activo?: boolean; pinsProtegidos?: string; ipPermitida?: string | null }) {
    const c = await this.orm.Checador.first({ sn });
    if (!c) throw new NotFoundException('No existe ese checador.');
    if (sedesPermitidas && !sedesPermitidas.includes(c.sedeId)) throw new ForbiddenException('No tienes permiso en esta sede.');
    const nuevo = await this.orm.Checador.where({ sn }).update(input);
    this.invalidar(sn);
    this.ultimoSync.delete(sn);
    await this.bitacora.registrar({ sedeId: c.sedeId, actorPerfilId: actor.perfilId, accion: 'checador.editar', entidad: 'Checador', entidadId: sn, datos: input });
    return nuevo;
  }

  /** Bitácora de accesos de una sede (más recientes primero), con el nombre del socio. */
  async accesos(sedeId: string, limite = 200) {
    const filas = await this.orm.AccesoChecador.where({ sedeId }).orderBy((a) => a.hora.desc()).limit(Math.min(limite, 500)).all();
    const ids = [...new Set(filas.map((a) => a.perfilId).filter((x): x is string => !!x))];
    const perfiles = ids.length ? await this.orm.Perfil.where((p) => p.id.in(ids)).select('id', 'nombre', 'email').all() : [];
    const nombre = new Map(perfiles.map((p) => [p.id, p.nombre ?? p.email]));
    // Número de entrada del día por persona (sin repetidas), contando dentro de lo que se muestra.
    const numero = new Map<number, number>();
    const cuenta = new Map<string, number>();
    for (const a of [...filas].reverse()) {
      if (a.repetido) continue;
      const llave = `${a.pin}:${hoy(a.hora)}`;
      cuenta.set(llave, (cuenta.get(llave) ?? 0) + 1);
      numero.set(a.id, cuenta.get(llave)!);
    }
    return filas.map((a) => ({
      id: a.id,
      sn: a.sn,
      pin: a.pin,
      hora: a.hora,
      repetido: a.repetido,
      entradaDelDia: numero.get(a.id) ?? null,
      verificacion: a.verificacion,
      contado: a.contado,
      alerta: a.alerta,
      perfilId: a.perfilId,
      nombre: a.perfilId ? nombre.get(a.perfilId) ?? null : null,
    }));
  }
}
