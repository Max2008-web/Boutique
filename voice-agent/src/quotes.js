// Devis : les prix viennent EXCLUSIVEMENT du catalogue du profil ; tout écart exige une validation écrite du propriétaire.
import { all, audit, get, run } from './db.js';
import { config } from './config.js';
import { getProfile } from './profile.js';
import { nowIso, parseJson, uid } from './util.js';

const money = (n) => Math.round(n * 100) / 100;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * @returns {{ok:true, quote}|{ok:false, needsApproval:true, reason, normalized}|{ok:false, error}}
 */
export function buildQuote({ contact, items, discountPct = 0, mockupUrl = '', notes = '', force = false }) {
  const profile = getProfile();
  if (!Array.isArray(items) || !items.length) return { ok: false, error: 'Aucune prestation indiquée' };
  const norm = []; const reasons = [];
  for (const it of items) {
    const qty = Math.max(1, Math.round(+it.qty || 1));
    const offer = profile.offers.find((o) => o.id === it.offerId || o.name.toLowerCase() === String(it.offerId || '').toLowerCase());
    if (offer) { norm.push({ offerId: offer.id, description: offer.name, unitPrice: offer.price, qty, currency: offer.currency }); continue; }
    if (it.offerId && !it.description) return { ok: false, error: `Offre inconnue : ${it.offerId}. Offres valides : ${profile.offers.map((o) => o.id).join(', ')}` };
    reasons.push(`prestation/prix hors catalogue : « ${it.description || it.offerId} » à ${it.unitPrice ?? '?'} €`);
    norm.push({ offerId: null, description: String(it.description || it.offerId), unitPrice: money(+it.unitPrice || 0), qty, currency: profile.pricing.currency || 'EUR', custom: true });
  }
  const d = Math.max(0, Math.min(100, +discountPct || 0));
  if (d > profile.pricing.maxDiscountPct) reasons.push(`remise de ${d} % (maximum autorisé : ${profile.pricing.maxDiscountPct} %)`);
  if (reasons.length && !force) {
    return { ok: false, needsApproval: true, reason: reasons.join(' ; '), normalized: { items: norm, discountPct: d, mockupUrl, notes } };
  }
  const subtotal = money(norm.reduce((s, i) => s + i.unitPrice * i.qty, 0));
  const total = money(subtotal * (1 - d / 100));
  const token = uid(24);
  const r = run('INSERT INTO quotes(token,contact_id,items,subtotal,discount_pct,total,currency,status,mockup_url,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    token, contact.id, JSON.stringify(norm), subtotal, d, total, norm[0].currency, 'sent', mockupUrl || profile.sales.mockupUrl || '', notes, nowIso());
  const quote = getQuote(Number(r.lastInsertRowid));
  run("UPDATE contacts SET status=CASE WHEN status IN ('won','dnc') THEN status ELSE 'quote_sent' END, updated_at=? WHERE id=?", nowIso(), contact.id);
  audit('agent', 'quote.create', { id: quote.id, contactId: contact.id, total, discount: d, forced: force });
  return { ok: true, quote };
}

export function getQuote(id) {
  const q = get('SELECT * FROM quotes WHERE id=?', id);
  return q ? { ...q, items: parseJson(q.items, []), link: quoteLink(q.token) } : null;
}
export function getQuoteByToken(token) {
  const q = get('SELECT * FROM quotes WHERE token=?', token);
  return q ? { ...q, items: parseJson(q.items, []), link: quoteLink(q.token) } : null;
}
export const quoteLink = (token) => `${config.publicUrl}/q/${token}`;
export const quotesForContact = (id) => all('SELECT id FROM quotes WHERE contact_id=? ORDER BY id DESC', id).map((r) => getQuote(r.id));

export function renderQuoteHtml(q, contact, payText) {
  const p = getProfile(), b = p.business;
  const rows = q.items.map((i) => `<tr><td>${esc(i.description)}</td><td class="r">${i.qty}</td><td class="r">${i.unitPrice.toFixed(2)} ${esc(i.currency)}</td><td class="r">${(i.unitPrice * i.qty).toFixed(2)} ${esc(i.currency)}</td></tr>`).join('');
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Devis n°${q.id} – ${esc(b.name)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}h1{font-size:1.4rem}table{width:100%;border-collapse:collapse;margin:1rem 0}td,th{padding:.5rem;border-bottom:1px solid #ddd;text-align:left}.r{text-align:right}.total{font-weight:700;font-size:1.2rem}.box{background:#f5f7fa;border-radius:8px;padding:1rem;margin:1rem 0;white-space:pre-wrap}.btn{display:inline-block;background:#2563eb;color:#fff;padding:.7rem 1.2rem;border-radius:8px;text-decoration:none}.paid{color:#15803d;font-weight:700}</style></head><body>
<h1>Devis n°${q.id} — ${esc(b.name)}</h1><p>Établi le ${esc(q.created_at.slice(0, 10))} pour ${esc(contact?.name || '')} ${contact?.company ? '(' + esc(contact.company) + ')' : ''}</p>
<table><tr><th>Prestation</th><th class="r">Qté</th><th class="r">Prix unitaire</th><th class="r">Total</th></tr>${rows}</table>
${q.discount_pct ? `<p>Remise : ${q.discount_pct} %</p>` : ''}<p class="total">Total : ${q.total.toFixed(2)} ${esc(q.currency)}</p>
${q.status === 'paid' ? '<p class="paid">✔ Payé — merci !</p>' : ''}
${q.mockup_url ? `<p><a class="btn" href="${esc(q.mockup_url)}">Voir la maquette</a></p>` : ''}
${q.payment_url && q.status !== 'paid' ? `<p><a class="btn" href="${esc(q.payment_url)}">Payer en ligne</a></p>` : ''}
${payText && q.status !== 'paid' ? `<div class="box"><b>Instructions de paiement</b>\n${esc(payText)}</div>` : ''}
${q.notes ? `<div class="box">${esc(q.notes)}</div>` : ''}
<p>Contact : ${esc(b.name)} ${b.phone ? '· ' + esc(b.phone) : ''} ${b.email ? '· ' + esc(b.email) : ''}</p>
<p style="color:#777;font-size:.85rem">Document établi avec l’assistance d’un agent IA et validé selon les conditions de l’entreprise.</p></body></html>`;
}
