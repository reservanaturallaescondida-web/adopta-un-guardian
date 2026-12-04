// netlify/lib/correo.js  (v62)
//
// Envío de correos DESDE EL SERVIDOR con EmailJS (la misma cuenta que ya usa el
// sitio), por su API REST. Así el contrato llega aunque el adoptante cierre la
// página, y la llave privada nunca está en el navegador.
//
// Variables de entorno en Netlify:
//   EMAILJS_PRIVATE_KEY        → EmailJS → Account → API keys → Private Key (SECRETA)
//   EMAILJS_TEMPLATE_CONTRATO  → id de la plantilla "Contrato" (ej. template_xxxxxxx)
//   EMAILJS_SERVICE_ID         → opcional (por defecto el servicio que ya usa el sitio)
//   EMAILJS_PUBLIC_KEY         → opcional (por defecto la llave pública que ya usa el sitio)
//
// En EmailJS → Account → Security debe estar activado
// "Allow EmailJS API for non-browser applications".
//
// La plantilla "Contrato" usa estas variables:
//   To Email: {{to_email}}   Subject: {{asunto}}   BCC (opcional): {{reserva_email}}
//   Contenido (pestaña Code): {{{contrato_html}}}   ← tres llaves: el HTML se muestra tal cual

const API = process.env.EMAILJS_API_OVERRIDE || 'https://api.emailjs.com/api/v1.0/email/send';
const SERVICIO_DEFECTO = 'service_u69vg8c';
const PUBLICA_DEFECTO = '5p4-qyfi1YWMCa1K2';

function configurado() {
  return !!(process.env.EMAILJS_PRIVATE_KEY && process.env.EMAILJS_TEMPLATE_CONTRATO);
}

// Devuelve { ok:true } o { ok:false, error } — nunca lanza
async function enviarPlantilla(templateId, params) {
  if (!process.env.EMAILJS_PRIVATE_KEY || !templateId) {
    return { ok: false, error: 'Correo no configurado (faltan EMAILJS_PRIVATE_KEY o la plantilla en Netlify).' };
  }
  const control = new AbortController();
  const reloj = setTimeout(() => control.abort(), 8000);
  try {
    const r = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        service_id: process.env.EMAILJS_SERVICE_ID || SERVICIO_DEFECTO,
        template_id: templateId,
        user_id: process.env.EMAILJS_PUBLIC_KEY || PUBLICA_DEFECTO,
        accessToken: process.env.EMAILJS_PRIVATE_KEY,
        template_params: params,
      }),
      signal: control.signal,
    });
    const texto = await r.text().catch(() => '');
    if (!r.ok) return { ok: false, error: `EmailJS ${r.status}: ${texto.slice(0, 200)}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'EmailJS no respondió a tiempo.' : String(e.message || e) };
  } finally {
    clearTimeout(reloj);
  }
}

module.exports = { configurado, enviarPlantilla };
