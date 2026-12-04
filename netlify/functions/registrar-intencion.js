// netlify/functions/registrar-intencion.js  (v57, v58: pago de cuotas desde el portal, v61: limpieza de texto,
//                                           v63: clave propia y sesión del panel)
//
// Primer paso de TODO pago real (Wompi, Nequi, PSE, PayPal, Efectivo).
// El navegador del adoptante llama aquí ANTES de pagar. Esta función:
//   1. Valida los datos y que el guardián siga libre (evita dobles adopciones).
//   2. Calcula el MONTO en el servidor (desde config_sitio y las cuotas reales);
//      el monto que mande el navegador se ignora.
//   3. Guarda la "intención de pago" en Supabase (tabla intenciones_pago, sin
//      lectura pública).
//   4. Wompi: devuelve la firma de integridad para ESE monto. Cuando Wompi
//      aprueba, wompi-webhook.js registra la adopción completa en el servidor,
//      aunque el adoptante haya cerrado la página.
//   5. Nequi / PSE / PayPal / Efectivo: reserva el guardián y deja al
//      adoptante "Por verificar" hasta que el administrador confirme el dinero.
//
// v61 — LIMPIEZA DE TEXTO: nombre, ciudad, comprobante, etc. los escribe cualquier
// visitante y luego los ve el administrador en su panel. Aquí se eliminan los
// caracteres que sirven para inyectar código (< > " ` \ { } $ ; = | ^ ~) y los de
// control; la comilla simple ' se cambia por ’ (así "D'Angelo" se conserva).
// El panel además escapa todo al mostrarlo (doble protección).
//
// v63 — CLAVE PROPIA Y DATOS:
//   • Una persona nueva elige su clave de 6 dígitos en el formulario; aquí se
//     rechaza si es fácil y se guarda SOLO cifrada (intenciones_pago.clave_hash).
//     Al aprobarse el pago pasa a su adopción. Nunca se guarda legible.
//   • Quien ya es adoptante adopta otro guardián o paga desde su panel: el
//     servidor toma sus datos de la sesión (cookie), no del navegador.
//   • Una cédula que ya tiene adopciones no puede empezar otra sin entrar a su
//     panel (nadie puede colgarse de la cédula de otra persona).
//   • Las cuotas de una adopción existente nunca cambian el correo/teléfono guardado.
//   • Se guarda la fecha de la autorización de datos (Ley 1581).
//
// Variables de entorno (ya existentes): SUPABASE_SERVICE_ROLE_KEY,
// WOMPI_INTEGRITY_SECRET; y PORTAL_PEPPER (v63).

const crypto = require('crypto');
const F = require('../lib/finanzas');
const K = require('../lib/clave-adoptante');

const METODOS = { wom: 'Wompi', neq: 'Nequi', pse: 'PSE / Transferencia', pal: 'PayPal', efe: 'Efectivo' };
const resp = (code, obj) => ({ statusCode: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) });
const txt = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
// v61: texto libre seguro para mostrarse en el panel del administrador
const limpio = (v, max) => String(v == null ? '' : v)
  .normalize('NFC')
  .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
  .replace(/[<>"`\\{}$;=|^~]/g, '')
  .replace(/'/g, '\u2019')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, max);
const telLimpio = (v, max) => String(v == null ? '' : v).replace(/[^\d\s+().-]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const EMAIL_OK = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return resp(405, { error: 'Método no permitido.' });
  let b;
  try { b = JSON.parse(event.body || '{}'); } catch (e) { return resp(400, { error: 'JSON inválido.' }); }

  // ── Validación ──
  const reference = txt(b.reference, 64);
  const metodo = txt(b.metodo, 3);
  let cc = txt(b.cc, 20).replace(/\D/g, '');
  const gid = txt(b.guardian_id, 12).toUpperCase();
  const gnom = limpio(b.guardian_nombre, 60);
  const mes = parseInt(b.mes, 10);
  const comprobante = limpio(b.comprobante, 200);

  if (!/^[A-Za-z0-9_-]{6,64}$/.test(reference)) return resp(400, { error: 'Referencia inválida.' });

  // v58/v60/v63: desde el panel (cookie de sesión) el servidor pone la cédula y los
  // datos de la cuenta; el navegador no los tiene ni los puede cambiar.
  let nom = limpio(b.nom, 120), email = txt(b.email, 160).toLowerCase(), tel = telLimpio(b.tel, 40), ciu = limpio(b.ciu, 120);
  let desdePanel = false;
  if (b.desde_panel || b.portal_email) {
    let s = null;
    try { s = await K.sesionVigente(event, ['full']); } catch (e) { return resp(e.status || 500, { error: e.message }); }
    if (!s) return resp(401, { error: 'Tu sesión del panel venció. Entra de nuevo con tu correo y tu clave.', codigo: 'sesion' });
    const a = s.filas[0];
    cc = String(s.cc); nom = limpio(a.nom, 120) || nom; email = txt(a.email, 160).toLowerCase() || email;
    tel = telLimpio(a.tel, 40) || tel; ciu = limpio(a.ciu, 120) || ciu;
    desdePanel = true;
  }
  if (!METODOS[metodo]) return resp(400, { error: 'Método de pago inválido.' });
  if (!/^\d{6,12}$/.test(cc)) return resp(400, { error: 'La cédula debe tener entre 6 y 12 dígitos.' });
  if (nom.length < 3) return resp(400, { error: 'Escribe tu nombre completo (solo letras, números y signos básicos).' });
  if (email && !EMAIL_OK.test(email)) return resp(400, { error: 'Correo inválido.' });
  if (!/^G-\d{3}$/.test(gid)) return resp(400, { error: 'Guardián inválido.' });

  try {
    const cfg = await F.leerConfig();
    if (!(mes >= 1 && mes <= Math.max(cfg.meses, 24))) return resp(400, { error: 'Cuota inválida.' });

    // Referencia ya usada → no se repite (cada intento de pago tiene la suya)
    if (await F.leerIntencion(reference)) return resp(409, { error: 'Esta referencia de pago ya fue usada. Recarga la página e intenta de nuevo.' });

    // Freno anti-abuso: máximo 3 intentos pendientes por cédula en 24 horas
    const desde = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const recientes = await F.leer(`intenciones_pago?cc=eq.${F.q(cc)}&estado=eq.pendiente&creado_en=gte.${F.q(desde)}&select=reference`);
    if ((recientes || []).length >= 3) return resp(429, { error: 'Ya tienes pagos pendientes de verificación. Escríbenos por WhatsApp para completarlos.' });

    // v60: una adopción = cédula + guardián (una persona puede tener varias)
    const existente = await F.resolverAdopcion(cc, gid);
    const aid = existente?.id || F.idAdopcion(cc, gid);
    const persona = existente || await F.leerAdoptante(cc);
    let claveHash = null; let autoriza = null;
    if (mes === 1) {
      if (!(await F.guardianLibrePara(gid, cc))) return resp(409, { error: 'Este guardián acaba de ser adoptado por otra persona. Por favor elige otro.' });
      // v63: una cédula que ya tiene adopciones solo adopta otro guardián desde su panel
      if (persona && !existente && !desdePanel) {
        return resp(409, { error: 'Esta cédula ya tiene un guardián. Entra a tu panel con tu correo y tu clave y usa "Adoptar otro guardián".', codigo: 'ya_adoptante' });
      }
      // v63: persona nueva → su clave de 6 dígitos (cifrada) y su autorización de datos
      if (!persona) {
        if (b.clave != null && b.clave !== '') {
          const motivo = K.motivoClaveDebil(String(b.clave), cc);
          if (motivo) return resp(400, { error: motivo, codigo: 'clave' });
          if (b.autoriza_datos !== true) return resp(400, { error: 'Para adoptar debes autorizar el tratamiento de tus datos personales (casilla del paso 1).', codigo: 'autoriza' });
          try { claveHash = await K.cifrar(String(b.clave)); } catch (e) { return resp(e.status || 500, { error: e.message }); }
          autoriza = new Date().toISOString();
        }
      }
    } else if (!existente) {
      return resp(404, { error: 'No encontramos tu adopción de ese guardián. Contáctanos por WhatsApp.' });
    }
    // v63: las cuotas de una adopción existente usan los datos guardados (no los del navegador)
    if (existente && !desdePanel) {
      nom = limpio(existente.nom, 120) || nom; email = txt(existente.email, 160).toLowerCase() || email;
      tel = telLimpio(existente.tel, 40) || tel; ciu = limpio(existente.ciu, 120) || ciu;
    }
    const C = F.calculoPara(existente, cfg);

    if (!(mes >= 1 && mes <= C.meses)) return resp(400, { error: 'Cuota inválida.' });
    const monto = Math.round(await F.montoDeCuota(aid, mes, C));
    const intencion = {
      reference, metodo, mes, monto, cc, adopcion_id: aid, nom, email: email || null, tel: tel || null, ciu: ciu || null,
      guardian_id: gid, guardian_nombre: gnom || null, comprobante: comprobante || null,
      estado: 'pendiente', creado_en: new Date().toISOString(),
      ...(claveHash ? { clave_hash: claveHash } : {}), ...(autoriza ? { autoriza_datos_en: autoriza } : {}),
    };
    await F.upsert('intenciones_pago', [intencion], true);

    if (metodo === 'wom') {
      const secret = process.env.WOMPI_INTEGRITY_SECRET;
      if (!secret) return resp(500, { error: 'Configuración de pagos incompleta. Contacta al administrador.' });
      const cents = monto * 100;
      const signature = crypto.createHash('sha256').update(`${reference}${cents}COP${secret}`).digest('hex');
      return resp(200, { ok: true, reference, monto, amount_in_cents: cents, signature });
    }

    // Pago manual: reservar guardián + calendario + adoptante "Por verificar"
    if (mes === 1) await F.reservarGuardian(intencion, { monto_pagado: 0, mes_pagado: null });
    await F.asegurarCalendario(aid, cc, C, null, mes);
    await F.guardarAdoptanteDesdeIntencion(intencion, C, 'verif');
    return resp(200, { ok: true, reference, monto, estado: 'por_verificar' });
  } catch (e) {
    console.error('registrar-intencion:', e);
    return resp(500, { error: 'No pudimos registrar tu pago en este momento. Intenta de nuevo en un minuto.' });
  }
};
