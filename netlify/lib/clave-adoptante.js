// netlify/lib/clave-adoptante.js  (v63)
//
// Acceso del adoptante a su panel personal con una CLAVE PROPIA de 6 dígitos.
// Reemplaza la clave de v58–v62 (últimos 4 dígitos de la cédula).
//
// Qué cambia y por qué:
//   • La clave la elige el adoptante (6 dígitos, 1.000.000 de combinaciones) y se
//     rechazan las fáciles (111111, 123456, partes de su cédula…).
//   • Se guarda CIFRADA: PBKDF2-SHA256 (600.000 vueltas, sal propia) sobre un
//     HMAC con una "pimienta" secreta que vive solo en Netlify (PORTAL_PEPPER).
//     Si alguien copiara la base de datos, sin la pimienta no puede probar claves.
//     Nadie puede leerla: ni el administrador.
//   • Al entrar, el navegador recibe una cookie HttpOnly firmada (el JavaScript de
//     la página no la puede leer). Con "Recordar este dispositivo" dura 30 días.
//     La clave ya no viaja con cada petición.
//   • "Cerrar sesión en todos mis dispositivos" y cualquier cambio o
//     restablecimiento de clave invalidan las cookies anteriores (sesion_gen).
//   • Freno de intentos por correo + dirección IP (quien escribe claves malas solo
//     se bloquea a sí mismo) y un tope diario por correo.
//   • Migración: quien todavía no tiene clave propia entra UNA vez con la de antes
//     (últimos 4 dígitos de la cédula) o con un código temporal que le da el
//     administrador, y el panel le pide crear la nueva antes de mostrar nada.
//
// Variable de entorno (Netlify): PORTAL_PEPPER — texto aleatorio de 32+ caracteres.
// Si falta, el acceso responde con un error claro (nunca entra sin verificar).

const crypto = require('crypto');
const F = require('./finanzas');

const ITER = 600000;
const COOKIE = '__Host-portal';
const DIAS_RECORDAR = 30;
const HORAS_SIN_RECORDAR = 12;
const MIN_CAMBIO = 15;              // sesión limitada para crear la clave nueva
const MAX_FALLOS = 5;               // por correo + IP
const BLOQUEO_MIN = 15;
const TOPE_DIA = 30;                // fallos por correo (de cualquier IP) en 24 h
const HORAS_TEMPORAL = 24;

const ahoraSeg = () => Math.floor(Date.now() / 1000);
const b64u = (x) => Buffer.from(x).toString('base64url');

function pimienta() {
  const p = process.env.PORTAL_PEPPER || '';
  if (p.length < 32) {
    const e = new Error('El acceso al panel no está configurado (falta PORTAL_PEPPER en Netlify). Escríbenos por WhatsApp.');
    e.status = 503; throw e;
  }
  return p;
}
function igual(a, b) {
  const A = Buffer.from(String(a)); const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
function pbkdf2(txt, sal, iter) {
  return new Promise((res, rej) => crypto.pbkdf2(txt, sal, iter, 32, 'sha256', (e, k) => (e ? rej(e) : res(k))));
}
const conPimienta = (clave) => crypto.createHmac('sha256', pimienta()).update(String(clave)).digest('hex');

async function cifrar(clave) {
  const sal = crypto.randomBytes(16);
  const h = await pbkdf2(conPimienta(clave), sal, ITER);
  return `pbkdf2$${ITER}$${sal.toString('hex')}$${h.toString('hex')}`;
}
async function coincide(clave, guardado) {
  const p = String(guardado || '').split('$');
  if (p.length !== 4 || p[0] !== 'pbkdf2') return false;
  const iter = parseInt(p[1], 10);
  if (!(iter >= 100000 && iter <= 5000000)) return false;
  const dado = await pbkdf2(conPimienta(clave), Buffer.from(p[2], 'hex'), iter);
  const esperado = Buffer.from(p[3], 'hex');
  return esperado.length === dado.length && crypto.timingSafeEqual(dado, esperado);
}

// ── ¿La clave es aceptable? Devuelve el motivo si no lo es, o null ─────────
const COMUNES = new Set(['123456', '654321', '123123', '112233', '121212', '159753', '147258', '258369', '789456',
  '102030', '010203', '246810', '135790', '111222', '696969', '131313', '232323', '123321', '000123', '202020', '101010']);
function motivoClaveDebil(clave, cc) {
  const c = String(clave || '');
  if (!/^\d{6}$/.test(c)) return 'La clave debe tener exactamente 6 números.';
  if (/^(\d)\1{5}$/.test(c)) return 'No uses el mismo número repetido (por ejemplo 111111).';
  const dig = c.split('').map(Number);
  const sube = dig.every((d, i) => i === 0 || d === (dig[i - 1] + 1) % 10);
  const baja = dig.every((d, i) => i === 0 || d === (dig[i - 1] + 9) % 10);
  if (sube || baja) return 'No uses números seguidos (por ejemplo 123456 o 987654).';
  if (COMUNES.has(c)) return 'Esa clave es muy común. Elige otra.';
  const ced = String(cc || '').replace(/\D/g, '');
  if (ced.length >= 6) {
    for (let i = 0; i + 4 <= ced.length; i++) if (c.includes(ced.slice(i, i + 4))) return 'No uses números de tu cédula: es un dato que otras personas conocen.';
  }
  return null;
}

// ── Sesión (cookie firmada) ────────────────────────────────────────────────
const llaveSesion = () => crypto.createHmac('sha256', pimienta()).update('sesion-portal-v63').digest();
function firmar(payload) {
  const p = b64u(JSON.stringify(payload));
  return `${p}.${b64u(crypto.createHmac('sha256', llaveSesion()).update(p).digest())}`;
}
function leerCookie(event, nombre) {
  const h = (event && event.headers) || {};
  const raw = h.cookie || h.Cookie || '';
  for (const parte of String(raw).split(';')) {
    const i = parte.indexOf('=');
    if (i > 0 && parte.slice(0, i).trim() === nombre) return parte.slice(i + 1).trim();
  }
  return null;
}
// Devuelve { cc, g, t:'full'|'cambio', exp, r } o null (sin validar sesion_gen: ver sesionVigente)
function leerSesion(event) {
  try {
    const v = leerCookie(event, COOKIE);
    if (!v) return null;
    const [p, sig] = v.split('.');
    if (!p || !sig) return null;
    if (!igual(sig, b64u(crypto.createHmac('sha256', llaveSesion()).update(p).digest()))) return null;
    const s = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (s.v !== 1 || !(s.exp > ahoraSeg()) || !/^\d{4,20}$/.test(String(s.cc || ''))) return null;
    return s;
  } catch (e) { return null; }
}
function cookieSesion({ cc, gen, tipo, recordar }) {
  const ya = ahoraSeg();
  const dur = tipo === 'cambio' ? MIN_CAMBIO * 60 : (recordar ? DIAS_RECORDAR * 86400 : HORAS_SIN_RECORDAR * 3600);
  const s = { v: 1, cc: String(cc), g: Number(gen) || 0, t: tipo, r: !!recordar, iat: ya, exp: ya + dur };
  // Sin "recordar": cookie de sesión del navegador (se borra al cerrarlo), con tope de 12 h en el servidor
  const maxAge = (tipo === 'cambio' || recordar) ? `; Max-Age=${dur}` : '';
  return `${COOKIE}=${firmar(s)}; Path=/${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}
const cookieBorrar = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

const genDe = (filas) => Math.max(0, ...filas.map((x) => Number(x.sesion_gen) || 0));
const adopcionesDe = (cc) => F.leerAdopcionesDe(String(cc));

// La sesión sigue valiendo si nadie la invalidó después (cambio de clave, "cerrar en todos", restablecer)
async function sesionVigente(event, tipos = ['full']) {
  const s = leerSesion(event);
  if (!s || !tipos.includes(s.t)) return null;
  const filas = await adopcionesDe(s.cc);
  if (!filas.length || genDe(filas) !== s.g) return null;
  return { ...s, filas };
}

// ── Freno de intentos (tabla accesos_portal; llave = texto) ─────────────────
function ipDe(event) {
  const h = (event && event.headers) || {};
  const ip = h['x-nf-client-connection-ip'] || String(h['x-forwarded-for'] || '').split(',')[0].trim() || 'desconocida';
  return (ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip).slice(0, 64);
}
const huellaIp = (ip) => crypto.createHash('sha256').update('ip|' + ip).digest('hex').slice(0, 16);   // no se guarda la IP tal cual
const llaveIp = (email, ip) => `${email}|${huellaIp(ip)}`;
const llaveDia = (email) => `${email}|dia`;
const leerAcceso = async (k) => (await F.leer(`accesos_portal?email=eq.${F.q(k)}&select=*`))?.[0] || null;

function errorBloqueo(hasta) {
  const min = Math.max(1, Math.ceil((new Date(hasta) - Date.now()) / 60000));
  const e = new Error(`Demasiados intentos. Intenta de nuevo en ${min > 90 ? Math.ceil(min / 60) + ' horas' : min + ' minutos'} o escríbenos por WhatsApp.`);
  e.status = 429; return e;
}
async function revisarBloqueo(email, ip) {
  for (const k of [llaveIp(email, ip), llaveDia(email)]) {
    const a = await leerAcceso(k);
    if (a?.bloqueado_hasta && new Date(a.bloqueado_hasta) > new Date()) throw errorBloqueo(a.bloqueado_hasta);
  }
}
async function anotarFallo(email, ip) {
  const ahora = new Date();
  // Por correo + IP: 5 fallos → 15 min; desde el fallo 10 → 24 h
  const k = llaveIp(email, ip); const a = await leerAcceso(k);
  const fallos = (a?.fallos || 0) + 1;
  const bloquear = fallos % MAX_FALLOS === 0;
  const minutos = fallos >= 2 * MAX_FALLOS ? 24 * 60 : BLOQUEO_MIN;
  await F.upsert('accesos_portal', [{ email: k, fallos, bloqueado_hasta: bloquear ? new Date(Date.now() + minutos * 60000).toISOString() : null, actualizado_en: ahora.toISOString() }]);
  // Tope diario por correo (de cualquier IP): protege contra muchas IP distintas
  const kd = llaveDia(email); const d = await leerAcceso(kd);
  const reinicia = !d?.ventana_inicio || (Date.now() - new Date(d.ventana_inicio)) > 86400000;
  const fd = reinicia ? 1 : (d.fallos || 0) + 1;
  await F.upsert('accesos_portal', [{ email: kd, fallos: fd, ventana_inicio: reinicia ? ahora.toISOString() : d.ventana_inicio,
    bloqueado_hasta: fd >= TOPE_DIA ? new Date(Date.now() + 86400000).toISOString() : null, actualizado_en: ahora.toISOString() }]);
  if (bloquear) {
    const e = new Error(minutos > BLOQUEO_MIN
      ? 'Demasiados intentos fallidos. Desde este dispositivo podrás intentar de nuevo en 24 horas; escríbenos por WhatsApp si necesitas entrar antes.'
      : `Demasiados intentos. Intenta de nuevo en ${BLOQUEO_MIN} minutos o escríbenos por WhatsApp.`);
    e.status = 429; throw e;
  }
  if (fd >= TOPE_DIA) throw errorBloqueo(new Date(Date.now() + 86400000));
}
async function limpiarFallos(email, ip) {
  const k = llaveIp(email, ip);
  if ((await leerAcceso(k))?.fallos) await F.upsert('accesos_portal', [{ email: k, fallos: 0, bloqueado_hasta: null, actualizado_en: new Date().toISOString() }]);
}

// ── Entrar con correo + clave ──────────────────────────────────────────────
// Devuelve { cc, filas, debeCambiar } o lanza un error con .status
async function verificarEntrada(emailIn, claveIn, event) {
  const email = String(emailIn || '').trim().toLowerCase();
  const clave = String(claveIn || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{4,8}$/.test(clave)) {
    const e = new Error('Escribe tu correo y tu clave de 6 números.'); e.status = 400; throw e;
  }
  pimienta();   // sin configuración no se verifica nada
  const ip = ipDe(event);
  await revisarBloqueo(email, ip);
  const candidatos = ((await F.leer(`adoptantes?email=ilike.${F.q(email.replace(/[%_\\]/g, '\\$&'))}&select=*`)) || [])
    .filter((x) => String(x.email || '').trim().toLowerCase() === email);
  const porCc = {};
  candidatos.forEach((x) => { (porCc[String(x.cc)] = porCc[String(x.cc)] || []).push(x); });
  for (const [cc, filas] of Object.entries(porCc)) {
    const hash = filas.map((x) => x.clave_hash).find(Boolean);
    const temp = filas.find((x) => x.clave_temporal_hash && x.clave_temporal_vence && new Date(x.clave_temporal_vence) > new Date());
    // 1) Código temporal del administrador (8 dígitos, 24 h, un solo uso)
    if (temp && clave.length === 8 && await coincide(clave, temp.clave_temporal_hash)) {
      await limpiarFallos(email, ip);
      return { cc, filas: await adopcionesDe(cc), debeCambiar: true, via: 'temporal' };
    }
    // 2) Clave propia de 6 dígitos
    if (hash) {
      if (clave.length === 6 && await coincide(clave, hash)) {
        await limpiarFallos(email, ip);
        return { cc, filas, debeCambiar: false, via: 'clave' };
      }
      continue;
    }
    // 3) Migración: aún sin clave propia → la de antes (últimos 4 de la cédula), una sola vez
    const vieja = filas.map((x) => x.pin).find((p) => /^\d{4}$/.test(String(p || ''))) || String(cc).replace(/\D/g, '').slice(-4);
    if (clave.length === 4 && igual(clave, vieja)) {
      await limpiarFallos(email, ip);
      return { cc, filas, debeCambiar: true, via: 'migracion' };
    }
  }
  await anotarFallo(email, ip);
  const e = new Error('Correo o clave incorrectos.'); e.status = 401; throw e;
}

// ── Guardar la clave nueva (invalida las sesiones anteriores) ──────────────
async function guardarClaveNueva(cc, claveNueva) {
  const motivo = motivoClaveDebil(claveNueva, cc);
  if (motivo) { const e = new Error(motivo); e.status = 400; throw e; }
  const filas = await adopcionesDe(cc);
  const gen = genDe(filas) + 1;
  await F.actualizar(`adoptantes?cc=eq.${F.q(cc)}`, {
    clave_hash: await cifrar(claveNueva), clave_temporal_hash: null, clave_temporal_vence: null,
    pin: null, sesion_gen: gen, clave_cambiada_en: new Date().toISOString(),
  });
  return gen;
}
async function cerrarTodas(cc) {
  const gen = genDe(await adopcionesDe(cc)) + 1;
  await F.actualizar(`adoptantes?cc=eq.${F.q(cc)}`, { sesion_gen: gen });
  return gen;
}
// Administrador: código temporal de 8 dígitos (24 h, un solo uso). Se devuelve UNA vez.
async function crearCodigoTemporal(cc) {
  const codigo = String(crypto.randomInt(10000000, 100000000));
  const gen = genDe(await adopcionesDe(cc)) + 1;
  await F.actualizar(`adoptantes?cc=eq.${F.q(cc)}`, {
    clave_temporal_hash: await cifrar(codigo),
    clave_temporal_vence: new Date(Date.now() + HORAS_TEMPORAL * 3600000).toISOString(),
    sesion_gen: gen,
  });
  return { codigo, vence_horas: HORAS_TEMPORAL };
}

// ── Datos que se muestran parcialmente ocultos en el panel ─────────────────
function ocultarCorreo(e) {
  const s = String(e || ''); const i = s.indexOf('@');
  if (i < 1) return s ? '•••' : '';
  return s.slice(0, Math.min(2, i)) + '•••' + s.slice(i);
}
function ocultarTel(t) {
  const d = String(t || '').replace(/\D/g, '');
  if (d.length < 5) return d ? '•••' : '';
  return d.slice(0, 2) + '•'.repeat(Math.max(3, d.length - 4)) + d.slice(-2);
}

module.exports = {
  COOKIE, ITER, cifrar, coincide, motivoClaveDebil,
  leerSesion, sesionVigente, cookieSesion, cookieBorrar,
  verificarEntrada, guardarClaveNueva, cerrarTodas, crearCodigoTemporal,
  ocultarCorreo, ocultarTel, ipDe, genDe,
};
