// Protocolo PUSH de ZKTeco (variante clásica /iclock/cdata, la que usa el SpeedFace-V4L con
// firmware ZAM180 3.0.x). Solo funciones puras: leer lo que manda el equipo y armar comandos.

/** Primer PIN que asigna el sistema; los menores son de usuarios que el sistema no creó. */
export const PIN_INICIAL = 100000;

/** Métodos de verificación que reporta el equipo en cada checada. */
export const VERIFICACION: Record<number, string> = {
  0: 'contraseña',
  1: 'huella',
  2: 'tarjeta',
  3: 'contraseña',
  4: 'tarjeta',
  15: 'rostro',
  25: 'palma',
};

export interface Checada {
  pin: string;
  /** "AAAA-MM-DD HH:mm:ss" tal como la manda el equipo (hora local) */
  horaLocal: string;
  estado: number | null;
  verificacion: number | null;
}

/** Hora del equipo (hora del centro de México, sin horario de verano desde 2022) → Date UTC. */
export function horaEquipo(local: string): Date | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(local.trim());
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}-06:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Hora para el equipo: "AAAA-MM-DD HH:mm:ss" en hora de México. */
export function horaParaEquipo(d = new Date()) {
  return new Date(d.getTime() - 6 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
}

const num = (s: string | undefined) => {
  const n = Number(s);
  return s !== undefined && s.trim() !== '' && Number.isFinite(n) ? n : null;
};

/** Cuerpo de POST /iclock/cdata?table=ATTLOG: una checada por línea, campos separados por tab. */
export function leerChecadas(cuerpo: string): Checada[] {
  const out: Checada[] = [];
  for (const linea of cuerpo.split(/\r?\n/)) {
    const c = linea.split('\t');
    const pin = c[0]?.trim();
    const horaLocal = c[1]?.trim();
    if (!pin || !horaLocal || !horaEquipo(horaLocal)) continue;
    out.push({ pin, horaLocal, estado: num(c[2]), verificacion: num(c[3]) });
  }
  return out;
}

export interface UsuarioEquipo {
  pin: string;
  nombre: string | null;
  privilegio: number;
}

/** Campos "Clave=valor" separados por tab (las claves se pasan a minúsculas). */
function campos(texto: string) {
  const out = new Map<string, string>();
  for (const parte of texto.split('\t')) {
    const i = parte.indexOf('=');
    if (i > 0) out.set(parte.slice(0, i).trim().toLowerCase(), parte.slice(i + 1).trim());
  }
  return out;
}

/**
 * Usuarios que reporta el equipo: líneas "USER PIN=…" (OPERLOG/USERINFO) o "user pin=…"
 * (respuesta a DATA QUERY en /iclock/querydata).
 */
export function leerUsuarios(cuerpo: string): UsuarioEquipo[] {
  const out: UsuarioEquipo[] = [];
  for (const linea of cuerpo.split(/\r?\n/)) {
    const m = /^\s*user\s+(.*)$/i.exec(linea);
    if (!m) continue;
    const f = campos(m[1]!);
    const pin = f.get('pin');
    if (!pin) continue;
    out.push({ pin, nombre: f.get('name') || null, privilegio: num(f.get('pri') ?? f.get('privilege')) ?? 0 });
  }
  return out;
}

/**
 * PINs que tienen cara en el equipo. Según el firmware llegan como "BIODATA Pin=…	Type=9…" (rostro
 * de luz visible), "BIOPHOTO PIN=…" o "FACE PIN=…" (rostro infrarrojo), en OPERLOG o en querydata.
 */
export function leerRostros(cuerpo: string): string[] {
  const out = new Set<string>();
  for (const linea of cuerpo.split(/\r?\n/)) {
    const m = /^\s*(biodata|biophoto|face)\s+(.*)$/i.exec(linea);
    if (!m) continue;
    const f = campos(m[2]!);
    const pin = f.get('pin');
    if (!pin) continue;
    const tipo = num(f.get('type'));
    // En BIODATA, Type dice qué biometría es: 9 = rostro visible, 2 = rostro infrarrojo; 1 huella, 8 palma.
    if (m[1]!.toLowerCase() === 'biodata' && tipo !== null && tipo !== 9 && tipo !== 2) continue;
    if (f.get('valid') === '0') continue;
    out.add(pin);
  }
  return [...out];
}

export interface RespuestaComando {
  id: number;
  codigo: number;
  cmd: string;
}

/** Cuerpo de POST /iclock/devicecmd: "ID=5&Return=0&CMD=DATA" (una por línea; INFO agrega más líneas). */
export function leerRespuestas(cuerpo: string): RespuestaComando[] {
  const out: RespuestaComando[] = [];
  for (const linea of cuerpo.split(/\r?\n/)) {
    if (!/^ID=/i.test(linea.trim())) continue;
    const p = new URLSearchParams(linea.trim());
    const id = num(p.get('ID') ?? undefined);
    const codigo = num(p.get('Return') ?? undefined);
    if (id === null || codigo === null) continue;
    out.push({ id, codigo, cmd: p.get('CMD') ?? '' });
  }
  return out;
}

/** "INFO=fw,usuarios,huellas,checadas,ip,verHuella,verRostro,verPalma,rostros,…" de getrequest. */
export function leerInfo(info: string | null) {
  if (!info) return null;
  const p = info.split(',');
  return { firmware: p[0] || null, usuarios: num(p[1]), rostros: num(p[8]) };
}

/** Nombre apto para la pantalla del equipo: sin acentos, solo ASCII imprimible, máximo 24. */
export function nombreEquipo(nombre: string | null | undefined) {
  const limpio = (nombre ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[\s=]/g, ' ')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/ +/g, ' ')
    .trim();
  return limpio.slice(0, 24).trim() || 'Socio';
}

/** Respuesta a GET /iclock/cdata?options=all: cómo debe comunicarse el equipo. */
export function opciones(sn: string, attlogStamp: string | null, operlogStamp: string | null) {
  return [
    `GET OPTION FROM: ${sn}`,
    `ATTLOGStamp=${attlogStamp ?? 'None'}`,
    `OPERLOGStamp=${operlogStamp ?? 'None'}`,
    'ATTPHOTOStamp=None',
    'ErrorDelay=30',
    'Delay=5',
    'TransTimes=00:00;14:05',
    'TransInterval=1',
    'TransFlag=TransData AttLog OpLog EnrollUser ChgUser',
    'TimeZone=-6',
    'Realtime=1',
    'Encrypt=None',
    'ServerVer=2.4.1',
    'PushProtVer=2.4.1',
  ].join('\r\n') + '\r\n';
}

export const cmd = {
  /** Alta/actualización de usuario normal (sin privilegios), grupo 1, horario por defecto. */
  alta: (pin: string, nombre: string) =>
    `DATA UPDATE USERINFO PIN=${pin}\tName=${nombreEquipo(nombre)}\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000\tVerify=-1`,
  /** Foto de rostro de luz visible (tipo 9): el equipo extrae la plantilla de la foto. */
  rostro: (pin: string, jpegBase64: string) =>
    `DATA UPDATE BIOPHOTO PIN=${pin}\tType=9\tSize=${jpegBase64.length}\tContent=${jpegBase64}\tFormat=0\tUrl=\tPostBackTmpFlag=0`,
  baja: (pin: string) => `DATA DELETE USERINFO PIN=${pin}`,
  consultarUsuarios: () => 'DATA QUERY USERINFO',
  consultarRostros: () => 'DATA QUERY BIODATA Type=9',
  /** Abrir la puerta (relevador de cerradura). Firmwares de asistencia: AC_UNLOCK. */
  abrir: () => 'AC_UNLOCK',
  /** Alternativa de firmwares de control de acceso: puerta 1, abrir, 5 segundos. */
  abrirAlterno: () => 'CONTROL DEVICE 01010105',
  info: () => 'INFO',
};
