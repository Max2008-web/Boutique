// API d'administration (tableau de bord) : authentifiée par ADMIN_TOKEN, limitée en cas d'échecs répétés.
import express from 'express';
import { all, get, kvSet } from './db.js';
import { config } from './config.js';
import { answerApproval, pendingApprovals } from './approvals.js';
import { getCall, startOutboundCall } from './calls.js';
import { createCampaign, getCampaign, listCampaigns, campaignProgress, setCampaignStatus, updateCampaign } from './campaigns.js';
import { complianceReport, spendStatus } from './compliance.js';
import { emergencyStop, resumeOperations } from './control.js';
import {
  addKnowledge, contactTimeline, deleteKnowledge, eraseContact, exportContact, getContact, listContacts, listKnowledge, setDnc, upsertContact,
} from './crm.js';
import { importContacts, loadSheetContacts, parseCsv, parseFreeText, parseXlsx, rowsToContacts } from './importer.js';
import { handleOwnerMessage, statusSnapshot } from './owner.js';
import { markQuotePaid } from './payments.js';
import { getProfile, listVersions, patchProfile, restoreVersion } from './profile.js';
import { deleteTrigger, listTasks, listTriggers } from './scheduler.js';
import { getQuote } from './quotes.js';
import { missingConfig } from './config.js';
import { calendarMode } from './calendar/index.js';
import { safeEqual } from './util.js';
import { twilioConfigured } from './twilio.js';
import { googleConfigured } from './calendar/google.js';
import { stripeConfigured } from './payments.js';

const fails = new Map();
function limiter(req, res, next) {
  const ip = req.ip; const now = Date.now();
  const f = (fails.get(ip) || []).filter((t) => now - t < 15 * 60000);
  if (f.length >= 10) return res.status(429).json({ error: 'Trop de tentatives. Réessayez dans 15 minutes.' });
  fails.set(ip, f); req.failList = f; next();
}

export function adminAuth(req, res, next) {
  const h = req.get('authorization') || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : req.get('x-admin-token') || '';
  if (config.adminToken && safeEqual(tok, config.adminToken)) return next();
  req.failList?.push(Date.now());
  res.status(401).json({ error: 'Non autorisé' });
}

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).then((r) => { if (r !== undefined && !res.headersSent) res.json(r); }).catch((e) => res.status(400).json({ error: e.message }));

export function apiRouter() {
  const r = express.Router();
  r.use(limiter, adminAuth);

  r.get('/status', wrap(() => ({
    ...statusSnapshot(), compliance: complianceReport(), missing: missingConfig(),
    integrations: { twilio: twilioConfigured(), gemini: !!config.gemini.apiKey, calendar: calendarMode(), google: googleConfigured(), stripe: stripeConfigured(), ownerPhone: !!config.ownerPhone },
    publicUrl: config.publicUrl, spend: spendStatus(),
  })));
  r.post('/emergency-stop', wrap(() => emergencyStop({ actor: 'owner:web', reason: 'bouton du tableau de bord' })));
  r.post('/resume', wrap(() => resumeOperations({ actor: 'owner:web' })));
  r.post('/chat', wrap(async (req) => ({ reply: await handleOwnerMessage(req.body.message, { channel: 'web' }) })));

  r.get('/config', wrap(() => getProfile()));
  r.put('/config', wrap((req) => patchProfile(req.body.patch || {}, { author: 'owner:web', summary: req.body.summary || 'Modification manuelle' })));
  r.get('/config/history', wrap(() => listVersions(50)));
  r.post('/config/restore', wrap((req) => restoreVersion(+req.body.id, { author: 'owner:web' })));

  r.get('/contacts', wrap((req) => listContacts({ q: req.query.q, status: req.query.status, limit: +req.query.limit || 100, offset: +req.query.offset || 0 })));
  r.get('/contacts/:id', wrap((req) => ({ contact: getContact(+req.params.id), ...contactTimeline(+req.params.id) })));
  r.post('/contacts', wrap((req) => upsertContact(req.body, { source: 'dashboard' })));
  r.post('/contacts/:id/dnc', wrap((req) => { setDnc(+req.params.id, req.body?.reason || 'dashboard'); return { ok: true }; }));
  r.get('/contacts/:id/export', wrap((req) => exportContact(+req.params.id)));
  r.delete('/contacts/:id', wrap((req) => { eraseContact(+req.params.id); return { ok: true }; }));

  r.get('/calls', wrap((req) => all('SELECT c.id, c.direction, c.status, c.outcome, c.summary, c.duration_s, c.cost, c.created_at, c.purpose, ct.name, ct.company, ct.phone FROM calls c LEFT JOIN contacts ct ON ct.id=c.contact_id ORDER BY c.id DESC LIMIT ?', +req.query.limit || 100)));
  r.get('/calls/:id', wrap((req) => getCall(+req.params.id)));
  r.post('/calls/place', wrap(async (req) => {
    const { contact } = upsertContact({ phone: req.body.phone, name: req.body.name, company: req.body.company }, { source: 'dashboard' });
    return startOutboundCall({ contactId: contact.id, purpose: 'callback', instructions: req.body.instructions || '' });
  }));

  r.get('/campaigns', wrap(() => listCampaigns()));
  r.get('/campaigns/:id', wrap((req) => ({
    ...getCampaign(+req.params.id), progress: campaignProgress(+req.params.id),
    contacts: all('SELECT c.name, c.company, c.phone, cc.status, cc.attempts, cc.last_outcome, cc.next_attempt_at FROM campaign_contacts cc JOIN contacts c ON c.id=cc.contact_id WHERE cc.campaign_id=? ORDER BY cc.position LIMIT 500', +req.params.id),
  })));
  r.post('/campaigns', wrap((req) => createCampaign(req.body)));
  r.put('/campaigns/:id', wrap((req) => updateCampaign(+req.params.id, req.body)));
  r.post('/campaigns/:id/:action', wrap((req) => setCampaignStatus(+req.params.id, req.params.action, { startAt: req.body?.startAt })));

  // Import : CSV/Excel (corps brut), texte collé, Google Sheets.
  r.post('/import', express.raw({ type: '*/*', limit: '20mb' }), wrap(async (req) => {
    const name = String(req.query.filename || 'import.csv');
    const rows = /\.xlsx$/i.test(name) ? await parseXlsx(req.body) : parseCsv(Buffer.from(req.body).toString('utf8'));
    const contacts = rowsToContacts(rows);
    if (!contacts.length) throw new Error('Aucun numéro de téléphone détecté dans le fichier');
    kvSet('last_upload', { name, contacts, at: new Date().toISOString() });
    const campaignId = req.query.campaignId ? +req.query.campaignId : undefined;
    return { file: name, detected: contacts.length, ...(campaignId ? importContacts(contacts, { campaignId, source: 'upload' }) : { note: 'Fichier mémorisé : dites « lance une campagne avec le fichier envoyé » dans le chat.' }) };
  }));
  r.post('/import/text', wrap((req) => importContacts(parseFreeText(req.body.text || ''), { campaignId: req.body.campaignId, source: 'texte' })));
  r.post('/import/sheet', wrap(async (req) => importContacts(await loadSheetContacts(req.body.url, req.body.range), { campaignId: req.body.campaignId, source: 'sheet' })));

  r.get('/appointments', wrap(() => all('SELECT a.*, c.name, c.company, c.phone FROM appointments a LEFT JOIN contacts c ON c.id=a.contact_id ORDER BY a.start_at DESC LIMIT 100')));
  r.get('/quotes', wrap(() => all('SELECT q.id, q.total, q.currency, q.status, q.discount_pct, q.paid_at, q.created_at, q.token, c.name, c.company FROM quotes q LEFT JOIN contacts c ON c.id=q.contact_id ORDER BY q.id DESC LIMIT 100').map((q) => ({ ...q, link: getQuote(q.id).link }))));
  r.post('/quotes/:id/paid', wrap((req) => markQuotePaid(+req.params.id, { actor: 'owner:web' })));
  r.get('/messages', wrap(() => all('SELECT * FROM messages ORDER BY id DESC LIMIT 100')));

  r.get('/approvals', wrap(() => ({ pending: pendingApprovals(), recent: all('SELECT id, kind, summary, status, answer, created_at FROM approvals ORDER BY id DESC LIMIT 30') })));
  r.post('/approvals/:id', wrap((req) => answerApproval(+req.params.id, { approve: !!req.body.approve, note: req.body.note || '', override: { discountPct: req.body.discountPct, price: req.body.price } })));

  r.get('/knowledge', wrap(() => listKnowledge()));
  r.post('/knowledge', wrap((req) => ({ id: addKnowledge(req.body.title, req.body.content) })));
  r.delete('/knowledge/:id', wrap((req) => { deleteKnowledge(+req.params.id); return { ok: true }; }));

  r.get('/tasks', wrap((req) => listTasks(req.query.status, 100)));
  r.get('/triggers', wrap(() => listTriggers()));
  r.delete('/triggers/:id', wrap((req) => { deleteTrigger(+req.params.id); return { ok: true }; }));
  r.get('/audit', wrap(() => all('SELECT * FROM audit ORDER BY id DESC LIMIT 200')));
  r.get('/spend', wrap(() => ({ ...spendStatus(), recent: all('SELECT * FROM spend ORDER BY id DESC LIMIT 50') })));
  void get;
  return r;
}
