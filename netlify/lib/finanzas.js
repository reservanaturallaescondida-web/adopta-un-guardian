// netlify/lib/finanzas.js  (v57, v58: portal del adoptante, v60: varias adopciones por persona, v62: contrato por correo,
//                            v63: compra del cerdo + tarifa de ceba, liquidación final, clave propia del adoptante)
//
// Lógica compartida del SERVIDOR para adopciones, cuotas y contabilidad.
// La usan tres funciones de Netlify:
//   - netlify/functions/registrar-intencion.js  (público: registra el intento de pago)
//   - netlify/functions/wompi-webhook.js        (Wompi: aprueba el pago real)
//   - netlify/functions/admin-adoptantes.js     (admin: verificar, rechazar, registrar pagos)
//
// Este archivo NO es una función (no está dentro de netlify/functions/), así
// que no tiene URL pública: solo se incluye dentro de las funciones que lo
// requieren. Todas las escrituras usan la Service Role Key (variable de
// entorno de Netlify), nunca la anon key pública del sitio.
//
// Tablas (ver GUIA_SUPABASE_v6_v58.sql y v7_v60.sql): intenciones_pago, cuotas,
// libro_contable, adoptantes, guardianes, config_sitio.
//
// v60 — UNA PERSONA PUEDE ADOPTAR VARIOS GUARDIANES. Cada adopción tiene su
// propio identificador: aid = '<cédula>-<guardián>' (ej. '1012345678-G-004').
//   adoptantes.id = aid (una fila por adopción; la cédula se repite)
//   cuotas.id     = '<aid>-<mes>' y cuotas.adopcion_id = aid
//   libro_contable.adopcion_id / intenciones_pago.adopcion_id = aid

const { armarContrato } = require('./contrato');
const Correo = require('./correo');

const SUPABASE_URL = process.env.SUPABASE_URL_OVERRIDE || 'https://rbryttidysmkkjmmsezj.supabase.co';

// ── Acceso a Supabase (REST) con la Service Role Key ──────────────────────
async function sb(path, opciones = {}) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY no configurado en Netlify.');
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opciones,
    headers: {
      'Content-Type': 'application/json',
      apikey: key,
      Authorization: `Bearer ${key}`,
      ...(opciones.headers || {}),
    },
  });
  if (!resp.ok) {
    const texto = await resp.text().catch(() => '');
    const err = new Error(`Supabase ${opciones.method || 'GET'} ${path.split('?')[0]} → ${resp.status} ${texto.slice(0, 300)}`);
    err.status = resp.status;
    throw err;
  }
  const txt = await resp.text();
  return txt ? JSON.parse(txt) : null;
}
const q = encodeURIComponent;
const leer = (path) => sb(path, { method: 'GET' });
const upsert = (tabla, filas, ignorar = false) => sb(tabla, {
  method: 'POST',
  headers: { Prefer: `resolution=${ignorar ? 'ignore' : 'merge'}-duplicates,return=minimal` },
  body: JSON.stringify(filas),
});
const actualizar = (pathConFiltro, cambios) => sb(pathConFiltro, {
  method: 'PATCH',
  headers: { Prefer: 'return=representation' },
  body: JSON.stringify(cambios),
});
const borrar = (pathConFiltro) => sb(pathConFiltro, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });

// ── Modelo financiero v63 (misma fórmula que calcular() en index.html) ────
// El adoptante COMPRA un lechón y le encarga a la Reserva criarlo. Paga:
//   lechón (a precio de costo) + cuota mensual de cría × meses.
// La cuota cubre: concentrado (según el peso meta y la conversión), sanidad,
// manejo, fondo de reposición y la TARIFA DE CEBA (la parte de la Reserva).
// Al final la canal se pesa en planta: lo que pase del peso acordado se ajusta
// a "valor por kilo" (ver liquidar()). Ya no hay reparto 65/35 de una venta.
// Todos los pesos en KILOS. Las columnas viejas (peso, perd, plb, pct: libras
// y reparto 65/35) quedan en config_sitio solo para las adopciones v1.
const DEF = {
  lechon: 300000, bulto: 110000, admin: 20000, meses: 5,
  peso_kg: 120, peso_ini: 25, conversion: 2.6, sanidad: 40000, fondo: 4000, tarifa_ceba: 171500,
  rend_canal: 78, rend_cortes: 80, precio_cortes: 22470, gastos_entrega: 90000, valor_kg: 10000, comision: 5,
  // modelo v1 (adopciones anteriores a v63)
  peso: 180, perd: 36, plb: 10000, pct: 65,
};
const PUEDEN_SER_CERO = new Set(['fondo', 'comision', 'gastos_entrega', 'sanidad']);
const KG_BULTO = 40;

async function leerConfig() {
  let fila = null;
  try { fila = (await leer('config_sitio?id=eq.1&select=*'))?.[0] || null; } catch (e) { console.warn('config_sitio no disponible, se usan valores por defecto:', e.message); }
  const n = (k) => {
    const v = parseFloat(fila?.[k]);
    return Number.isFinite(v) && (v > 0 || (v === 0 && PUEDEN_SER_CERO.has(k))) ? v : DEF[k];
  };
  const out = {};
  Object.keys(DEF).forEach((k) => { out[k] = n(k); });
  out.meses = Math.max(1, Math.round(out.meses));
  return out;
}

function calcular(c) {
  const meses = c.meses;
  const kgAlimento = Math.max(0, c.peso_kg - c.peso_ini) * c.conversion;
  const bultos = kgAlimento / KG_BULTO;
  const alimento = bultos * c.bulto;
  const costoCria = alimento + c.sanidad + (c.admin + c.fondo) * meses;    // sin el lechón
  const cuotaMes = Math.ceil((costoCria + c.tarifa_ceba) / meses / 100) * 100;
  const primerPago = c.lechon + cuotaMes;
  const totalInv = c.lechon + cuotaMes * meses;                            // total del ciclo
  const canal = c.peso_kg * c.rend_canal / 100;
  const canalAcordado = Math.round(canal);
  const kgCortes = canal * c.rend_cortes / 100;
  const valorCarne = Math.round(kgCortes * c.precio_cortes / 100) * 100;   // valor estimado de tu cerdo
  return {
    modelo: 'v2', meses, primerPago, cuotaMes, totalInv,
    retorno: valorCarne, valorCarne,                                       // "retorno" se conserva por compatibilidad
    ahorro: valorCarne - totalInv - c.gastos_entrega,
    tarifaCeba: cuotaMes * meses - costoCria,                              // lo que de verdad queda a la Reserva
    kgAlimento, bultos, alimento, costoCria, canal, canalAcordado, kgCortes,
    valorKg: c.valor_kg, comision: c.comision, gastosEntrega: c.gastos_entrega, precioCortes: c.precio_cortes,
    fondoCiclo: c.fondo * meses,
  };
}

// Modelo v1 (adopciones hasta v62): pesos en libras y reparto 65/35 de la venta
function calcularV1(c) {
  const primerPago = c.lechon + c.bulto + c.admin;
  const cuotaMes = c.bulto + c.admin;
  const totalInv = primerPago + (c.meses - 1) * cuotaMes;
  const ingreso = (c.peso - c.perd) * c.plb;
  const adoptante = (ingreso - totalInv) * (c.pct / 100);
  return { modelo: 'v1', primerPago, cuotaMes, totalInv, retorno: Math.round(totalInv + adoptante), meses: c.meses, ingreso };
}

// ── v63: liquidación final ────────────────────────────────────────────────
// saldo > 0 → la Reserva le paga al adoptante; saldo < 0 → el adoptante le paga a la Reserva.
const r1 = (x) => Math.round(x * 10) / 10;
const num = (v, max = 1e9) => { const x = Number(v); return Number.isFinite(x) ? Math.max(0, Math.min(max, x)) : 0; };

// Modelo v2 — tarifa de ceba: el guardián es del adoptante; solo se ajustan los kilos de más.
//   adopcion: { canal_acordado, valor_kg, comision }  (lo pactado al adoptar)
//   d: { peso_canal, opcion: 'carne'|'venta', valor_venta, gastos, culpa_reserva, ajuste_en_kilos, precio_cortes }
function liquidarV2(adopcion, d) {
  const acordado = num(adopcion.canal_acordado, 1000);
  const valorKg = num(adopcion.valor_kg, 1e6);
  const comisionPct = num(adopcion.comision, 50);
  const peso = r1(num(d.peso_canal, 1000));
  const dif = r1(peso - acordado);
  let ajuste = 0;
  if (dif > 0) ajuste = Math.round(dif * valorKg);                          // kilos de más: los devuelve el adoptante
  else if (dif < 0 && d.culpa_reserva) ajuste = Math.round(dif * valorKg);  // faltan por descuido de la Reserva: descuento
  const gastos = Math.round(num(d.gastos, 1e8));
  const opcion = d.opcion === 'venta' ? 'venta' : 'carne';
  const precioCortes = num(d.precio_cortes, 1e6) || DEF.precio_cortes;
  const enKilos = !!d.ajuste_en_kilos && ajuste > 0 && opcion === 'carne';
  const kilosAjuste = enKilos ? r1(ajuste / precioCortes) : 0;
  let valorVenta = 0; let comisionValor = 0; let saldo;
  if (opcion === 'venta') {
    valorVenta = Math.round(num(d.valor_venta, 1e9));
    comisionValor = Math.round(valorVenta * comisionPct / 100);
    saldo = valorVenta - gastos - comisionValor - ajuste;
  } else {
    saldo = -(gastos + (enKilos ? 0 : ajuste));
  }
  return {
    modelo: 'v2', opcion, peso_canal: peso, canal_acordado: acordado, dif_kg: dif, valor_kg: valorKg,
    ajuste, ajuste_en_kilos: enKilos, kilos_ajuste: kilosAjuste, culpa_reserva: !!d.culpa_reserva,
    valor_venta: valorVenta, comision_pct: comisionPct, comision_valor: comisionValor, gastos, saldo,
    para_reserva: (ajuste > 0 && !enKilos ? ajuste : (ajuste < 0 ? ajuste : 0)) + comisionValor,
  };
}

// Modelo v1 — contrato anterior a v63: inversión + 65% de la utilidad de la venta.
//   adopcion: { inv }  ·  d: { opcion, valor_venta, gastos, pct }
function liquidarV1(adopcion, d) {
  const inv = Math.round(num(adopcion.inv, 1e9));
  const pct = num(d.pct, 100) || 65;
  const opcion = d.opcion === 'venta' ? 'venta' : 'carne';
  const gastos = Math.round(num(d.gastos, 1e8));
  if (opcion === 'carne') {
    return { modelo: 'v1', opcion, inv, pct, valor_venta: 0, gastos, utilidad: 0, saldo: -gastos, para_reserva: 0, peso_canal: r1(num(d.peso_canal, 1000)) };
  }
  const venta = Math.round(num(d.valor_venta, 1e9));
  const utilidad = venta - gastos - inv;
  const parteAdoptante = Math.round(utilidad * pct / 100);
  return {
    modelo: 'v1', opcion, inv, pct, valor_venta: venta, gastos, utilidad,
    saldo: inv + parteAdoptante, para_reserva: utilidad - parteAdoptante, peso_canal: r1(num(d.peso_canal, 1000)),
  };
}

const modeloDe = (adopcion) => (adopcion && adopcion.modelo === 'v2' ? 'v2' : 'v1');
// Cálculo que corresponde a una adopción: las nuevas (sin fila aún) usan el modelo vigente v2
const calculoPara = (adopcion, cfg) => (!adopcion || modeloDe(adopcion) === 'v2' ? calcular(cfg) : calcularV1(cfg));
function liquidar(adopcion, d) {
  return (d && d.modelo ? d.modelo : modeloDe(adopcion)) === 'v2' ? liquidarV2(adopcion, d) : liquidarV1(adopcion, d);
}

// v62: datos de contacto de la Reserva para el contrato (config_sitio, con valores por defecto)
const CONTACTO_DEF = { titular: 'Octavio Méndez', nit: '830505487', telefono: '+57 312 590 5353', email: 'reservanatural.laescondida@gmail.com' };
async function leerContacto() {
  let fila = null;
  try { fila = (await leer('config_sitio?id=eq.1&select=*'))?.[0] || null; } catch (e) { /* valores por defecto */ }
  const t = (k) => { const v = String(fila?.[k] ?? '').trim(); return v || CONTACTO_DEF[k]; };
  return { titular: t('titular'), nit: t('nit'), telefono: t('telefono'), email: t('email') };
}

const hoyISO = () => new Date().toISOString().slice(0, 10);
const hoyCO = () => new Date().toLocaleDateString('es-CO', { timeZone: 'America/Bogota' });
const idAdopcion = (cc, gid) => `${cc}-${gid}`;
const idCuota = (aid, mes) => `${aid}-${mes}`;
const gidDe = (txt) => (String(txt || '').match(/G-\d{3}/) || [null])[0];

// ── Lecturas ──────────────────────────────────────────────────────────────
const leerIntencion = async (ref) => (await leer(`intenciones_pago?reference=eq.${q(ref)}&select=*`))?.[0] || null;
const leerAdopcion = async (aid) => (await leer(`adoptantes?id=eq.${q(aid)}&select=*`))?.[0] || null;
const leerAdopcionesDe = async (cc) => (await leer(`adoptantes?cc=eq.${q(cc)}&select=*&order=fecha.asc`)) || [];
const leerAdoptante = async (cc) => (await leerAdopcionesDe(cc))[0] || null; // datos personales (cualquier adopción)
// Busca la adopción de esta persona para ese guardián: primero por su id
// estándar y, si el admin cambió el guardián en la planilla, por el texto gdn.
async function resolverAdopcion(cc, gid) {
  const directa = await leerAdopcion(idAdopcion(cc, gid));
  if (directa) return directa;
  return (await leerAdopcionesDe(cc)).find((x) => gidDe(x.gdn) === gid) || null;
}
const leerGuardian = async (id) => (await leer(`guardianes?id=eq.${q(id)}&select=id,estado,cedula`))?.[0] || null;
const leerCuotas = async (aid) => (await leer(`cuotas?adopcion_id=eq.${q(aid)}&select=*&order=mes.asc`)) || [];

// ¿Puede esta cédula adoptar este guardián? (libre, o ya es suyo)
async function guardianLibrePara(gid, cc) {
  const g = await leerGuardian(gid);
  if (!g) return true;
  if (g.estado === 'disponible') return true;
  return !!g.cedula && String(g.cedula) === String(cc);
}

// Monto que corresponde a una cuota: el saldo real si ya existe, si no el estándar
async function montoDeCuota(aid, mes, C) {
  if (aid) {
    const c = (await leer(`cuotas?id=eq.${q(idCuota(aid, mes))}&select=saldo`))?.[0];
    if (c && c.saldo > 0) return c.saldo;
  }
  return mes === 1 ? C.primerPago : C.cuotaMes;
}

// Crea el calendario de N cuotas (sin pagar) si la cédula aún no tiene uno
// mesActual > 1 sin calendario previo = adoptante de antes de v57: las cuotas
// anteriores se marcan pagadas como "histórico" (sin asiento contable nuevo).
async function asegurarCalendario(aid, cc, C, fechaBase, mesActual = 1) {
  const existentes = await leerCuotas(aid);
  if (existentes.length) return existentes;
  const base = new Date(fechaBase || Date.now());
  if (mesActual > 1) base.setDate(base.getDate() - (mesActual - 1) * 30);
  const filas = [];
  for (let m = 1; m <= C.meses; m++) {
    const vence = new Date(base); vence.setDate(vence.getDate() + (m - 1) * 30);
    const monto = m === 1 ? C.primerPago : C.cuotaMes;
    const hist = m < mesActual;
    filas.push({
      id: idCuota(aid, m), adopcion_id: aid, cc, mes: m,
      concepto: C.modelo === 'v2' ? (m === 1 ? 'Lechón + Cuota de cría' : 'Cuota de cría') : (m === 1 ? 'Lechón + Concentrado + Admin' : 'Concentrado + Admin'),
      monto, pagado: hist ? monto : 0, saldo: hist ? 0 : monto, fecha_vence: vence.toISOString().slice(0, 10),
      fecha_pago: null, estado: hist ? 'al-dia' : 'pendiente',
      historial: hist ? [{ tipo: 'historico', nota: 'Pagada antes de v57 (sin detalle en el servidor)' }] : [],
      actualizado_en: new Date().toISOString(),
    });
  }
  await upsert('cuotas', filas, true);
  return leerCuotas(aid);
}

// Aplica un pago a una cuota y lo anota UNA sola vez en el libro contable
// (libroId es la llave: si Wompi reintenta el aviso, no se duplica).
async function aplicarPagoCuota({ aid, cc, mes, monto, metodo, reference, libroId, adoptanteNom, gdn }) {
  const c = (await leer(`cuotas?id=eq.${q(idCuota(aid, mes))}&select=*`))?.[0];
  if (!c) throw new Error(`No existe la cuota ${mes} de la adopción ${aid}.`);
  const yaAnotado = (await leer(`libro_contable?id=eq.${q(libroId)}&select=id`))?.length > 0;
  if (yaAnotado) return c;
  const abono = Math.min(Math.max(0, Math.round(monto)), Math.max(0, c.saldo)) || 0;
  const pagado = c.pagado + abono;
  const saldo = Math.max(0, c.monto - pagado);
  const historial = [...(Array.isArray(c.historial) ? c.historial : []), { fecha: hoyISO(), monto: abono, tipo: saldo <= 0 ? 'pago-completo' : 'pago-parcial', metodo, reference }];
  await upsert('libro_contable', [{
    id: libroId, fecha: hoyISO(), cc, adopcion_id: aid, adoptante: adoptanteNom || null,
    concepto: `Pago Mes ${mes}${saldo > 0 ? ' (parcial)' : ''} — ${gdn || ''}`.trim(),
    ingreso: abono, egreso: 0, tipo: `💳 ${metodo || 'Pago'}`, reference: reference || null,
  }], true);
  const [act] = await actualizar(`cuotas?id=eq.${q(c.id)}`, {
    pagado, saldo, historial, fecha_pago: hoyISO(), estado: saldo <= 0 ? 'al-dia' : 'pendiente',
    metodo: metodo || null, reference: reference || null, actualizado_en: new Date().toISOString(),
  });
  return act || c;
}

// "Mes X/N" = la cuota más alta ya pagada completa
async function resumenProgreso(aid, meses) {
  const cuotas = await leerCuotas(aid);
  const pagadas = cuotas.filter((x) => x.saldo <= 0).map((x) => x.mes);
  const x = pagadas.length ? Math.max(...pagadas) : 1;
  return { mes: `Mes ${x}/${meses}`, completo: pagadas.length >= meses };
}

async function reservarGuardian(i, extra = {}) {
  await upsert('guardianes', [{
    id: i.guardian_id, nombre: i.guardian_nombre || null, estado: 'adoptado',
    nombre_adoptante: i.nom, email_adoptante: i.email || null, telefono: i.tel || null,
    direccion: i.ciu || null, cedula: i.cc, clave: null,   // v63: la clave ya no se deriva de la cédula ni se guarda aquí
    monto_pagado: extra.monto_pagado ?? null, mes_pagado: extra.mes_pagado ?? null,
    tx_id: i.reference, actualizado_en: new Date().toISOString(),
  }]);
}

async function guardarAdoptanteDesdeIntencion(i, C, est) {
  const aid = i.adopcion_id || idAdopcion(i.cc, i.guardian_id);
  const previo = await leerAdopcion(aid);
  const persona = previo || await leerAdoptante(i.cc);   // datos personales si ya adoptó otro guardián
  const prog = await resumenProgreso(aid, C.meses);
  const fila = {
    id: aid,
    cc: i.cc,
    nom: persona?.nom || i.nom,
    // v63: los datos de contacto de una adopción ya existente no los cambia un pago
    email: (previo ? previo.email : null) || persona?.email || i.email || null,
    tel: (previo ? previo.tel : null) || persona?.tel || i.tel || null,
    ciu: (previo ? previo.ciu : null) || persona?.ciu || i.ciu || null,
    gdn: previo?.gdn || `${i.guardian_nombre || ''} ${i.guardian_id}`.trim(),
    inv: previo?.inv ?? C.totalInv,
    ret: previo?.ret ?? C.retorno,
    mes: prog.mes,
    est: est || (prog.completo ? 'compl' : 'ok'),
    fecha: previo?.fecha || hoyCO(),
    tx_id: i.reference,
    actualizado_en: new Date().toISOString(),
  };
  // v63: una adopción NUEVA queda con el modelo vigente (compra + tarifa de ceba) y
  // guarda lo pactado para la liquidación final; las anteriores conservan el suyo.
  if (!previo) {
    Object.assign(fila, {
      modelo: C.modelo || 'v1',
      canal_acordado: C.canalAcordado ?? null, valor_kg: C.valorKg ?? null, comision: C.comision ?? null,
      gastos_entrega: C.gastosEntrega ?? null, valor_estimado: C.valorCarne ?? null,
    });
  }
  // v63: clave propia (ya cifrada en registrar-intencion). Solo se pone si esta
  // persona aún no tiene una: nadie puede cambiarle la clave a otro adoptando con su cédula.
  const tieneClave = !!(persona?.clave_hash);
  if (!tieneClave && i.clave_hash) {
    await actualizar(`adoptantes?cc=eq.${q(i.cc)}`, { clave_hash: i.clave_hash, pin: null }).catch(() => {});
    fila.clave_hash = i.clave_hash; fila.pin = null;
  } else if (tieneClave) {
    fila.clave_hash = persona.clave_hash; fila.pin = null;
  }
  if (i.autoriza_datos_en && !persona?.autoriza_datos_en) fila.autoriza_datos_en = i.autoriza_datos_en;
  if (persona?.sesion_gen != null) fila.sesion_gen = persona.sesion_gen;
  await upsert('adoptantes', [fila]);
  return fila;
}

// Reclama una intención de forma atómica (evita procesarla dos veces si
// llegan dos avisos de Wompi al mismo tiempo).
async function reclamar(ref, desde, hacia) {
  const filas = await actualizar(`intenciones_pago?reference=eq.${q(ref)}&estado=eq.${q(desde)}`, { estado: hacia, procesado_en: new Date().toISOString() });
  return Array.isArray(filas) && filas.length > 0 ? filas[0] : null;
}

// ── Aprobar un pago (Wompi APPROVED, o verificación manual del admin) ─────
async function aprobarIntencion(ref, { metodoLabel, via } = {}) {
  const i = await reclamar(ref, 'pendiente', 'procesando');
  if (!i) return { ok: false, motivo: 'ya_procesada_o_inexistente' };
  try {
    const aid = i.adopcion_id || idAdopcion(i.cc, i.guardian_id);
    const C = calculoPara(await leerAdopcion(aid), await leerConfig());
    let conflicto = false;
    if (i.mes === 1) {
      conflicto = !(await guardianLibrePara(i.guardian_id, i.cc));
      if (!conflicto) await reservarGuardian(i, { monto_pagado: i.monto, mes_pagado: 1 });
    }
    await asegurarCalendario(aid, i.cc, C, null, i.mes);
    await aplicarPagoCuota({
      aid, cc: i.cc, mes: i.mes, monto: i.monto, metodo: metodoLabel || i.metodo, reference: i.reference,
      libroId: `${via === 'admin' ? 'V' : 'W'}-${i.reference}`, adoptanteNom: i.nom,
      gdn: `${i.guardian_nombre || ''} ${i.guardian_id}`.trim(),
    });
    await guardarAdoptanteDesdeIntencion(i, C, conflicto ? 'alerta' : undefined);
    await actualizar(`intenciones_pago?reference=eq.${q(ref)}`, { estado: conflicto ? 'aprobado_conflicto' : 'aprobado', procesado_en: new Date().toISOString() });
    // v62: con la cuota 1 confirmada, el contrato sale al correo registrado.
    // Un fallo del correo NUNCA deshace el pago: queda anotado para reenviarlo.
    let contrato = null;
    if (i.mes === 1 && !conflicto) contrato = await enviarContrato(aid, { referencia: i.reference });
    return { ok: true, conflicto, contrato };
  } catch (e) {
    // Devolver a pendiente para poder reintentar (Wompi reintenta el aviso)
    await actualizar(`intenciones_pago?reference=eq.${q(ref)}`, { estado: 'pendiente' }).catch(() => {});
    throw e;
  }
}

// ── Rechazar (Wompi DECLINED/ERROR/VOIDED, o "No llegó" del admin) ────────
async function rechazarIntencion(ref) {
  const i = await reclamar(ref, 'pendiente', 'rechazado');
  if (!i) return { ok: false, motivo: 'ya_procesada_o_inexistente' };
  if (i.metodo !== 'wom') {
    const aid = i.adopcion_id || idAdopcion(i.cc, i.guardian_id);
    if (i.mes === 1) {
      // La reserva manual se deshace: guardián libre y ESA adopción sin pagos fuera
      // (las demás adopciones de la misma persona no se tocan)
      const cuotas = await leerCuotas(aid);
      const tienePagos = cuotas.some((c) => c.pagado > 0);
      await borrar(`guardianes?id=eq.${q(i.guardian_id)}&cedula=eq.${q(i.cc)}`);
      if (!tienePagos) {
        await borrar(`cuotas?adopcion_id=eq.${q(aid)}`);
        await borrar(`adoptantes?id=eq.${q(aid)}`);
      }
    } else {
      await actualizar(`adoptantes?id=eq.${q(aid)}`, { est: 'pend' });
    }
  }
  return { ok: true, intencion: i };
}

// ── v62: contrato de adopción ─────────────────────────────────────────────
// Arma el contrato de UNA adopción con sus datos reales (para el portal o el correo)
async function contratoDe(aid, extra = {}) {
  const adopcion = await leerAdopcion(aid);
  if (!adopcion) return null;
  const cfg = await leerConfig(); const C = modeloDe(adopcion) === 'v2' ? calcular(cfg) : calcularV1(cfg);
  const [cuotas, contacto, intencion] = await Promise.all([
    leerCuotas(aid), leerContacto(),
    leer(`intenciones_pago?adopcion_id=eq.${q(aid)}&mes=eq.1&estado=in.(aprobado,aprobado_conflicto)&select=reference,procesado_en&order=procesado_en.asc&limit=1`).then((r) => r?.[0]).catch(() => null),
  ]);
  const referencia = extra.referencia || intencion?.reference || adopcion.tx_id || null;
  const fechaAceptacion = String(intencion?.procesado_en || cuotas.find((c) => c.mes === 1)?.fecha_pago || adopcion.fecha || '').slice(0, 10) || null;
  const doc = armarContrato({ adopcion, cuotas, cfg, C, contacto, referencia, fechaAceptacion: /^\d{4}-\d{2}-\d{2}$/.test(fechaAceptacion || '') ? fechaAceptacion : null });
  return { ...doc, adopcion, contacto };
}

// Envía el contrato al correo registrado. Nunca lanza: devuelve { ok, error? }
// y deja la constancia en adoptantes.contrato_enviado_en / contrato_error.
async function enviarContrato(aid, extra = {}) {
  try {
    const c = await contratoDe(aid, extra);
    if (!c) return { ok: false, error: 'Adopción no encontrada.' };
    const email = String(c.adopcion.email || '').trim();
    let r;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) r = { ok: false, error: 'El adoptante no tiene un correo válido.' };
    else r = await Correo.enviarPlantilla(process.env.EMAILJS_TEMPLATE_CONTRATO, {
      to_email: email, to_name: c.adopcion.nom || '', asunto: c.asunto, contrato_html: c.html,
      reserva_email: c.contacto.email, guardian: c.adopcion.gdn || '', contrato_numero: c.adopcion.id,
    });
    const marca = r.ok
      ? { contrato_enviado_en: new Date().toISOString(), contrato_version: c.version, contrato_error: null }
      : { contrato_error: String(r.error || 'Error desconocido').slice(0, 300) };
    await actualizar(`adoptantes?id=eq.${q(aid)}`, marca).catch((e) => console.warn('No se pudo anotar el envío del contrato (¿corrió el SQL v62?):', e.message));
    if (!r.ok) console.warn('Contrato no enviado', aid, r.error);
    return r;
  } catch (e) {
    console.error('enviarContrato:', e);
    return { ok: false, error: String(e.message || e) };
  }
}

// v63: el acceso del adoptante (clave propia de 6 dígitos) vive en netlify/lib/clave-adoptante.js

module.exports = {
  sb, leer, upsert, actualizar, borrar, q,
  leerConfig, calcular, calcularV1, liquidar, liquidarV1, liquidarV2, modeloDe, calculoPara, DEF, hoyISO, hoyCO, idCuota, idAdopcion, gidDe,
  leerIntencion, leerAdoptante, leerAdopcion, leerAdopcionesDe, resolverAdopcion, leerCuotas, guardianLibrePara, montoDeCuota,
  asegurarCalendario, aplicarPagoCuota, resumenProgreso, reservarGuardian,
  guardarAdoptanteDesdeIntencion, aprobarIntencion, rechazarIntencion,
  leerContacto, contratoDe, enviarContrato,
};
