// Autoverificación del protocolo PUSH de ZKTeco (sin BD ni equipo): node test/zk-protocolo.check.mjs (tras npm run build)
// Los ejemplos son el formato real que mandó el SpeedFace-V4L (ZAM180 3.0.37) el 2026-12-05.
import assert from 'node:assert/strict';
const zk = await import('../dist/checador/zk-protocolo.js');

// Checadas: PIN \t hora local \t estado \t verificación \t …
const ch = zk.leerChecadas('1\t2026-04-30 11:00:18\t0\t25\t0\t0\t0\t0\t0\t0\t75739\n\n100001\t2026-12-05 18:30:00\t0\t15\t0\nbasura\n');
assert.equal(ch.length, 2);
assert.deepEqual(ch[0], { pin: '1', horaLocal: '2026-04-30 11:00:18', estado: 0, verificacion: 25 });
assert.equal(ch[1].verificacion, 15);
// Hora del equipo = México (UTC-6)
assert.equal(zk.horaEquipo('2026-12-05 18:30:00').toISOString(), '2026-12-06T00:30:00.000Z');
assert.equal(zk.horaEquipo('no es hora'), null);
assert.equal(zk.horaParaEquipo(new Date('2026-12-06T00:30:00Z')), '2026-12-05 18:30:00');

// Usuarios: OPERLOG ("USER PIN=…") y querydata ("user pin=…")
const us = zk.leerUsuarios('USER PIN=1\tName=aalan\tPri=14\tPasswd=x\tCard=\tGrp=1\nOPLOG 4\t0\t2026-12-05\nuser uid=3\tpin=999\tname=EDGE\tprivilege=0\n');
assert.deepEqual(us, [
  { pin: '1', nombre: 'aalan', privilegio: 14 },
  { pin: '999', nombre: 'EDGE', privilegio: 0 },
]);

// Respuestas a comandos (INFO agrega líneas extra que se ignoran)
assert.deepEqual(zk.leerRespuestas('ID=1&Return=0&CMD=INFO\n~DeviceName=SpeedFace-V4L\nID=7&Return=-1&CMD=DATA\n'), [
  { id: 1, codigo: 0, cmd: 'INFO' },
  { id: 7, codigo: -1, cmd: 'DATA' },
]);

// INFO de getrequest
assert.deepEqual(zk.leerInfo('ZAM180-NF40VA-Ver3.0.37,442,0,83,192.168.1.72,10,39,12,350,11110,0,0,0'), { firmware: 'ZAM180-NF40VA-Ver3.0.37', usuarios: 442, rostros: 350 });

// Nombre seguro para la pantalla y comandos
assert.equal(zk.nombreEquipo('José Ñúñez\tde la O = Peña Martínez'), 'Jose Nunez de la O Pena');
assert.equal(zk.nombreEquipo(''), 'Socio');
assert.equal(zk.cmd.alta('100001', 'Ana'), 'DATA UPDATE USERINFO PIN=100001\tName=Ana\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000\tVerify=-1');
assert.match(zk.cmd.rostro('100001', 'QUJD'), /^DATA UPDATE BIOPHOTO PIN=100001\tType=9\tSize=4\tContent=QUJD\t/);
assert.equal(zk.cmd.baja('7'), 'DATA DELETE USERINFO PIN=7');
assert.match(zk.opciones('SN1', null, '123'), /^GET OPTION FROM: SN1\r\nATTLOGStamp=None\r\nOPERLOGStamp=123\r\n/);
// Caras: BIODATA tipo 9 (y 2), BIOPHOTO y FACE; huellas/palmas (tipo 1, 8) y no válidas se ignoran
assert.deepEqual(
  zk.leerRostros('BIODATA Pin=100001\tNo=0\tIndex=0\tValid=1\tType=9\tTmp=AAA\nbiodata pin=5\ttype=1\ttmp=x\nBIOPHOTO PIN=100002\tType=9\nFACE PIN=7\tFID=0\tValid=1\nBIODATA Pin=8\tType=9\tValid=0\nUSER PIN=9\n'),
  ['100001', '100002', '7'],
);
assert.equal(zk.cmd.abrir(), 'AC_UNLOCK');
console.log('zk-protocolo: OK');
