// Uso (backend corriendo en :3000): node test/e2e/checador.mjs — checador facial sin el equipo real:
// simula las llamadas PUSH de un checador FALSO (SN "PRUEBA…") registrado en una sede temporal.
// Cubre: entradas repetidas (< 2 min), número de entrada del día, aviso para recepción, abrir la
// puerta (motivo, turno, espera, sospechosas, respaldo CONTROL DEVICE), pase de visita de un solo
// uso y usuarios borrados en la tablet (se respetan hasta "volver a cargar").
// AISLADA: sede "prueba-…" y cuentas @ejemplo.com; al final borra todo. No toca el equipo real.
import 'dotenv/config';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../../frontend/package.json', import.meta.url));
const { createClient } = require('@supabase/supabase-js');
const { db } = await import('../../dist/prisma/db.js');

const SB = process.env.SUPABASE_URL, PUB = process.env.SUPABASE_PUBLISHABLE_KEY, SECRET = process.env.SUPABASE_SECRET_KEY;
const API = 'http://localhost:3000';
for (let i = 0; i < 40; i++) { try { await fetch(API); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'OK ' : 'FALLA'}  ${name}${extra !== '' ? '  → ' + extra : ''}`); };
const admin = (path, init = {}) => fetch(`${SB}/auth/v1${path}`, { ...init, headers: { apikey: SECRET, 'Content-Type': 'application/json' } });
const b64url = (b) => Buffer.from(b).toString('base64url');
const sha = async (t) => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const jwk = async (k) => { const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', k.publicKey); return { kty, crv, x, y }; };
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

async function persona(email, password) {
  const sb = createClient(SB, PUB, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`login ${email}: ${error.message}`);
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const token = data.session.access_token;
  const call = async (method, path, body) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const ts = String(Date.now()), nonce = crypto.randomUUID();
    const sig = b64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode([method, path, ts, nonce, await sha(payload)].join('\n'))));
    const r = await fetch(API + path, { method, body: payload || undefined, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${token}`, 'X-Signature-Timestamp': ts, 'X-Signature-Nonce': nonce, 'X-Signature': sig } });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
    return { status: r.status, body: j };
  };
  const yo = await call('POST', '/auth/dispositivo', { publicKey: await jwk(keys), remember: false });
  return { call, yo: yo.body, userId: data.user.id };
}
const nuevaCuenta = async (email, meta = {}) => (await (await admin('/admin/users', { method: 'POST', body: JSON.stringify({ email, password: 'Fuerte-1234', email_confirm: true, user_metadata: meta }) })).json()).id;

// Hora del equipo: "AAAA-MM-DD HH:mm:ss" en hora de México (UTC-6).
const horaEquipo = (d) => new Date(d.getTime() - 6 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

const T = Date.now();
const SEDE = `prueba-${T.toString(36)}`;
const SN = `PRUEBA${T.toString(36).toUpperCase()}`;
const COORDS = { lat: 22.89, lng: -109.91 }; // lejos de las sedes reales
const creados = [];
const o = db.orm.public;

// El checador falso
const equipo = {
  get: async (ruta, extra = '') => (await fetch(`${API}/iclock/${ruta}?SN=${SN}${extra}`)).text(),
  post: async (ruta, extra, cuerpo) => (await fetch(`${API}/iclock/${ruta}?SN=${SN}${extra}`, { method: 'POST', body: cuerpo, headers: { 'Content-Type': 'text/plain' } })).text(),
};
/** Pide comandos hasta que llegue uno que cumpla `quiere` (el servidor los manda en ~1 consulta). */
async function comandos(quiere, info) {
  for (let i = 0; i < 6; i++) {
    const r = await equipo.get('getrequest', info ? `&INFO=${encodeURIComponent(info)}` : '');
    const lineas = r.split('\n').filter((l) => l.startsWith('C:'));
    const k = lineas.find(quiere);
    if (k) return { id: Number(k.split(':')[1]), texto: k.split(':').slice(2).join(':'), todas: lineas };
    await esperar(300);
  }
  return null;
}
const responder = (id, codigo, cmd = 'DATA') => equipo.post('devicecmd', '', `ID=${id}&Return=${codigo}&CMD=${cmd}\n`);

try {
  // ---------- Preparación ----------
  const adminEmail = `admin.chk.${T}@ejemplo.com`;
  creados.push(await nuevaCuenta(adminEmail, { full_name: 'Admin Checador' }));
  await persona(adminEmail, 'Fuerte-1234');
  execSync(`npm run rol -- ${adminEmail} admin`, { cwd: new URL('../..', import.meta.url), stdio: 'pipe' });
  const A = await persona(adminEmail, 'Fuerte-1234');
  check('crear sede temporal aislada', (await A.call('POST', '/sedes', { id: SEDE, nombre: 'Prueba Checador', ciudad: 'Prueba', direccion: 'Temporal', ...COORDS })).status === 201, SEDE);
  const mes = await A.call('POST', `/sedes/${SEDE}/planes`, { nombre: 'Mes', tipo: 'mes', duracionDias: 30, precio: 45000 });
  const visita = await A.call('POST', `/sedes/${SEDE}/productos`, { nombre: 'Visita (1 día)', categoria: 'otro', icono: 'visita', precio: 6000, esServicio: true });
  const rec = await A.call('POST', `/sedes/${SEDE}/recepcionistas`, { nombre: 'Beto Caja', pin: '4321' });
  const cuenta = await A.call('POST', `/sedes/${SEDE}/cuenta-recepcion`);
  const R = await persona(`${SEDE}@recepcion.spartacus.app`, cuenta.body.contrasena);
  creados.push(R.userId);

  const socios = {};
  for (const [clave, nombre] of [['ana', 'Ana Socia'], ['sin', 'Sin Plan']]) {
    const e = `${clave}.chk.${T}@ejemplo.com`;
    creados.push(await nuevaCuenta(e, { full_name: nombre, ubicacion: COORDS }));
    socios[clave] = await persona(e, 'Fuerte-1234');
  }
  const ana = socios.ana.yo.id;
  await o.Membresia.create({ perfilId: ana, sedeId: SEDE, planId: mes.body.id, inicio: new Date(Date.now() - 5 * 86_400_000), fin: new Date(Date.now() + 20 * 86_400_000) });
  // PIN y "foto" de Ana como si recepción ya la hubiera registrado (el siguiente PIN libre).
  const [max] = await o.Perfil.where((p) => p.pinChecador.isNotNull()).orderBy((p) => p.pinChecador.desc()).select('pinChecador').limit(1).all();
  const PIN = Math.max(100000, (max?.pinChecador ?? 99999) + 1);
  const rostroEn = new Date(Date.now() - 3_600_000);
  await o.Perfil.where({ id: ana }).update({ pinChecador: PIN, rostroPath: `${ana}/prueba.jpg`, rostroEn });

  const reg = await A.call('POST', '/checadores', { sn: SN, sedeId: SEDE, nombre: 'Puerta de prueba', pinsProtegidos: '4' });
  check('registrar checador falso', reg.status === 201, reg.status);
  // Que acepte checadas "de hace unos minutos" y que el equipo ya tenga a Ana con su cara.
  await o.Checador.where({ sn: SN }).update({ createdAt: new Date(Date.now() - 3_600_000), usuarios: 1 });
  await o.ChecadorUsuario.create({ sn: SN, pin: String(PIN), nombre: 'Ana', perfilId: ana, rostroEn, quitado: null, quitadoEn: null });

  // ---------- Aviso en recepción y entradas repetidas ----------
  const inicio = await R.call('GET', `/recepcion/${SEDE}/checador/accesos`);
  check('recepción empieza a escuchar (sin mostrar lo viejo)', inicio.status === 200 && inicio.body.accesos.length === 0, JSON.stringify(inicio.body));
  const ahora = Date.now();
  const t0 = new Date(ahora - 170_000), t1 = new Date(ahora - 150_000), t2 = new Date(ahora - 10_000);
  const cuerpo = [t0, t1, t2].map((t) => `${PIN}\t${horaEquipo(t)}\t0\t15\t0\t0`).join('\n') + '\n';
  const att = await equipo.post('cdata', '&table=ATTLOG&Stamp=1', cuerpo);
  check('el equipo manda 3 caras de Ana', att.startsWith('OK'), att);
  await esperar(800);
  const av = await R.call('GET', `/recepcion/${SEDE}/checador/accesos?despues=${inicio.body.ultimo}`);
  const [a0, a1, a2] = av.body.accesos ?? [];
  check('aviso: 3 accesos con nombre y plan vigente', av.body.accesos?.length === 3 && a0.perfil?.nombre === 'Ana Socia' && a0.membresia?.plan === 'Mes', JSON.stringify(av.body).slice(0, 200));
  check('1ª pasada = primera entrada del día', a0?.entradaDelDia === 1 && a0.repetidoHaceSeg === null, JSON.stringify(a0));
  check('2ª pasada a los 20 s = repetida (no cuenta)', a1?.repetidoHaceSeg === 20 && a1.entradaDelDia === 1, JSON.stringify(a1));
  check('3ª pasada a los 160 s = segunda entrada (salió y volvió)', a2?.repetidoHaceSeg === null && a2.entradaDelDia === 2, JSON.stringify(a2));
  const filas = await o.AccesoChecador.where({ sn: SN }).orderBy((a) => a.id.asc()).all();
  check('bitácora: las 3 guardadas, solo la 2ª marcada repetida', filas.length === 3 && filas.map((f) => f.repetido).join() === 'false,true,false');
  const asis = await o.Asistencia.where({ perfilId: ana, sedeId: SEDE }).all();
  check('asistencia/racha cuenta una sola vez al día', asis.length === 1, asis.length);
  const lista = await A.call('GET', `/checadores/accesos/${SEDE}`);
  check('admin ve repetida y número de entrada', lista.body.some((x) => x.repetido) && lista.body.some((x) => x.entradaDelDia === 2));

  // ---------- Abrir la puerta ----------
  check('abrir sin turno (recepción) → rechazado', (await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'proveedor', detalle: 'Coca' })).status === 400);
  await R.call('POST', `/recepcion/${SEDE}/turno/abrir`, { recepcionistaId: rec.body.id, pin: '4321', efectivoInicial: 0 });
  check('motivo "otro" sin explicación → rechazado', (await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'otro' })).status === 400);
  check('abrir a mano sin PIN → rechazado', (await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'proveedor', detalle: 'Coca-Cola' })).status === 400);
  const malo = await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'proveedor', detalle: 'Coca-Cola', pin: '9999' });
  await esperar(500);
  check('PIN equivocado → rechazado y queda en la bitácora', malo.status === 403 && !!(await o.Bitacora.where({ sedeId: SEDE, accion: 'checador.abrir_puerta_pin_incorrecto' }).first()), JSON.stringify(malo.body));
  const pp = await R.call('GET', `/recepcion/${SEDE}/checador`);
  check('recepción: pide PIN y dice de quién', pp.body.pidePin === true && pp.body.responsable === 'Beto Caja', JSON.stringify(pp.body));
  check('admin: no pide PIN', (await A.call('GET', `/recepcion/${SEDE}/checador`)).body.pidePin === false);
  const ab = await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'proveedor', detalle: 'Coca-Cola', pin: '4321' });
  check('abrir a proveedor (con turno y motivo)', ab.status === 201 && ab.body.sospechosa === false, JSON.stringify(ab.body));
  check('personal sin decir quién → rechazado', (await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'personal' })).status === 400);
  const otra = await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'personal', detalle: 'Coach Luis', pin: '4321' });
  check('abrir otra vez enseguida → "espera N s"', otra.status === 400 && /Espera \d+ s/.test(otra.body.message), otra.body.message);
  let k = await comandos((l) => l.includes('AC_UNLOCK'));
  check('el equipo recibe AC_UNLOCK (antes que cualquier otra cosa)', k?.todas[0]?.includes('AC_UNLOCK'), JSON.stringify(k?.todas));
  await responder(k.id, -1002, 'AC_UNLOCK');
  const k2 = await comandos((l) => l.includes('CONTROL DEVICE'));
  check('si no conoce AC_UNLOCK, prueba CONTROL DEVICE', k2?.id === k.id, k2?.texto);
  await responder(k2.id, 0, 'CONTROL');
  const est = await R.call('GET', `/recepcion/${SEDE}/checador/abrir/${ab.body.id}`);
  check('la orden queda "ok"', est.body.estado === 'ok', JSON.stringify(est.body));
  check('la apertura queda registrada como "abrió"', (await o.AperturaPuerta.where({ comandoId: ab.body.id }).first())?.resultado === 'ok');
  const listo = async () => { await o.AperturaPuerta.where({ sedeId: SEDE }).updateAll({ createdAt: new Date(Date.now() - 60_000) }); };
  await listo();
  check('emergencia sin describir → rechazado', (await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'emergencia' })).status === 400);
  const em = await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'emergencia', detalle: 'Socio se desmayó, entra ambulancia', pin: '4321' });
  await esperar(500);
  const bitEm = await o.Bitacora.where({ sedeId: SEDE, accion: 'checador.abrir_puerta_emergencia' }).first();
  check('emergencia: se abre y va aparte en la bitácora', em.status === 201 && !!bitEm, JSON.stringify(em.body));
  k = await comandos((l) => l.includes('AC_UNLOCK'));
  if (k) await responder(k.id, 0, 'AC_UNLOCK');
  await listo();

  // ---------- Visita: pase de un solo uso (se vende en Venta como servicio) ----------
  const venta = await R.call('POST', `/recepcion/${SEDE}/ventas`, { items: [{ tipo: 'producto', id: visita.body.id, cantidad: 2 }], metodo: 'efectivo' });
  check('vender 2 visitas genera 2 pases', venta.status === 201 && venta.body.pasesVisita === 2, JSON.stringify(venta.body).slice(0, 150));
  let puerta = await R.call('GET', `/recepcion/${SEDE}/checador`);
  check('recepción ve 2 botones "Abrir a visita"', puerta.body.pases?.length === 2 && /^de las /.test(puerta.body.pases[0].nombre), JSON.stringify(puerta.body.pases));
  const paseId = puerta.body.pases[0].id;
  await listo();
  const abV = await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'visita', paseId });
  k = await comandos((l) => l.includes('AC_UNLOCK'));
  await responder(k.id, 0, 'AC_UNLOCK');
  await R.call('GET', `/recepcion/${SEDE}/checador/abrir/${abV.body.id}`);
  puerta = await R.call('GET', `/recepcion/${SEDE}/checador`);
  check('al abrir, ese botón desaparece (queda el de la otra visita)', abV.status === 201 && puerta.body.pases.length === 1 && puerta.body.pases[0].id !== paseId, JSON.stringify(puerta.body.pases));
  await listo();
  check('el pase no se puede volver a usar', (await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'visita', paseId })).status === 400);

  // ---------- Socio: abrir desde su ficha ----------
  check('socio sin membresía → no se le abre', (await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'socio', perfilId: socios.sin.yo.id, pin: '4321' })).status === 400);
  const abA = await R.call('POST', `/recepcion/${SEDE}/checador/abrir`, { motivo: 'socio', perfilId: ana, pin: '4321' });
  check('abrir a Ana (tiene cara y acaba de entrar) → sospechosa', abA.status === 201 && abA.body.sospechosa === true, JSON.stringify(abA.body));
  const aps = await A.call('GET', `/checadores/aperturas/${SEDE}`);
  const sosp = aps.body.find((x) => x.motivo === 'socio');
  check('admin ve la apertura sospechosa con razones y recepcionista', sosp?.sospechosa && /cara cargada/.test(sosp.razones) && /entrado con su cara/.test(sosp.razones) && sosp.recepcionista === 'Beto Caja', JSON.stringify(sosp));
  const inc = await A.call('GET', `/sedes/${SEDE}/bitacora?tipo=incidencias`);
  const ven = await A.call('GET', `/sedes/${SEDE}/bitacora?tipo=ventas`);
  const otr = await A.call('GET', `/sedes/${SEDE}/bitacora?tipo=otros`);
  check('bitácora de incidencias: solo incidencias (PIN equivocado)', inc.body.length > 0 && inc.body.every((b) => b.accion.startsWith('checador.') || b.accion.startsWith('asistencia.')) && inc.body.some((b) => b.accion === 'checador.abrir_puerta_pin_incorrecto'), inc.body.map((b) => b.accion).join());
  check('bitácora de ventas: venta y turno, sin aperturas', ven.body.some((b) => b.accion === 'venta.productos') && ven.body.some((b) => b.accion === 'turno.abrir') && !ven.body.some((b) => b.accion.startsWith('checador.')), ven.body.map((b) => b.accion).join());
  check('cambios en el sistema: sin ventas, incidencias ni aperturas', otr.body.length > 0 && !otr.body.some((b) => /^(venta|turno|cobro|inventario)\.|^checador\.abrir_puerta|pin_incorrecto/.test(b.accion)), otr.body.map((b) => b.accion).join());
  check('recepción NO ve las aperturas del admin', (await R.call('GET', `/checadores/aperturas/${SEDE}`)).status === 403);
  k = await comandos((l) => l.includes('AC_UNLOCK'));
  if (k) await responder(k.id, 0, 'AC_UNLOCK');

  // ---------- Borrado en la tablet ----------
  await esperar(2500); // que el inventario de Ana sea "anterior" a la consulta
  // El equipo ahora dice tener 0 usuarios: alguien borró a Ana en la tablet.
  const q = await comandos((l) => l.includes('DATA QUERY USERINFO'), 'ZAM180-TEST,0,0,0,192.168.1.99,10,39,12,0');
  check('bajó el conteo → el servidor pide la lista de usuarios', !!q, '');
  await equipo.post('querydata', '&type=tabledata&tablename=user', '');
  await responder(q.id, 0, 'DATA');
  const fila = await o.ChecadorUsuario.where({ sn: SN, pin: String(PIN) }).first();
  check('Ana queda marcada "sin cuenta" (no se borra el registro)', fila?.quitado === 'cuenta' && fila.quitadoEn !== null, JSON.stringify(fila));
  const er = await R.call('GET', `/recepcion/${SEDE}/socios/${ana}/rostro`);
  check('su perfil dice "Sin cuenta en el checador"', er.body.checadores?.[0]?.estado === 'quitado_cuenta', JSON.stringify(er.body));
  const r1 = await comandos((l) => l.includes(`PIN=${PIN}`));
  check('el sistema NO la vuelve a cargar solo', r1 === null, r1?.texto);
  const rep = await R.call('POST', `/recepcion/${SEDE}/socios/${ana}/rostro/reponer`);
  check('recepción: "Volver a cargar al checador"', rep.status === 201 && rep.body.checadores[0].estado === 'pendiente', JSON.stringify(rep.body));
  const r2 = await comandos((l) => l.includes(`DATA UPDATE USERINFO PIN=${PIN}`));
  check('…y el sistema la da de alta otra vez', !!r2, '');
} catch (e) {
  fail++;
  console.log('ERROR', e.stack ?? e.message);
} finally {
  for (const id of creados) await admin(`/admin/users/${id}`, { method: 'DELETE' });
  console.log(`\nlimpieza: ${creados.length} cuentas de prueba borradas`);
  await db.close();
  if (process.env.CONSERVAR_SEDE === '1') {
    console.log(`CONSERVAR_SEDE=1: la sede ${SEDE} se queda. Bórrala con: node test/e2e/limpiar-sede-prueba.mjs ${SEDE}`);
  } else {
    console.log(execSync(`node test/e2e/limpiar-sede-prueba.mjs ${SEDE}`, { cwd: new URL('../..', import.meta.url), encoding: 'utf8' }).trim());
  }
  console.log(`${pass} OK, ${fail} fallas`);
}
