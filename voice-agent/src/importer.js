// Import de contacts : CSV, Excel (.xlsx), Google Sheets, texte libre collé dans un message.
import { get, run } from './db.js';
import { config } from './config.js';
import { upsertContact } from './crm.js';
import { readSheet } from './calendar/google.js';
import { nowIso, normalizePhone } from './util.js';

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

const HEADERS = {
  phone: ['telephone', 'tel', 'phone', 'mobile', 'portable', 'numero', 'gsm', 'tel portable', 'numero de telephone', 'n tel', 'fixe'],
  name: ['nom', 'name', 'contact', 'nom contact', 'interlocuteur', 'nom complet', 'full name', 'nom et prenom'],
  firstName: ['prenom', 'firstname', 'first name'],
  company: ['entreprise', 'societe', 'company', 'raison sociale', 'etablissement', 'enseigne', 'nom entreprise'],
  email: ['email', 'mail', 'e mail', 'courriel', 'adresse mail'],
  sector: ['secteur', 'activite', 'metier', 'categorie', 'profession', 'sector'],
  city: ['ville', 'city', 'localite', 'commune'],
  website: ['site', 'site web', 'website', 'url', 'web', 'site internet'],
  notes: ['notes', 'commentaire', 'remarque', 'comment', 'commentaires', 'infos'],
};

export function parseCsv(text) {
  text = String(text).replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0] || '';
  const delim = [';', '\t', ','].map((d) => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim()));
}

export async function parseXlsx(buffer) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const vals = [];
    row.eachCell({ includeEmpty: true }, (cell, i) => {
      let v = cell.value;
      if (v && typeof v === 'object') v = v.text ?? v.result ?? v.richText?.map((r) => r.text).join('') ?? '';
      vals[i - 1] = v == null ? '' : String(v);
    });
    rows.push(Array.from(vals, (x) => x ?? ''));
  });
  return rows;
}

export function parseFreeText(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n|;(?=\s*[A-Za-zÀ-ÿ])/)) {
    const m = line.match(/(\+?\d[\d\s.\-()]{7,}\d)/);
    if (!m) continue;
    const label = line.replace(m[0], ' ').replace(/[,:;|\-–—]+/g, ' ').replace(/\s+/g, ' ').trim();
    out.push({ phone: m[1], company: label || undefined });
  }
  return out;
}

/** rows (tableau de lignes) → objets contacts. Détecte l'en-tête ou, à défaut, les colonnes par contenu. */
export function rowsToContacts(rows) {
  if (!rows.length) return [];
  const map = {}; let start = 0;
  const head = rows[0].map(norm);
  for (const [field, names] of Object.entries(HEADERS)) {
    const i = head.findIndex((h) => names.includes(h) || names.some((n) => h === n || (h.length > 3 && h.includes(n))));
    if (i >= 0) map[field] = i;
  }
  if (map.phone !== undefined) start = 1;
  else {
    const sample = rows.slice(0, 5);
    const width = Math.max(...sample.map((r) => r.length));
    for (let c = 0; c < width; c++) {
      const col = sample.map((r) => String(r[c] ?? ''));
      if (map.phone === undefined && col.filter((v) => normalizePhone(v, config.defaultCountry)).length >= Math.ceil(col.length / 2)) map.phone = c;
      else if (map.email === undefined && col.some((v) => /@/.test(v))) map.email = c;
      else if (map.company === undefined) map.company = c;
      else if (map.name === undefined) map.name = c;
    }
    if (map.phone === undefined) return [];
  }
  return rows.slice(start).map((r) => {
    const g = (k) => (map[k] !== undefined ? String(r[map[k]] ?? '').trim() : '');
    const name = [g('firstName'), g('name')].filter(Boolean).join(' ');
    return { phone: g('phone'), name: name || undefined, company: g('company') || undefined, email: g('email') || undefined, sector: g('sector') || undefined, city: g('city') || undefined, website: g('website') || undefined, notes: g('notes') || undefined };
  }).filter((c) => c.phone);
}

export function sheetIdFromUrl(u) {
  const m = String(u).match(/spreadsheets\/d\/([a-zA-Z0-9_-]+)/) || String(u).match(/^([a-zA-Z0-9_-]{30,})$/);
  return m ? m[1] : null;
}

export async function loadSheetContacts(urlOrId, range) {
  const id = sheetIdFromUrl(urlOrId);
  if (!id) throw new Error('URL Google Sheets invalide');
  let rows;
  try { rows = await readSheet(id, range); }
  catch (e) {
    // Repli : feuille « publiée / partagée par lien » exportée en CSV.
    const res = await fetch(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv`, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`Lecture impossible (${e.message}). Partagez la feuille avec l'adresse du compte de service ou « toute personne disposant du lien ».`);
    rows = parseCsv(await res.text());
  }
  return rowsToContacts(rows);
}

/** Enregistre les contacts (CRM) et les ajoute à la file d'une campagne. Anti-doublons et respect DNC. */
export function importContacts(list, { campaignId, source = 'import', type = 'business' } = {}) {
  const stats = { total: list.length, added: 0, updated: 0, invalid: 0, dnc: 0, duplicates: 0, queued: 0, invalidSamples: [] };
  let pos = campaignId ? (get('SELECT COALESCE(MAX(position),0) AS p FROM campaign_contacts WHERE campaign_id=?', campaignId).p) : 0;
  for (const c of list) {
    let res;
    try { res = upsertContact({ ...c, type: c.type || type }, { source }); } catch { stats.invalid++; if (stats.invalidSamples.length < 5) stats.invalidSamples.push(String(c.phone)); continue; }
    res.created ? stats.added++ : stats.updated++;
    const contact = res.contact;
    if (contact.dnc) { stats.dnc++; continue; }
    if (campaignId) {
      const r = run('INSERT OR IGNORE INTO campaign_contacts(campaign_id,contact_id,position,status,updated_at) VALUES(?,?,?,?,?)', campaignId, contact.id, ++pos, 'pending', nowIso());
      if (r.changes) stats.queued++; else stats.duplicates++;
    }
  }
  return stats;
}
