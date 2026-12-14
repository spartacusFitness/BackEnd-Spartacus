// Datos de DEMOSTRACIÓN de la red social (muro, ánimos, comentarios, reportes, retos y rankings).
// Uso (backend corriendo en :3000):
//   node test/e2e/demo-comunidad.mjs           → crea la sede "prueba-demo" con 8 socios ficticios y su actividad
//   node test/e2e/demo-comunidad.mjs --social  → solo agrega seguidores, notificaciones y una promo a una demo ya creada
//   node test/e2e/demo-comunidad.mjs --borrar  → borra la sede, sus fotos y las cuentas *.demo@ejemplo.com
// AISLADA: todo vive en la sede "prueba-demo" (Los Cabos, lejos de las reales). No toca Dolores, San Felipe ni San Luis.
// Socios: <nombre>.demo@ejemplo.com, contraseña Demo-1234.
import 'dotenv/config';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../../frontend/package.json', import.meta.url));
const { createClient } = require('@supabase/supabase-js');

const SB = process.env.SUPABASE_URL, PUB = process.env.SUPABASE_PUBLISHABLE_KEY, SECRET = process.env.SUPABASE_SECRET_KEY;
const API = 'http://localhost:3000';
const SEDE = 'prueba-demo';
const PASS = 'Demo-1234';
const COORDS = { lat: 25.0, lng: -112.5 }; // en el mar frente a Baja California: lejos de las reales y de las pruebas (22.89,-109.91)
const BACK = new URL('../..', import.meta.url);
const admin = (path, init = {}) => fetch(`${SB}/auth/v1${path}`, { ...init, headers: { apikey: SECRET, Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' } });

async function cuentasDemo() {
  const out = [];
  for (let page = 1; page < 50; page++) {
    const { users = [] } = await (await admin(`/admin/users?page=${page}&per_page=200`)).json();
    out.push(...users.filter((u) => /\.demo@ejemplo\.com$/.test(u.email ?? '')));
    if (users.length < 200) break;
  }
  return out;
}

if (process.argv.includes('--borrar')) {
  console.log(execSync(`node test/e2e/limpiar-sede-prueba.mjs ${SEDE}`, { cwd: BACK, encoding: 'utf8' }).trim());
  const us = await cuentasDemo();
  for (const u of us) await admin(`/admin/users/${u.id}`, { method: 'DELETE' });
  console.log(`cuentas demo borradas: ${us.length}`);
  process.exit(0);
}

const { db } = await import('../../dist/prisma/db.js');
const o = db.orm.public;
for (let i = 0; i < 40; i++) { try { await fetch(API); break; } catch { await new Promise((r) => setTimeout(r, 500)); } }

const b64url = (b) => Buffer.from(b).toString('base64url');
const sha = async (t) => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
/** Inicia sesión y registra un dispositivo (así el backend crea el Perfil). */
async function perfilDe(email) {
  const sb = createClient(SB, PUB, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await sb.auth.signInWithPassword({ email, password: PASS });
  if (error) throw new Error(`login ${email}: ${error.message}`);
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const body = JSON.stringify({ publicKey: { kty, crv, x, y }, remember: false });
  const ts = String(Date.now()), nonce = crypto.randomUUID(), path = '/auth/dispositivo';
  const sig = b64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(['POST', path, ts, nonce, await sha(body)].join('\n'))));
  const r = await fetch(API + path, { method: 'POST', body, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session.access_token}`, 'X-Signature-Timestamp': ts, 'X-Signature-Nonce': nonce, 'X-Signature': sig } });
  if (!r.ok) throw new Error(`dispositivo ${email}: ${r.status} ${await r.text()}`);
  return (await r.json()).id;
}

// ---------- Fechas (hora de México) ----------
const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const dia = (n) => new Date(new Date(`${hoy}T12:00:00Z`).getTime() - n * 86400000).toISOString().slice(0, 10); // hace n días
const dow = (d) => new Date(`${d}T12:00:00Z`).getUTCDay(); // 0 domingo … 6 sábado
const en = (d, h, m = 0) => new Date(`${d}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00-06:00`);
const hace = (n, h, m = 0) => en(dia(n), h, m);
const rango = (a, b) => Array.from({ length: a - b + 1 }, (_, i) => a - i); // de hace a días a hace b días

// Patrón de asistencia de cada socio (días hacia atrás desde hoy).
const habiles = (desde, hasta) => rango(desde, hasta).filter((n) => ![0, 6].includes(dow(dia(n))));
const lunesPasado = ((dow(hoy) + 6) % 7) + 7; // hace cuántos días fue el lunes de la semana pasada
const SOCIOS = [
  { email: 'daniela.demo@ejemplo.com', nombre: 'Daniela Ramírez', apodo: 'Dani', ranking: true, hora: 7, dias: habiles(45, 0) },
  { email: 'enrique.demo@ejemplo.com', nombre: 'Enrique Torres', apodo: 'Kike', ranking: true, hora: 18, dias: rango(78, 0).filter((n) => dow(dia(n)) !== 0 && n % 7 !== 3) },
  { email: 'mario.demo@ejemplo.com', nombre: 'Mario Soto', apodo: null, ranking: true, hora: 6, dias: [...habiles(16, 0), ...[40, 37, 33, 30, 26, 23].filter((n) => ![0, 6].includes(dow(dia(n))))] },
  { email: 'lupita.demo@ejemplo.com', nombre: 'Lupita Mendoza', apodo: 'Lupe', ranking: true, hora: 19, dias: rango(56, 0).filter((n) => [1, 3, 5].includes(dow(dia(n)))) },
  { email: 'rocio.demo@ejemplo.com', nombre: 'Rocío Pérez', apodo: null, ranking: true, hora: 9, dias: [...habiles(lunesPasado, lunesPasado - 4), 0, 14, 17, 21] },
  { email: 'javier.demo@ejemplo.com', nombre: 'Javier Luna', apodo: 'Javi', ranking: true, hora: 20, dias: rango(50, 0).filter((n) => [2, 4].includes(dow(dia(n)))) },
  { email: 'sofia.demo@ejemplo.com', nombre: 'Sofía Herrera', apodo: null, ranking: false, hora: 17, dias: [1, 3, 6, 8, 13, 15, 20, 22, 27, 29, 34] },
  { email: 'karla.demo@ejemplo.com', nombre: 'Karla Ortiz', apodo: null, ranking: false, hora: 8, dias: [2, 1, 0], nueva: true },
];

const FOTOS = ['sedeSanFelipe/imagen1.jpeg', 'sedeSanFelipe/imagen2.jpeg', 'sedeSanFelipe/imagen4.jpeg', 'sedeSanFelipe/imagen5.jpeg', 'sedeSanFelipe/imagen6.jpeg', 'sedeDolores/imagen2.jpeg']
  .map((f) => new URL(`../../../frontend/public/images/${f}`, import.meta.url));
let fotoN = 0;
async function subirFoto(perfilId, cuando) {
  if (fotoN === 0) { // mismo bucket que crea MuroService la primera vez (idempotente)
    const b = await fetch(`${SB}/storage/v1/bucket`, { method: 'POST', headers: { apikey: SECRET, Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'muro', name: 'muro', public: true, file_size_limit: 3 * 1024 * 1024, allowed_mime_types: ['image/jpeg'] }) });
    if (!b.ok && b.status !== 409 && b.status !== 400) throw new Error(`crear bucket muro: ${b.status}`);
  }
  const path = `${SEDE}/${perfilId}/${cuando.getTime()}.jpg`;
  const r = await fetch(`${SB}/storage/v1/object/muro/${path}`, { method: 'POST', body: readFileSync(FOTOS[fotoN++ % FOTOS.length]), headers: { apikey: SECRET, Authorization: `Bearer ${SECRET}`, 'Content-Type': 'image/jpeg', 'x-upsert': 'true' } });
  if (!r.ok) throw new Error(`subir foto: ${r.status} ${await r.text()}`);
  return path;
}

/**
 * Quién sigue a quién, sus avisos (nuevo seguidor y "publicó") y una promo de hoy (aviso de promo).
 * Los avisos de hace más de 2 días quedan leídos; los recientes, sin leer.
 */
async function social(P) {
  if ((await o.Seguimiento.where((x) => x.seguidorId.in(Object.values(P))).select('id').all()).length) {
    console.log('seguimientos demo: ya existían, no se tocan');
    return;
  }
  const { daniela, enrique, mario, lupita, rocio, javier, sofia, karla } = P;
  const sigue = [
    // [seguidor, seguido, hace días]
    [enrique, daniela, 20], [mario, daniela, 15], [lupita, daniela, 12], [karla, daniela, 1],
    [daniela, enrique, 25], [mario, enrique, 18], [javier, enrique, 10], [karla, enrique, 1],
    [rocio, lupita, 9], [sofia, lupita, 6], [daniela, lupita, 4],
    [daniela, mario, 14], [enrique, javier, 7], [lupita, rocio, 3],
    [daniela, karla, 0], [enrique, karla, 0],
  ];
  const leida = (d) => Date.now() - d.getTime() > 2 * 86400000;
  for (const [seguidorId, seguidoId, d] of sigue) {
    const createdAt = hace(d, 21, (d * 7) % 60);
    await o.Seguimiento.create({ seguidorId, seguidoId, createdAt });
    await o.Notificacion.create({ perfilId: seguidoId, tipo: 'seguidor', actorPerfilId: seguidorId, clave: `seguidor:${seguidorId}`, leida: leida(createdAt), createdAt });
  }
  // "X publicó": para cada publicación visible, a quienes ya seguían a su autor en ese momento
  const pubs = await o.Publicacion.where({ sedeId: SEDE, oculta: false }).select('id', 'perfilId', 'createdAt').all();
  let n = 0;
  for (const pb of pubs) {
    for (const [seguidorId, seguidoId, d] of sigue) {
      if (seguidoId !== pb.perfilId || hace(d, 21, (d * 7) % 60) > pb.createdAt) continue;
      const createdAt = new Date(pb.createdAt.getTime() + 1000);
      await o.Notificacion.create({ perfilId: seguidorId, tipo: 'publicacion', actorPerfilId: pb.perfilId, publicacionId: pb.id, leida: leida(createdAt), createdAt });
      n++;
    }
  }
  if (!(await o.Promocion.where({ sedeId: SEDE }).select('id').first())) {
    await o.Promocion.create({ sedeId: SEDE, nombre: 'Proteína + shaker', descripcion: 'Solo hoy en recepción.', precio: 59900 });
  }
  console.log(`social: ${sigue.length} seguimientos, ${sigue.length + n} notificaciones, 1 promo de hoy`);
}

if (process.argv.includes('--social')) {
  const P = {};
  for (const s of SOCIOS) {
    const p = await o.Perfil.where({ email: s.email }).select('id').first();
    if (!p) { console.error(`Falta ${s.email}: crea la demo primero (sin --social).`); process.exit(1); }
    P[s.email.split('.')[0]] = p.id;
  }
  if (!(await o.Sede.first({ id: SEDE }))) { console.error('No existe la sede demo.'); process.exit(1); }
  await social(P);
  await db.close();
  process.exit(0);
}
if (await o.Sede.first({ id: SEDE })) { console.error(`La sede ${SEDE} ya existe. Bórrala antes con --borrar (o usa --social para solo agregar seguidores).`); process.exit(1); }

try {
  // ---------- Sede, plan y retos ----------
  await o.Sede.create({ id: SEDE, nombre: 'Demo Comunidad', ciudad: 'Demo', direccion: 'Datos de demostración (borrar con --borrar)', ...COORDS });
  const plan = await o.Plan.create({ sedeId: SEDE, nombre: 'Mensual', tipo: 'mes', duracionDias: 30, precio: 45000 });
  const mesIni = `${hoy.slice(0, 8)}01`;
  const finMes = new Date(Date.UTC(+hoy.slice(0, 4), +hoy.slice(5, 7), 0)).toISOString().slice(0, 10);
  const mesAnt = new Date(Date.UTC(+hoy.slice(0, 4), +hoy.slice(5, 7) - 2, 1)).toISOString().slice(0, 10);
  const finAnt = new Date(Date.UTC(+hoy.slice(0, 4), +hoy.slice(5, 7) - 1, 0)).toISOString().slice(0, 10);
  const retoMes = await o.Reto.create({ sedeId: SEDE, nombre: 'Reto del mes: 10 días', descripcion: 'Ven 10 días distintos este mes.', meta: 10, desde: en(mesIni, 0), hasta: en(finMes, 23, 59), premio: 'Playera Spartacus' });
  const retoAnt = await o.Reto.create({ sedeId: SEDE, nombre: 'Reto 15 días', descripcion: 'Ven 15 días distintos el mes pasado.', meta: 15, desde: en(mesAnt, 0), hasta: en(finAnt, 23, 59), premio: 'Shaker' });

  // ---------- Socios ----------
  const ex = new Set((await cuentasDemo()).map((u) => u.email));
  const P = {};
  for (const s of SOCIOS) {
    if (!ex.has(s.email)) {
      const r = await admin('/admin/users', { method: 'POST', body: JSON.stringify({ email: s.email, password: PASS, email_confirm: true, user_metadata: { full_name: s.nombre, ubicacion: COORDS } }) });
      if (!r.ok) throw new Error(`crear ${s.email}: ${r.status} ${await r.text()}`);
    }
    const id = await perfilDe(s.email);
    await o.Perfil.where({ id }).update({ sedeId: SEDE, nombre: s.nombre, apodo: s.apodo, enRanking: s.ranking });
    await o.Membresia.create({ perfilId: id, sedeId: SEDE, planId: plan.id, inicio: hace(s.nueva ? 3 : 80, 12), fin: hace(s.nueva ? -27 : -15, 12) });
    const dias = [...new Set(s.dias)].sort((a, b) => b - a);
    await o.Asistencia.createAll(dias.map((n, i) => ({ perfilId: id, sedeId: SEDE, origen: 'recepcion', resultado: 'permitida', createdAt: hace(n, s.hora, (i * 7) % 50) })));
    P[s.email.split('.')[0]] = id;
    console.log(`socio ${s.nombre}: ${dias.length} visitas`);
  }
  const { daniela, enrique, mario, lupita, rocio, javier, sofia, karla } = P;
  for (const p of [daniela, enrique, mario, lupita, javier]) await o.RetoInscripcion.create({ retoId: retoMes.id, perfilId: p, createdAt: en(mesIni, 9) });
  for (const p of [daniela, enrique, lupita]) await o.RetoInscripcion.create({ retoId: retoAnt.id, perfilId: p, createdAt: en(mesAnt, 9) });

  // ---------- Muro ----------
  const medalla = (clave, titulo, descripcion) => JSON.stringify({ clave, titulo, descripcion });
  const posts = [
    // [autor, cuándo, tipo, texto, foto?, ref?]
    [enrique, hace(9, 19, 10), 'logro', '50 visitas y contando 💪', false, medalla('visitas50', '50 visitas', 'Viniste 50 días.')],
    [lupita, hace(8, 20, 5), 'texto', 'Alguien que me recomiende un buen pre-entreno que no dé taquicardia? 😅', false],
    [daniela, hace(7, 7, 45), 'texto', 'Así amaneció el gym hoy, casi vacío a las 7. Recomiendo el horario 🙌', true],
    [javier, hace(6, 21, 0), 'texto', 'Primera vez que hago 100 kg en sentadilla!!! Gracias coach por la paciencia', true],
    [mario, hace(5, 6, 50), 'logro', 'Ya van 10 seguidos, ni la lluvia me paró', false, medalla('racha10', 'Racha de 10', '10 días seguidos.')],
    [sofia, hace(5, 18, 30), 'texto', 'Clase de funcional de hoy 🔥🔥 me quiero morir pero valió la pena', true],
    [daniela, hace(4, 8, 0), 'reto', 'Reto del mes pasado cumplido ✅ por mi shaker!', false, JSON.stringify({ clave: `reto:${retoAnt.id}`, titulo: retoAnt.nombre, descripcion: `Reto cumplido: 15 de ${retoAnt.meta} días.` })],
    [rocio, hace(3, 10, 15), 'logro', 'Semana completa por primera vez 🥹', false, medalla('semana5', 'Semana completa', '5 días en una misma semana.')],
    [enrique, hace(3, 19, 40), 'texto', 'Rutina de espalda de hoy: dominadas, remo con barra, jalón al pecho y pull-over. ¿Qué le agregarían?', false],
    [karla, hace(2, 8, 40), 'logro', 'Primer día en Spartacus, nerviosa pero feliz', false, medalla('primera', 'Primer día', 'Tu primera visita al gym.')],
    [lupita, hace(1, 19, 20), 'texto', 'Pierna hoy. Mañana no voy a poder bajar escaleras 🫠', true],
    [javier, hace(1, 21, 10), 'texto', 'VENDO SUPLEMENTOS BARATOS MANDEN DM 💊💊 precio especial', false], // la reportan 3 → oculta
    [mario, hace(0, 7, 5), 'texto', 'Buenos días gente, ¿quién más entrena temprano?', false],
    [daniela, hace(0, 7, 55), 'texto', 'Nueva rutina generada desde la app, a ver qué tal 👀', true],
  ];
  const ids = [];
  for (const [perfilId, createdAt, tipo, texto, foto, ref] of posts) {
    const fotoPath = foto ? await subirFoto(perfilId, createdAt) : null;
    const p = await o.Publicacion.create({ sedeId: SEDE, perfilId, tipo, texto, fotoPath, ref: ref ?? null, createdAt });
    ids.push({ id: p.id, autor: perfilId, cuando: createdAt });
  }
  const todos = Object.values(P);
  const min = (d, m) => new Date(d.getTime() + m * 60000);
  // Ánimos: cada publicación recibe de varios socios (no de su autor)
  const animos = [6, 3, 5, 7, 5, 4, 6, 4, 2, 7, 3, 0, 2, 1];
  for (const [i, x] of ids.entries()) {
    const quien = todos.filter((p) => p !== x.autor).slice(0, animos[i]);
    if (quien.length) await o.PublicacionReaccion.createAll(quien.map((perfilId, k) => ({ publicacionId: x.id, perfilId, createdAt: min(x.cuando, 5 + k * 11) })));
  }
  const comentarios = [
    [0, daniela, 'Qué máquina Kike!! 🔥'], [0, mario, 'Ya te voy alcanzando jaja'],
    [1, rocio, 'Yo tomo solo café negro antes y me funciona'], [1, enrique, 'Pregúntale al coach, depende mucho de cuánta cafeína aguantes'], [1, lupita, 'Gracias!! voy a probar el café primero'],
    [2, javier, 'Las 7 am es otro nivel de disciplina'],
    [3, enrique, 'Eso Javi!! 💯'], [3, daniela, 'Felicidades!!'], [3, lupita, 'Wooow'],
    [4, karla, 'Qué motivación, ojalá llegar a eso'],
    [5, lupita, 'Mañana voy a esa clase'],
    [7, daniela, 'Bien Rocío!! 👏'],
    [8, mario, 'Remo con mancuerna a una mano, a mí me ayudó mucho'], [8, javier, 'Face pulls al final para los hombros'],
    [9, daniela, '¡Bienvenida Karla! Aquí todos empezamos igual 💪'], [9, enrique, 'Bienvenida! Cualquier duda pregunta'], [9, rocio, 'Bienvenida 🙌'],
    [10, sofia, 'Jajaja te entiendo perfecto'],
    [12, daniela, 'Yo! 6:45 diario ☀️'], [12, enrique, 'Yo prefiero en la tarde jaja'],
  ];
  for (const [k, [i, perfilId, texto]] of comentarios.entries()) await o.PublicacionComentario.create({ publicacionId: ids[i].id, perfilId, texto, createdAt: min(ids[i].cuando, 15 + k * 4) });
  // Moderación: una oculta por 3 reportes (aparece en la pestaña Muro del admin) y otra con 1 reporte
  const spam = ids[11];
  for (const [k, perfilId] of [daniela, enrique, lupita].entries()) await o.PublicacionReporte.create({ publicacionId: spam.id, perfilId, motivo: 'spam', createdAt: min(spam.cuando, 20 + k * 10) });
  await o.Publicacion.where({ id: spam.id }).update({ oculta: true });
  await o.PublicacionReporte.create({ publicacionId: ids[1].id, perfilId: sofia, motivo: 'no es del gym', createdAt: min(ids[1].cuando, 60) });
  await social(P);

  console.log(`\nListo: sede ${SEDE} ("Demo Comunidad") con ${SOCIOS.length} socios, ${posts.length} publicaciones (${posts.filter((p) => p[4]).length} con foto), ${comentarios.length} comentarios, 2 retos.`);
  console.log(`Entra como socio con cualquiera de: ${SOCIOS.map((s) => s.email).join(', ')} — contraseña ${PASS}`);
  console.log('Para quitarlo todo: node test/e2e/demo-comunidad.mjs --borrar');
} catch (e) {
  console.error('ERROR', e.stack ?? e.message);
  console.error('Quedó a medias; bórralo con: node test/e2e/demo-comunidad.mjs --borrar');
  process.exitCode = 1;
} finally {
  await db.close();
}
