// Paiements : lien Stripe Checkout (optionnel) + suivi manuel. L'agent n'affirme un paiement que si celui-ci est vérifié.
import crypto from 'node:crypto';
import { audit, run } from './db.js';
import { config } from './config.js';
import { getProfile } from './profile.js';
import { getQuote } from './quotes.js';
import { getContact } from './crm.js';
import { emitEvent } from './scheduler.js';
import { notifyOwner } from './messaging.js';
import { nowIso, safeEqual } from './util.js';

const stripe = () => config.stripe.secretKey;
export const stripeConfigured = () => !!stripe();

async function stripeApi(path, params, method = 'POST') {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) body.append(k, String(v));
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method, headers: { authorization: `Bearer ${stripe()}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: method === 'GET' ? undefined : body, signal: AbortSignal.timeout(15000),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Stripe ${res.status}: ${j.error?.message || ''}`);
  return j;
}

export async function ensurePaymentUrl(quote) {
  if (quote.payment_url || !stripeConfigured()) return quote;
  const s = await stripeApi('/checkout/sessions', {
    mode: 'payment',
    'line_items[0][quantity]': 1,
    'line_items[0][price_data][currency]': quote.currency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': Math.round(quote.total * 100),
    'line_items[0][price_data][product_data][name]': `Devis n°${quote.id} – ${getProfile().business.name}`,
    success_url: `${quote.link}?paid=1`, cancel_url: quote.link,
    client_reference_id: String(quote.id), 'metadata[quote_id]': quote.id,
  });
  run('UPDATE quotes SET payment_url=?, payment_ref=? WHERE id=?', s.url, s.id, quote.id);
  return getQuote(quote.id);
}

export function paymentInstructions(quote) {
  const p = getProfile().sales.paymentInstructions;
  const parts = [];
  if (quote.payment_url) parts.push(`Paiement en ligne sécurisé : ${quote.payment_url}`);
  if (p) parts.push(p);
  if (!parts.length) parts.push('Les instructions de paiement vous seront transmises par écrit.');
  return parts.join('\n');
}

export function markQuotePaid(id, { ref = '', actor = 'system' } = {}) {
  const q = getQuote(id);
  if (!q || q.status === 'paid') return q;
  run("UPDATE quotes SET status='paid', paid_at=?, payment_ref=COALESCE(NULLIF(?, ''), payment_ref) WHERE id=?", nowIso(), ref, id);
  run("UPDATE contacts SET status='won', updated_at=? WHERE id=?", nowIso(), q.contact_id);
  audit(actor, 'quote.paid', { id, ref });
  const c = getContact(q.contact_id);
  notifyOwner(`💰 Paiement reçu : devis n°${id} (${q.total} ${q.currency}) — ${c?.name || ''} ${c?.company || ''}`).catch(() => {});
  emitEvent('payment.paid', { contactId: q.contact_id, refId: id });
  return getQuote(id);
}

/** Vérification réelle auprès de Stripe si possible ; sinon statut enregistré (confirmation manuelle par le propriétaire). */
export async function checkPaymentStatus(quote) {
  if (quote.status === 'paid') return { paid: true, source: 'enregistré' };
  if (stripeConfigured() && quote.payment_ref?.startsWith('cs_')) {
    try {
      const s = await stripeApi(`/checkout/sessions/${quote.payment_ref}`, null, 'GET');
      if (s.payment_status === 'paid') { markQuotePaid(quote.id, { ref: s.payment_intent || s.id, actor: 'stripe' }); return { paid: true, source: 'Stripe' }; }
      return { paid: false, source: 'Stripe', detail: s.payment_status };
    } catch (e) { return { paid: false, source: 'erreur', detail: e.message }; }
  }
  return { paid: false, source: 'manuel', detail: 'Aucune confirmation reçue pour le moment (le responsable confirme les virements).' };
}

export function verifyStripeSignature(raw, header, secret = config.stripe.webhookSecret, tolerance = 300) {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const t = parts.t; const v1 = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  if (!t || !v1.length) return false;
  if (Math.abs(Date.now() / 1000 - +t) > tolerance) return false;
  const exp = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return v1.some((s) => safeEqual(s, exp));
}

export function handleStripeEvent(evt) {
  if (evt.type === 'checkout.session.completed' && evt.data?.object?.payment_status === 'paid') {
    const id = Number(evt.data.object.metadata?.quote_id || evt.data.object.client_reference_id);
    if (id) markQuotePaid(id, { ref: evt.data.object.payment_intent || evt.data.object.id, actor: 'stripe' });
  }
}
