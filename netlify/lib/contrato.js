// netlify/lib/contrato.js  (v62, v63: contrato v2 — compra del cerdo + tarifa de ceba)
//
// Texto ÚNICO del contrato de adopción, armado en el SERVIDOR con los datos
// reales de la adopción (cédula, guardián, calendario de cuotas, montos de
// config_sitio). Lo usan:
//   - finanzas.enviarContrato()          → correo al adoptante al confirmarse la cuota 1
//   - netlify/functions/admin-adoptantes → "📧 Enviar contrato" (reenvío)
//   - netlify/functions/portal-adoptante → "📄 Mi contrato" en el panel del adoptante
//
// Si cambia una cláusula, cambie CONTRATO_VERSION y el documento
// "Contrato de Adopción — Adopta un Guardián" en el proyecto de Claude.

const CONTRATO_VERSION_V1 = 'v1 · noviembre de 2026';
const CONTRATO_VERSION = 'v2 · diciembre de 2026';
// v63: cada adopción recibe el texto de SU modelo: las anteriores a v63 (modelo v1,
// reparto 65/35) siguen viendo el contrato que aceptaron; las nuevas, el v2.

const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const pesos = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-CO');
const fechaLarga = (iso) => {
  if (!iso) return '—';
  const d = /^\d{4}-\d{2}-\d{2}/.test(String(iso)) ? new Date(String(iso).slice(0, 10) + 'T12:00:00Z') : null;
  if (!d || isNaN(d)) return String(iso);
  return d.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
};

// datos = { adopcion, cuotas, cfg, C, contacto, referencia, fechaAceptacion }
//   adopcion: fila de `adoptantes`; cuotas: filas de `cuotas`; cfg: leerConfig(); C: calcular(cfg)
//   contacto: { titular, nit, telefono, email }
function armarContratoV1(datos) {
  const a = datos.adopcion || {};
  const C = datos.C;
  const cfg = datos.cfg || {};
  const k = datos.contacto || {};
  const gdn = String(a.gdn || '').trim() || 'por asignar';
  const numero = a.id || '—';
  const fecha = datos.fechaAceptacion || new Date().toISOString().slice(0, 10);
  const ingreso = (cfg.peso - cfg.perd) * cfg.plb;
  const cuotas = (datos.cuotas || []).slice().sort((x, y) => x.mes - y.mes);
  const filasCuotas = (cuotas.length ? cuotas : Array.from({ length: C.meses }, (_, i) => ({
    mes: i + 1, monto: i === 0 ? C.primerPago : C.cuotaMes, fecha_vence: null, saldo: null,
  }))).map((c) => `
      <tr>
        <td style="padding:5px 8px;border-bottom:1px solid #e3ece6;">Cuota ${c.mes}${c.mes === 1 ? ' (lechón + concentrado + administración)' : ' (concentrado + administración)'}</td>
        <td style="padding:5px 8px;border-bottom:1px solid #e3ece6;text-align:right;">${esc(pesos(c.monto))}</td>
        <td style="padding:5px 8px;border-bottom:1px solid #e3ece6;">${esc(fechaLarga(c.fecha_vence))}</td>
        <td style="padding:5px 8px;border-bottom:1px solid #e3ece6;">${c.saldo == null ? '—' : (c.saldo <= 0 ? 'Pagada' : 'Pendiente')}</td>
      </tr>`).join('');

  const p = (t) => `<p style="margin:0 0 10px;">${t}</p>`;
  const h = (n, t) => `<h3 style="font-size:15px;color:#1a6a3f;margin:20px 0 6px;">${n}. ${t}</h3>`;

  const html = `
<div style="font-family:Georgia,'Times New Roman',serif;color:#1d2b22;font-size:14px;line-height:1.55;max-width:680px;margin:0 auto;">
  <div style="border-bottom:3px solid #2d6a4f;padding-bottom:10px;margin-bottom:16px;">
    <div style="font-size:12px;color:#5a7a66;letter-spacing:.05em;text-transform:uppercase;">Reserva Natural La Escondida · Pacho, Cundinamarca</div>
    <h2 style="margin:6px 0 4px;font-size:20px;color:#1a3a2a;">Contrato de Adopción de Guardián Agroecológico</h2>
    <div style="font-size:12px;color:#5a7a66;">Programa “Adopta un Guardián, Alimenta un Bosque” · Contrato N.º ${esc(numero)} · Versión ${esc(CONTRATO_VERSION_V1)}</div>
  </div>

  ${p(`<strong>LA RESERVA:</strong> Reserva Natural La Escondida, vereda El Pensil, Pacho (Cundinamarca), representada por ${esc(k.titular || '—')}, identificación ${esc(k.nit || '—')}. Contacto: ${esc(k.email || '—')} · WhatsApp ${esc(k.telefono || '—')}.`)}
  ${p(`<strong>EL ADOPTANTE:</strong> ${esc(a.nom || '—')}, cédula de ciudadanía N.º ${esc(a.cc || '—')}, correo ${esc(a.email || '—')}, teléfono ${esc(a.tel || '—')}, ${esc(a.ciu || '')}.`)}
  ${p(`Las partes celebran el presente contrato, que se rige por las siguientes cláusulas:`)}

  ${h(1, 'Objeto')}
  ${p(`EL ADOPTANTE financia la cría del cerdo identificado como <strong>${esc(gdn)}</strong> (“el guardián”), que LA RESERVA cría en su finca bajo un sistema agroecológico durante un ciclo de ${esc(C.meses)} meses. Al final del ciclo EL ADOPTANTE recibe su retorno según la opción de retiro que elija (cláusula 5). Cada adopción incluye la siembra de tres (3) árboles nativos en la Reserva.`)}

  ${h(2, 'Valor y calendario de pagos')}
  ${p(`El valor total de la adopción es de <strong>${esc(pesos(C.totalInv))}</strong>, pagadero así: un primer pago de ${esc(pesos(C.primerPago))} y ${esc(C.meses - 1)} cuotas mensuales de ${esc(pesos(C.cuotaMes))}, según este calendario:`)}
  <table style="border-collapse:collapse;width:100%;font-size:13px;margin:4px 0 12px;">
    <tr style="background:#eef6f0;"><th style="text-align:left;padding:5px 8px;">Concepto</th><th style="text-align:right;padding:5px 8px;">Valor</th><th style="text-align:left;padding:5px 8px;">Vence</th><th style="text-align:left;padding:5px 8px;">Estado</th></tr>
    ${filasCuotas}
  </table>

  ${h(3, 'Forma de pago y verificación')}
  ${p(`Los pagos se hacen por Wompi (tarjeta), Nequi, PSE o transferencia, PayPal o en efectivo en la Reserva. El valor de cada cuota lo calcula el sistema de LA RESERVA según este contrato. Los pagos por Wompi se confirman automáticamente; los demás quedan “por verificar” hasta que LA RESERVA confirme la recepción del dinero. Solo los pagos confirmados se tienen como abonados. Cada pago tiene una referencia que EL ADOPTANTE puede consultar en su panel.`)}

  ${h(4, 'Retorno estimado y liquidación')}
  ${p(`Con los parámetros vigentes a la fecha de este contrato, el ingreso bruto estimado por la venta del guardián es de ${esc(pesos(ingreso))}. EL ADOPTANTE recibe el valor de su inversión más el ${esc(cfg.pct)}% de la utilidad (ingreso menos inversión), para un <strong>retorno total estimado de ${esc(pesos(C.retorno))}</strong>. El retorno final se calcula con el peso y el precio reales al momento de la venta, y LA RESERVA lo liquida por escrito, con la factura de venta como soporte.`)}

  ${h(5, 'Opciones de retiro al final del ciclo')}
  ${p(`EL ADOPTANTE elige una de estas opciones antes del mes ${esc(C.meses)} y puede cambiarla hasta quince (15) días antes del sacrificio, avisando por WhatsApp o correo:`)}
  <ol style="margin:0 0 10px 18px;padding:0;">
    <li style="margin-bottom:4px;"><strong>Carne (canal completa o por presas):</strong> recibe la carne, sin retorno en dinero ni costo de comercialización. El envío se coordina con LA RESERVA y corre por cuenta de EL ADOPTANTE.</li>
    <li style="margin-bottom:4px;"><strong>Venta en finca:</strong> LA RESERVA vende el guardián; costo de comercialización del 15% sobre el ingreso bruto; retorno en dinero.</li>
    <li><strong>Venta a compradores de la Reserva:</strong> LA RESERVA lo vende a su red de compradores; costo del 10% sobre el ingreso bruto; retorno en dinero.</li>
  </ol>
  ${p(`LA RESERVA ejecuta la opción elegida, y transfiere el dinero cuando aplique, en un máximo de quince (15) días hábiles después del sacrificio o la venta.`)}

  ${h(6, 'Obligaciones de LA RESERVA')}
  ${p(`Cuidar y alimentar al guardián con buenas prácticas de bienestar animal; enviar reportes con fotos cada quince (15) días; sembrar los tres árboles nativos; entregar el certificado digital de adopción; mantener el panel en línea con el estado de pagos; liquidar con soporte y ejecutar la opción de retiro en el plazo pactado.`)}

  ${h(7, 'Obligaciones de EL ADOPTANTE')}
  ${p(`Pagar las cuotas en las fechas pactadas; dar datos verdaderos y mantenerlos actualizados; elegir su opción de retiro antes del mes ${esc(C.meses)}; y no compartir su clave de acceso al panel.`)}

  ${h(8, 'Varias adopciones')}
  ${p(`Si EL ADOPTANTE adopta más de un guardián, cada adopción es un contrato independiente, con su propio número, calendario de pagos y liquidación.`)}

  ${h(9, 'Datos personales')}
  ${p(`LA RESERVA trata los datos de EL ADOPTANTE conforme a la Ley 1581 de 2012 y sus normas reglamentarias, solo para gestionar la adopción, los pagos, las comunicaciones y sus obligaciones legales y contables. EL ADOPTANTE puede conocer, actualizar, rectificar y pedir la supresión de sus datos, o revocar su autorización, escribiendo a ${esc(k.email || 'la Reserva')}.`)}

  ${h(10, 'Comunicaciones')}
  ${p(`Las comunicaciones entre las partes se hacen al correo y al WhatsApp registrados. EL ADOPTANTE debe informar cualquier cambio de esos datos.`)}

  ${h(11, 'Ley aplicable y solución de conflictos')}
  ${p(`Este contrato se rige por la ley colombiana. Las diferencias se intentarán resolver primero por arreglo directo y, si no hay acuerdo, por conciliación, antes de acudir a la jurisdicción ordinaria.`)}

  ${h(12, 'Aceptación electrónica')}
  ${p(`EL ADOPTANTE aceptó este contrato por medios electrónicos al registrar su adopción en el sitio de LA RESERVA y realizar el primer pago${datos.referencia ? ` (referencia ${esc(datos.referencia)})` : ''}, confirmado el ${esc(fechaLarga(fecha))}, conforme a la Ley 527 de 1999. Este correo es constancia de esa aceptación; EL ADOPTANTE puede consultar una copia en su panel en cualquier momento.`)}

  <div style="margin-top:22px;padding-top:10px;border-top:1px solid #cfe0d5;font-size:12px;color:#5a7a66;">
    Reserva Natural La Escondida · ${esc(k.email || '')} · WhatsApp ${esc(k.telefono || '')} · https://adopta-un-guardian.netlify.app
  </div>
</div>`;

  return {
    version: CONTRATO_VERSION_V1,
    asunto: `Tu contrato de adopción — ${gdn} · Reserva Natural La Escondida`,
    html,
  };
}


// ── v63: contrato v2 ──────────────────────────────────────────────────────
// datos.C = calcular(cfg) del modelo v2; lo pactado en la adopción (canal_acordado,
// valor_kg, comision, gastos_entrega, valor_estimado) manda sobre la configuración de hoy.
function armarContratoV2(datos) {
  const a = datos.adopcion || {};
  const C = datos.C;
  const cfg = datos.cfg || {};
  const k = datos.contacto || {};
  const gdn = String(a.gdn || '').trim() || 'por asignar';
  const numero = a.id || '—';
  const fecha = datos.fechaAceptacion || new Date().toISOString().slice(0, 10);
  const kg = (n, d = 0) => (Math.round(Number(n || 0) * 10 ** d) / 10 ** d).toLocaleString('es-CO');
  const canalAcordado = a.canal_acordado ?? C.canalAcordado;
  const valorKg = a.valor_kg ?? C.valorKg;
  const comision = a.comision ?? C.comision;
  const gastos = a.gastos_entrega ?? C.gastosEntrega;
  const valorEstimado = a.valor_estimado ?? C.valorCarne;
  const cuotas = (datos.cuotas || []).slice().sort((x, y) => x.mes - y.mes);
  const cuotaCria = cuotas.find((c) => c.mes === 2)?.monto ?? C.cuotaMes;
  const primerPago = cuotas.find((c) => c.mes === 1)?.monto ?? C.primerPago;
  const total = cuotas.length ? cuotas.reduce((t, c) => t + (Number(c.monto) || 0), 0) : C.totalInv;
  const filasCuotas = (cuotas.length ? cuotas : Array.from({ length: C.meses }, (_, i) => ({
    mes: i + 1, monto: i === 0 ? C.primerPago : C.cuotaMes, fecha_vence: null, saldo: null,
  }))).map((c) => `
      <tr>
        <td style="padding:5px 8px;border-bottom:1px solid #e3ece6;">Cuota ${c.mes}${c.mes === 1 ? ' (lechón + cuota de cría)' : ' (cuota de cría)'}</td>
        <td style="padding:5px 8px;border-bottom:1px solid #e3ece6;text-align:right;">${esc(pesos(c.monto))}</td>
        <td style="padding:5px 8px;border-bottom:1px solid #e3ece6;">${esc(fechaLarga(c.fecha_vence))}</td>
        <td style="padding:5px 8px;border-bottom:1px solid #e3ece6;">${c.saldo == null ? '—' : (c.saldo <= 0 ? 'Pagada' : 'Pendiente')}</td>
      </tr>`).join('');
  const p = (t) => `<p style="margin:0 0 10px;">${t}</p>`;
  const h = (n, t) => `<h3 style="font-size:15px;color:#1a6a3f;margin:20px 0 6px;">${n}. ${t}</h3>`;
  const li = (t) => `<li style="margin-bottom:4px;">${t}</li>`;

  const html = `
<div style="font-family:Georgia,'Times New Roman',serif;color:#1d2b22;font-size:14px;line-height:1.55;max-width:680px;margin:0 auto;">
  <div style="border-bottom:3px solid #2d6a4f;padding-bottom:10px;margin-bottom:16px;">
    <div style="font-size:12px;color:#5a7a66;letter-spacing:.05em;text-transform:uppercase;">Reserva Natural La Escondida · Pacho, Cundinamarca</div>
    <h2 style="margin:6px 0 4px;font-size:20px;color:#1a3a2a;">Contrato de Adopción de Guardián Agroecológico</h2>
    <div style="font-size:12px;color:#5a7a66;">Programa “Adopta un Guardián, Alimenta un Bosque” · Contrato N.º ${esc(numero)} · Versión ${esc(CONTRATO_VERSION)}</div>
  </div>

  ${p(`<strong>LA RESERVA:</strong> Reserva Natural La Escondida, vereda El Pensil, Pacho (Cundinamarca), representada por ${esc(k.titular || '—')}, identificación ${esc(k.nit || '—')}. Contacto: ${esc(k.email || '—')} · WhatsApp ${esc(k.telefono || '—')}.`)}
  ${p(`<strong>EL ADOPTANTE:</strong> ${esc(a.nom || '—')}, cédula de ciudadanía N.º ${esc(a.cc || '—')}, correo ${esc(a.email || '—')}, teléfono ${esc(a.tel || '—')}, ${esc(a.ciu || '')}.`)}
  ${p(`Las partes celebran el presente contrato, que se rige por las siguientes cláusulas:`)}

  ${h(1, 'Objeto')}
  ${p(`EL ADOPTANTE compra el lechón identificado como <strong>${esc(gdn)}</strong> (“el guardián”) y le encarga a LA RESERVA criarlo en su finca, bajo un sistema agroecológico, durante un ciclo de ${esc(C.meses)} meses. <strong>El guardián es de EL ADOPTANTE desde su primer pago</strong>; LA RESERVA lo cuida hasta la entrega final (cláusula 5). Cada adopción incluye la siembra de tres (3) árboles nativos en la Reserva.`)}

  ${h(2, 'Valor y calendario de pagos')}
  ${p(`EL ADOPTANTE paga el lechón a precio de costo y una <strong>cuota mensual de cría</strong> de ${esc(pesos(cuotaCria))}, que cubre el concentrado, la sanidad, el manejo, el fondo de reposición (cláusula 13) y la tarifa de ceba de LA RESERVA (cláusula 5). El primer pago es de ${esc(pesos(primerPago))} (lechón + primera cuota) y el <strong>total del ciclo es de ${esc(pesos(total))}</strong>, según este calendario:`)}
  <table style="border-collapse:collapse;width:100%;font-size:13px;margin:4px 0 12px;">
    <tr style="background:#eef6f0;"><th style="text-align:left;padding:5px 8px;">Concepto</th><th style="text-align:right;padding:5px 8px;">Valor</th><th style="text-align:left;padding:5px 8px;">Vence</th><th style="text-align:left;padding:5px 8px;">Estado</th></tr>
    ${filasCuotas}
  </table>
  ${p(`Los valores de este contrato quedan fijos durante todo el ciclo, aunque cambien los precios del concentrado o de la carne.`)}

  ${h(3, 'Forma de pago y verificación')}
  ${p(`Los pagos se hacen por Wompi (tarjeta), Nequi, PSE o transferencia, PayPal o en efectivo en la Reserva. El valor de cada cuota lo calcula el sistema de LA RESERVA según este contrato. Los pagos por Wompi se confirman automáticamente; los demás quedan “por verificar” hasta que LA RESERVA confirme la recepción del dinero. Solo los pagos confirmados se tienen como abonados. Cada pago tiene una referencia que EL ADOPTANTE puede consultar en su panel.`)}

  ${h(4, 'Valor estimado de tu cerdo')}
  ${p(`Con los parámetros de cría de este contrato, se espera que el guardián llegue a unos ${esc(kg(cfg.peso_kg))} kg en pie, que dan una canal de unos ${esc(kg(canalAcordado))} kg y cerca de ${esc(kg(C.kgCortes))} kg de cortes. Con el precio de referencia de los cortes en el mercado, esa carne tiene un <strong>valor estimado de ${esc(pesos(valorEstimado))}</strong>. Es una referencia para que EL ADOPTANTE conozca lo que recibe; <strong>no es un rendimiento ni una ganancia prometida</strong>: el peso final y los precios del mercado pueden variar.`)}

  ${h(5, 'Entrega final y tarifa de ceba')}
  ${p(`<strong>Tarifa de ceba.</strong> Es lo que le corresponde a LA RESERVA por criar y engordar al guardián, y <strong>ya está incluida en las cuotas de cría</strong>. No se cobra nada adicional por ella mientras la canal no pase del peso acordado.`)}
  ${p(`<strong>Pesaje.</strong> Al final del ciclo LA RESERVA lleva al guardián a una planta de beneficio autorizada, donde se pesa la canal; EL ADOPTANTE recibe el tiquete de pesaje. El <strong>peso acordado es de ${esc(kg(canalAcordado))} kg de canal</strong>.`)}
  <ul style="margin:0 0 10px 18px;padding:0;">
    ${li(`<strong>Si la canal pesa más:</strong> por cada kilo por encima del peso acordado, EL ADOPTANTE le reconoce a LA RESERVA ${esc(pesos(valorKg))}, que es lo que cuesta el alimento adicional. Si se lleva la carne, puede pagarlo en dinero o dejando cortes por el mismo valor, calculados con el precio de referencia de los cortes.`)}
    ${li(`<strong>Si pesa menos por descuido de LA RESERVA:</strong> LA RESERVA le descuenta a EL ADOPTANTE ${esc(pesos(valorKg))} por cada kilo que falte. Si la diferencia no se debe a LA RESERVA (por ejemplo, una enfermedad atendida a tiempo), no hay descuento.`)}
  </ul>
  ${p(`<strong>Opciones de entrega.</strong> EL ADOPTANTE elige una antes del mes ${esc(C.meses)} y puede cambiarla hasta quince (15) días antes del sacrificio, avisando por WhatsApp o correo:`)}
  <ol style="margin:0 0 10px 18px;padding:0;">
    ${li(`<strong>Llevarse la carne:</strong> recibe toda la carne de su guardián. Paga el sacrificio, el transporte, el despiece y el frío a precio de costo, con soporte (hoy se estiman en ${esc(pesos(gastos))}), más el ajuste por peso si lo hay.`)}
    ${li(`<strong>Que LA RESERVA la venda:</strong> LA RESERVA vende la carne y le transfiere el valor de la venta menos esos mismos gastos, una comisión del ${esc(kg(comision, 1))}% y el ajuste por peso si lo hay, en un máximo de quince (15) días hábiles, con la factura como soporte.`)}
  </ol>
  ${p(`LA RESERVA entrega a EL ADOPTANTE una liquidación escrita con el peso, los gastos y el ajuste, que también queda en su panel. Si EL ADOPTANTE no recoge la carne en cinco (5) días hábiles, se cobra el frío por día a precio de costo; a los treinta (30) días LA RESERVA la vende por él y le liquida como en la opción 2.`)}

  ${h(6, 'Obligaciones de LA RESERVA')}
  ${p(`Cuidar y alimentar al guardián con buenas prácticas de bienestar animal y según los parámetros de cría de este contrato (peso meta de unos ${esc(kg(cfg.peso_kg))} kg en pie, unos ${esc(kg(C.bultos, 1))} bultos de concentrado de 40 kg en el ciclo, agua limpia a voluntad y sanidad, incluida la vacuna contra la peste porcina clásica); enviar reportes con fotos y peso estimado cada quince (15) días; sembrar los tres árboles nativos; entregar el certificado digital de adopción; mantener el panel en línea con el estado de pagos; y liquidar con soporte en el plazo pactado.`)}

  ${h(7, 'Obligaciones de EL ADOPTANTE')}
  ${p(`Pagar las cuotas en las fechas pactadas; dar datos verdaderos y mantenerlos actualizados; elegir su opción de entrega antes del mes ${esc(C.meses)}; y no compartir su clave de acceso al panel.`)}

  ${h(8, 'Varias adopciones')}
  ${p(`Si EL ADOPTANTE adopta más de un guardián, cada adopción es un contrato independiente, con su propio número, calendario de pagos y liquidación.`)}

  ${h(9, 'Datos personales')}
  ${p(`EL ADOPTANTE autorizó el tratamiento de sus datos al registrarse${a.autoriza_datos_en ? ` (${esc(fechaLarga(a.autoriza_datos_en))})` : ''}. LA RESERVA los trata conforme a la Ley 1581 de 2012 y sus normas reglamentarias, solo para gestionar la adopción, los pagos, las comunicaciones y sus obligaciones legales y contables. EL ADOPTANTE puede conocer, actualizar, rectificar y pedir la supresión de sus datos, o revocar su autorización, escribiendo a ${esc(k.email || 'la Reserva')}.`)}

  ${h(10, 'Comunicaciones')}
  ${p(`Las comunicaciones entre las partes se hacen al correo y al WhatsApp registrados. EL ADOPTANTE debe informar cualquier cambio de esos datos.`)}

  ${h(11, 'Ley aplicable y solución de conflictos')}
  ${p(`Este contrato se rige por la ley colombiana. Las diferencias se intentarán resolver primero por arreglo directo y, si no hay acuerdo, por conciliación, antes de acudir a la jurisdicción ordinaria.`)}

  ${h(12, 'Aceptación electrónica')}
  ${p(`EL ADOPTANTE aceptó este contrato por medios electrónicos al registrar su adopción en el sitio de LA RESERVA y realizar el primer pago${datos.referencia ? ` (referencia ${esc(datos.referencia)})` : ''}, confirmado el ${esc(fechaLarga(fecha))}, conforme a la Ley 527 de 1999. Este correo es constancia de esa aceptación; EL ADOPTANTE puede consultar una copia en su panel en cualquier momento.`)}

  ${h(13, 'Muerte o enfermedad grave del guardián y fondo de reposición')}
  ${p(`De cada cuota de cría se aparta ${esc(pesos(cfg.fondo))} para un <strong>fondo de reposición</strong> (${esc(pesos(C.fondoCiclo))} por ciclo), que cubre las pérdidas que pueden ocurrir en la cría. Si el guardián enferma gravemente o muere, LA RESERVA avisa a EL ADOPTANTE en un máximo de cuarenta y ocho (48) horas, con soporte del veterinario o fotográfico, y:`)}
  <ul style="margin:0 0 10px 18px;padding:0;">
    ${li(`<strong>Si fue por descuido de LA RESERVA:</strong> lo repone con otro guardián de edad y peso similares, sin ningún costo para EL ADOPTANTE.`)}
    ${li(`<strong>Si no fue por descuido</strong> (enfermedad o accidente que no se podían evitar): lo repone con el fondo de reposición, también sin costo para EL ADOPTANTE.`)}
  </ul>
  ${p(`En ambos casos el ciclo continúa con el nuevo guardián y el mismo calendario de pagos. Si LA RESERVA no puede reponerlo en treinta (30) días, le devuelve a EL ADOPTANTE lo que haya pagado, descontando el alimento y los cuidados ya consumidos, en un máximo de quince (15) días hábiles.`)}

  <div style="margin-top:22px;padding-top:10px;border-top:1px solid #cfe0d5;font-size:12px;color:#5a7a66;">
    Reserva Natural La Escondida · ${esc(k.email || '')} · WhatsApp ${esc(k.telefono || '')} · https://adopta-un-guardian.netlify.app
  </div>
</div>`;

  return {
    version: CONTRATO_VERSION,
    asunto: `Tu contrato de adopción — ${gdn} · Reserva Natural La Escondida`,
    html,
  };
}

function armarContrato(datos) {
  return datos && datos.C && datos.C.modelo === 'v2' ? armarContratoV2(datos) : armarContratoV1(datos);
}

module.exports = { armarContrato, armarContratoV1, armarContratoV2, CONTRATO_VERSION, CONTRATO_VERSION_V1 };
