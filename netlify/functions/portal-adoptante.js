// netlify/functions/portal-adoptante.js  (v58, v60: varias adopciones, v62: contrato, v63: clave propia + sesión)
//
// Panel del adoptante desde CUALQUIER dispositivo. Devuelve SOLO los datos de
// esa persona: sus adopciones, calendario de cuotas, pagos por verificar, copia
// del contrato (cédula oculta) y la liquidación final cuando exista.
//
// v63 — acceso:
//   accion 'entrar'        { email, clave, recordar }  → cookie de sesión (HttpOnly)
//                           Si aún no tiene clave propia (o entró con un código
//                           temporal), responde { debe_cambiar:true } con una
//                           sesión limitada que SOLO sirve para crear la clave.
//   accion 'datos'         (con la cookie)               → sus datos
//   accion 'crear_clave'   { clave_nueva, clave_actual? } → guarda la clave nueva
//   accion 'salir'                                       → borra la cookie de este dispositivo
//   accion 'salir_todos'                                 → invalida todas sus sesiones
// Compatibilidad: una página vieja que manda { email, pin } se trata como 'entrar'.
//
// Variables de entorno: SUPABASE_SERVICE_ROLE_KEY y PORTAL_PEPPER (nueva en v63).

const F = require('../lib/finanzas');
const K = require('../lib/clave-adoptante');

const resp = (code, obj, cookie) => ({
  statusCode: code,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) },
  body: JSON.stringify(obj),
});

// Defensa contra peticiones enviadas desde otra página (CSRF)
function origenValido(event) {
  const h = (event && event.headers) || {};
  const o = h.origin || h.Origin;
  if (!o) return true;
  try {
    const host = h['x-forwarded-host'] || h.host || h.Host;
    return !!host && new URL(o).host === String(host).split(',')[0].trim();
  } catch (e) { return false; }
}

async function datosDe(cc) {
  const lista = await F.leerAdopcionesDe(cc);
  const [pendientes, liquidaciones] = await Promise.all([
    F.leer(`intenciones_pago?cc=eq.${F.q(cc)}&estado=eq.pendiente&metodo=neq.wom&select=mes,metodo,creado_en,guardian_id,adopcion_id`),
    F.leer(`liquidaciones?cc=eq.${F.q(cc)}&select=*`).catch(() => []),
  ]);
  const adopciones = await Promise.all(lista.map(async (x) => {
    const aid = x.id || F.idAdopcion(cc, F.gidDe(x.gdn));
    const gid = F.gidDe(x.gdn);
    const cuotas = await F.leerCuotas(aid);
    let contrato_html = null;
    try {
      const c = await F.contratoDe(aid);
      if (c) contrato_html = c.html.split(String(cc)).join('••••' + cc.slice(-4));
    } catch (e) { console.warn('portal: contrato no disponible', e.message); }
    const liq = (liquidaciones || []).find((l) => l.adopcion_id === aid) || null;
    return {
      contrato_html,
      adopcion: {
        nom: x.nom, email: K.ocultarCorreo(x.email), tel: K.ocultarTel(x.tel), ciu: x.ciu, gdn: x.gdn, gid,
        inv: x.inv, ret: x.ret, mes: x.mes, est: x.est, fecha: x.fecha, tx_id: x.tx_id,
        cc_mask: cc ? '••••' + cc.slice(-4) : '',
        modelo: F.modeloDe(x), canal_acordado: x.canal_acordado ?? null, valor_kg: x.valor_kg ?? null,
        valor_estimado: x.valor_estimado ?? (F.modeloDe(x) === 'v2' ? x.ret : null),
      },
      cuotas: (cuotas || []).map((c) => ({
        mes: c.mes, concepto: c.concepto, monto: c.monto, pagado: c.pagado, saldo: c.saldo,
        fecha_vence: c.fecha_vence, fecha_pago: c.fecha_pago, estado: c.estado, reference: c.reference,
      })),
      por_verificar: (pendientes || []).filter((p) => (p.adopcion_id || F.idAdopcion(cc, p.guardian_id)) === aid)
        .map((p) => ({ mes: p.mes, metodo: p.metodo, creado_en: p.creado_en })),
      liquidacion: liq && {
        fecha: liq.fecha, modelo: liq.modelo, opcion: liq.opcion, peso_canal: liq.peso_canal, canal_acordado: liq.canal_acordado,
        dif_kg: liq.dif_kg, valor_kg: liq.valor_kg, ajuste: liq.ajuste, ajuste_en_kilos: liq.ajuste_en_kilos,
        kilos_ajuste: liq.kilos_ajuste, valor_venta: liq.valor_venta, comision_valor: liq.comision_valor,
        gastos: liq.gastos, saldo: liq.saldo, inv: liq.inv, pct: liq.pct, utilidad: liq.utilidad, notas: liq.notas,
      },
    };
  }));
  const primera = adopciones[0] || { adopcion: {}, cuotas: [], por_verificar: [] };
  return {
    ok: true,
    adoptante: primera.adopcion,          // compatibilidad con v58/v59
    cuotas: primera.cuotas,
    por_verificar: primera.por_verificar,
    adopciones,
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return resp(405, { error: 'Método no permitido.' });
  if (!origenValido(event)) return resp(403, { error: 'Origen no permitido.' });
  let b;
  try { b = JSON.parse(event.body || '{}'); } catch (e) { return resp(400, { error: 'JSON inválido.' }); }
  const accion = b.accion || (b.email ? 'entrar' : 'datos');

  try {
    if (accion === 'entrar') {
      const r = await K.verificarEntrada(b.email, b.clave ?? b.pin, event);
      const gen = K.genDe(r.filas);
      if (r.debeCambiar) {
        return resp(200, { ok: true, debe_cambiar: true, nombre: String(r.filas[0]?.nom || '').split(' ')[0], via: r.via },
          K.cookieSesion({ cc: r.cc, gen, tipo: 'cambio', recordar: !!b.recordar }));
      }
      return resp(200, await datosDe(r.cc), K.cookieSesion({ cc: r.cc, gen, tipo: 'full', recordar: !!b.recordar }));
    }

    if (accion === 'crear_clave') {
      const s = await K.sesionVigente(event, ['cambio', 'full']);
      if (!s) return resp(401, { error: 'Tu sesión venció. Entra de nuevo.', codigo: 'sesion' }, K.cookieBorrar());
      // Con una sesión normal (cambio voluntario) se pide también la clave actual
      if (s.t === 'full') {
        const hash = s.filas.map((x) => x.clave_hash).find(Boolean);
        if (!hash || !(await K.coincide(String(b.clave_actual || ''), hash))) return resp(401, { error: 'Tu clave actual no es correcta.' });
      }
      const gen = await K.guardarClaveNueva(s.cc, String(b.clave_nueva || ''));
      return resp(200, await datosDe(s.cc), K.cookieSesion({ cc: s.cc, gen, tipo: 'full', recordar: !!s.r }));
    }

    if (accion === 'salir') return resp(200, { ok: true }, K.cookieBorrar());

    if (accion === 'salir_todos') {
      const s = await K.sesionVigente(event, ['full']);
      if (s) await K.cerrarTodas(s.cc);
      return resp(200, { ok: true }, K.cookieBorrar());
    }

    if (accion === 'datos') {
      const s = await K.sesionVigente(event, ['full']);
      if (!s) return resp(401, { error: 'Entra con tu correo y tu clave.', codigo: 'sesion' }, K.cookieBorrar());
      return resp(200, await datosDe(s.cc));
    }

    return resp(400, { error: 'Acción desconocida.' });
  } catch (e) {
    if (e.status && e.status < 600) return resp(e.status, { error: e.message });
    console.error('portal-adoptante:', e);
    return resp(500, { error: 'No pudimos cargar tu panel en este momento. Intenta de nuevo en un minuto.' });
  }
};

module.exports.datosDe = datosDe;
