// Uso (backend corriendo en :3000): node test/e2e/muro.mjs — rostro registrado por el socio, rutina generada por el
// socio, muro de la comunidad (publicar, fotos, medallas, ánimos, comentarios, reportes, moderación) y rankings.
// AISLADA: crea una sede temporal "prueba-…" y cuentas @ejemplo.com; al final borra la sede, todo lo suyo, las
// fotos subidas y esas cuentas. No toca las sedes reales.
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

const hoyMx = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const menos = (n) => new Date(new Date(`${hoyMx}T12:00:00Z`).getTime() - n * 86400000).toISOString().slice(0, 10);
const T = Date.now();
const SEDE = `prueba-${T.toString(36)}`;
const COORDS = { lat: 22.89, lng: -109.91 }; // lejos de las sedes reales
const creados = [];
const o = db.orm.public;
const rostros = []; // fotos de rostro subidas (bucket privado) para borrarlas al final
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');
const subir = async (bucket, firma) => {
  const sb = createClient(SB, PUB, { auth: { persistSession: false } });
  const { error } = await sb.storage.from(bucket).uploadToSignedUrl(firma.path, firma.token, new Blob([jpeg], { type: 'image/jpeg' }), { contentType: 'image/jpeg' });
  return !error;
};
try {
  // ---------- Preparación ----------
  const adminEmail = `admin.mu.${T}@ejemplo.com`;
  creados.push(await nuevaCuenta(adminEmail, { full_name: 'Admin Muro' }));
  await persona(adminEmail, 'Fuerte-1234');
  execSync(`npm run rol -- ${adminEmail} admin`, { cwd: new URL('../..', import.meta.url), stdio: 'pipe' });
  const A = await persona(adminEmail, 'Fuerte-1234');
  check('crear sede temporal aislada', (await A.call('POST', '/sedes', { id: SEDE, nombre: 'Prueba E2E', ciudad: 'Prueba', direccion: 'Temporal', ...COORDS })).status === 201, SEDE);
  const coachEmail = `coach.mu.${T}@ejemplo.com`;
  creados.push(await nuevaCuenta(coachEmail, { full_name: 'Coach Beto' }));
  await persona(coachEmail, 'Fuerte-1234');
  await A.call('POST', `/sedes/${SEDE}/coaches`, { nombre: 'Coach Beto', email: coachEmail });
  const C = await persona(coachEmail, 'Fuerte-1234');
  for (const [nombre, categoria, equipo] of [['Press de banca', 'pecho', 'barra'], ['Remo con mancuerna', 'espalda', 'mancuernas'], ['Sentadilla', 'pierna', 'barra'], ['Prensa', 'pierna', 'maquina'], ['Press militar', 'hombro', 'mancuernas'], ['Curl', 'bicep', 'mancuernas'], ['Fondos', 'tricep', 'peso_corporal'], ['Plancha', 'abdomen', 'peso_corporal']]) {
    await C.call('POST', `/coach/${SEDE}/ejercicios`, { nombre, categoria, equipo, series: 3, repeticiones: '10-12' });
  }
  const plan = await A.call('POST', `/sedes/${SEDE}/planes`, { nombre: 'Mes', tipo: 'mes', duracionDias: 30, precio: 45000 });
  const socios = [];
  for (const [n, vigente] of [['Daniela Ramírez', true], ['Lupita Mendoza', true], ['Rocío Pérez', true], ['Mario Soto', true], ['Sin Membresía', false]]) {
    const e = `${n.split(' ')[0].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')}.mu.${T}@ejemplo.com`;
    creados.push(await nuevaCuenta(e, { full_name: n, ubicacion: COORDS }));
    const p = await persona(e, 'Fuerte-1234');
    if (vigente) await o.Membresia.create({ perfilId: p.yo.id, sedeId: SEDE, planId: plan.body.id, inicio: new Date(`${menos(10)}T12:00:00Z`), fin: new Date(`${menos(-20)}T12:00:00Z`) });
    if (vigente) await o.Asistencia.createAll([0, 1].map((i) => ({ perfilId: p.yo.id, sedeId: SEDE, origen: 'recepcion', resultado: 'permitida', createdAt: new Date(`${menos(i)}T12:00:00-06:00`) })));
    socios.push(p);
  }
  const [D, L, R, M, X] = socios;
  check('socios en la sede de prueba', D.yo.sede?.id === SEDE || (await D.call('GET', '/yo/membresia')).body.sedeId === SEDE);

  // ---------- 1. Rostro registrado por el propio socio ----------
  const rx = await X.call('GET', '/yo/rostro');
  check('sin membresía: no puede registrar su rostro', rx.status === 200 && rx.body.puedeRegistrar === false, JSON.stringify(rx.body).slice(0, 120));
  check('sin membresía: no recibe enlace de subida', (await X.call('POST', '/yo/rostro/subida')).status === 400);
  const rd0 = await D.call('GET', '/yo/rostro');
  check('con membresía y sin foto: puede registrar', rd0.body.puedeRegistrar === true && rd0.body.tieneRostro === false);
  const firma = await D.call('POST', '/yo/rostro/subida');
  check('enlace firmado a su carpeta', firma.status === 201 && firma.body.path.startsWith(`${D.yo.id}/`), firma.status);
  rostros.push(firma.body.path);
  check('sube la foto', await subir('rostros', firma.body));
  check('no puede guardar la foto de otra persona', (await D.call('POST', '/yo/rostro', { path: `${L.yo.id}/123.jpg` })).status === 400);
  const g = await D.call('POST', '/yo/rostro', { path: firma.body.path });
  check('guarda su rostro (recibe PIN)', g.status === 201 && g.body.tieneRostro === true && !!g.body.pin && g.body.puedeRegistrar === false, JSON.stringify(g.body).slice(0, 160));
  check('ya registrado: cambiarla es en recepción', (await D.call('POST', '/yo/rostro/subida')).status === 400);
  const bit = await o.Bitacora.where({ sedeId: SEDE, accion: 'rostro.registrar_socio' }).all();
  check('queda en la bitácora como registro del socio', bit.length === 1 && bit[0].actorPerfilId === D.yo.id);

  // ---------- 2. Rutina generada por el socio ----------
  check('sin membresía: no genera rutina', (await X.call('POST', '/yo/rutina/generar', {})).status === 403);
  const gen = await D.call('POST', '/yo/rutina/generar', { dias: 3 });
  check('genera propuesta de 3 días', gen.status === 200 && gen.body.rutina.dias.length === 3, gen.status);
  check('la propuesta trae nombres para verla', gen.body.vista?.dias?.[0]?.ejercicios?.[0]?.nombre?.length > 0);
  check('días fuera de rango → 400', (await D.call('POST', '/yo/rutina/generar', { dias: 9 })).status === 400);
  const guard = await D.call('PUT', '/yo/rutina', gen.body.rutina);
  check('la acepta: queda como su rutina, "propia" y sin coach', guard.status === 200 && guard.body.propia === true && guard.body.coach === null, JSON.stringify(guard.body).slice(0, 100));
  const ficha = await D.call('GET', '/yo/entrenamiento');
  check('aparece en su app', ficha.body.rutina?.id === guard.body.id);
  const fc = await C.call('GET', `/coach/${SEDE}/socios/${D.yo.id}`);
  check('el coach la ve y puede cambiarla', fc.status === 200 && fc.body.rutina?.id === guard.body.id, fc.status);
  const otroEj = (await o.Ejercicio.where({ sedeId: SEDE }).first()).id;
  check('no puede meter ejercicios de otra sede', (await D.call('PUT', '/yo/rutina', { nombre: 'X', dias: [{ diaSemana: 1, categorias: [], ejercicios: [{ ejercicioId: 999999, series: 3, repeticiones: '10' }] }] })).status === 400 && !!otroEj);

  // ---------- 3. Muro ----------
  check('sin membresía: no ve el muro', (await X.call('GET', '/yo/muro')).status === 403);
  check('publicación vacía → 400', (await D.call('POST', '/yo/muro', { texto: '   ' })).status === 400);
  const p1 = await D.call('POST', '/yo/muro', { texto: 'Primer día con mi rutina nueva 💪' });
  check('publica texto', p1.status === 201 && p1.body.mia === true && p1.body.autor.nombre === 'Daniela R.', JSON.stringify(p1.body).slice(0, 140));
  const fm = await L.call('POST', '/yo/muro/foto');
  check('enlace para foto del muro', fm.status === 201 && fm.body.path.startsWith(`${SEDE}/${L.yo.id}/`), fm.status);
  check('sube foto al muro', await subir('muro', fm.body));
  const p2 = await L.call('POST', '/yo/muro', { texto: 'Hoy pierna', fotoPath: fm.body.path });
  check('publica con foto (URL pública)', p2.status === 201 && p2.body.fotoUrl?.includes('/object/public/muro/'), p2.status);
  check('foto de otra persona → 400', (await D.call('POST', '/yo/muro', { fotoPath: fm.body.path })).status === 400);
  const feed = await L.call('GET', '/yo/muro');
  check('el muro muestra lo nuevo primero', feed.status === 200 && feed.body.publicaciones[0].id === p2.body.id && feed.body.publicaciones[1].id === p1.body.id);
  check('el muro no expone correos', !JSON.stringify(feed.body).includes('@'));

  // Logros y retos: solo lo que de verdad obtuvo
  check('compartir medalla que no tiene → 400', (await D.call('POST', '/yo/muro', { logro: 'visitas100' })).status === 400);
  const pl = await D.call('POST', '/yo/muro', { logro: 'primera', texto: '¡Mi primera medalla!' });
  check('comparte medalla obtenida', pl.status === 201 && pl.body.tipo === 'logro' && pl.body.insignia?.titulo === 'Primer día', JSON.stringify(pl.body.insignia));

  // Ánimos y comentarios
  check('dar ánimo', (await L.call('PUT', `/yo/muro/${p1.body.id}/animo`, { si: true })).body.animos === 1);
  check('ánimo es uno por persona', (await L.call('PUT', `/yo/muro/${p1.body.id}/animo`, { si: true })).body.animos === 1);
  await R.call('PUT', `/yo/muro/${p1.body.id}/animo`, { si: true });
  check('quitar ánimo', (await L.call('PUT', `/yo/muro/${p1.body.id}/animo`, { si: false })).body.animos === 1);
  const com = await L.call('POST', `/yo/muro/${p1.body.id}/comentarios`, { texto: '¡Vamos!' });
  check('comentar', com.status === 201 && com.body.length === 1 && com.body[0].mio === true);
  check('otra persona no borra el comentario', (await D.call('DELETE', `/yo/muro/${p1.body.id}/comentarios/${com.body[0].id}`)).status === 403);
  const f2 = (await D.call('GET', '/yo/muro')).body.publicaciones.find((x) => x.id === p1.body.id);
  check('contadores en el muro', f2.animos === 1 && f2.comentarios === 1 && f2.meAnima === false);

  // Borrar y reportar
  check('no borra publicaciones ajenas', (await D.call('DELETE', `/yo/muro/${p2.body.id}`)).status === 403);
  check('no se reporta a sí misma', (await L.call('POST', `/yo/muro/${p2.body.id}/reporte`, {})).status === 400);
  check('reporte 1', (await D.call('POST', `/yo/muro/${p2.body.id}/reporte`, { motivo: 'spam' })).body.oculta === false);
  check('reportar dos veces → 409', (await D.call('POST', `/yo/muro/${p2.body.id}/reporte`, {})).status === 409);
  await R.call('POST', `/yo/muro/${p2.body.id}/reporte`, {});
  check('con 3 reportes se oculta', (await M.call('POST', `/yo/muro/${p2.body.id}/reporte`, {})).body.oculta === true);
  check('oculta: los demás ya no la ven', !(await D.call('GET', '/yo/muro')).body.publicaciones.some((x) => x.id === p2.body.id));
  const suya = (await L.call('GET', '/yo/muro')).body.publicaciones.find((x) => x.id === p2.body.id);
  check('su autora la ve marcada como oculta', suya?.oculta === true);
  check('coach NO modera el muro', (await C.call('GET', `/sedes/${SEDE}/muro/reportadas`)).status === 403);
  const rep = await A.call('GET', `/sedes/${SEDE}/muro/reportadas`);
  check('admin ve la reportada con 3 reportes', rep.status === 200 && rep.body.some((x) => x.id === p2.body.id && x.reportes === 3), JSON.stringify(rep.body).slice(0, 140));
  check('admin la vuelve a mostrar', (await A.call('PATCH', `/sedes/${SEDE}/muro/${p2.body.id}`, { oculta: false })).status === 204);
  check('visible otra vez y sin reportes', (await D.call('GET', '/yo/muro')).body.publicaciones.some((x) => x.id === p2.body.id) && !(await A.call('GET', `/sedes/${SEDE}/muro/reportadas`)).body.some((x) => x.id === p2.body.id));
  check('admin borra una publicación', (await A.call('DELETE', `/sedes/${SEDE}/muro/${p2.body.id}`)).status === 204);
  check('borrado por admin queda en la bitácora', (await o.Bitacora.where({ sedeId: SEDE, accion: 'muro.borrar' }).all()).length === 1);
  check('la autora borra la suya', (await D.call('DELETE', `/yo/muro/${pl.body.id}`)).status === 204);

  // ---------- Rankings por categoría ----------
  await D.call('PUT', '/yo/ranking', { participar: true });
  await L.call('PUT', '/yo/ranking', { participar: true });
  const cm = await L.call('GET', '/yo/comunidad');
  const cats = cm.body.rankings?.map((x) => x.clave).join(',');
  check('4 categorías de ranking', cats === 'asistencia,racha,medallas,retos', cats);
  const asis = cm.body.rankings.find((x) => x.clave === 'asistencia');
  check('ranking de asistencia con quienes participan', asis.participantes === 2 && asis.top.every((x) => x.valor === 2), JSON.stringify(asis.top));
  const med = cm.body.rankings.find((x) => x.clave === 'medallas');
  check('ranking de medallas', med.top.length === 2 && med.top[0].valor >= 1);
  check('quien no participa no aparece', !JSON.stringify(cm.body.rankings).includes('Rocío'));
} catch (e) {
  fail++;
  console.log('ERROR', e.stack ?? e.message);
} finally {
  if (rostros.length) await fetch(`${SB}/storage/v1/object/rostros`, { method: 'DELETE', headers: { apikey: SECRET, Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: rostros }) });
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
