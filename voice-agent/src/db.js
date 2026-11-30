// Base SQLite persistante (module natif node:sqlite, aucune compilation requise).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { nowIso, parseJson } from './util.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS config_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT, author TEXT, summary TEXT, config TEXT, active INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT UNIQUE NOT NULL, name TEXT, company TEXT, email TEXT,
  sector TEXT, city TEXT, website TEXT, type TEXT DEFAULT 'business', status TEXT DEFAULT 'new',
  needs TEXT, budget TEXT, notes TEXT, language TEXT,
  consent_sms INTEGER DEFAULT 0, consent_call TEXT DEFAULT 'unknown', dnc INTEGER DEFAULT 0, dnc_reason TEXT,
  meta TEXT, created_at TEXT, updated_at TEXT, last_contacted_at TEXT);
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, status TEXT DEFAULT 'draft', instructions TEXT,
  settings TEXT, start_at TEXT, created_at TEXT, updated_at TEXT, stats TEXT);
CREATE TABLE IF NOT EXISTS campaign_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, contact_id INTEGER NOT NULL,
  position INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0,
  next_attempt_at TEXT, last_outcome TEXT, last_call_id INTEGER, updated_at TEXT,
  UNIQUE(campaign_id, contact_id));
CREATE INDEX IF NOT EXISTS idx_cc_queue ON campaign_contacts(campaign_id, status, next_attempt_at);
CREATE TABLE IF NOT EXISTS calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT, call_sid TEXT, direction TEXT, contact_id INTEGER, campaign_id INTEGER,
  purpose TEXT, instructions TEXT, from_number TEXT, to_number TEXT, status TEXT DEFAULT 'queued',
  answered_by TEXT, outcome TEXT, summary TEXT, report TEXT, transcript TEXT, tool_log TEXT,
  started_at TEXT, answered_at TEXT, ended_at TEXT, duration_s INTEGER DEFAULT 0, cost REAL DEFAULT 0,
  finalized INTEGER DEFAULT 0, postcall_done INTEGER DEFAULT 0, created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_calls_sid ON calls(call_sid);
CREATE INDEX IF NOT EXISTS idx_calls_contact ON calls(contact_id);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, direction TEXT, phone TEXT, contact_id INTEGER, body TEXT,
  kind TEXT, sid TEXT, status TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id INTEGER, provider TEXT, resource TEXT, calendar_id TEXT, external_id TEXT,
  start_at TEXT, end_at TEXT, status TEXT DEFAULT 'confirmed', mode TEXT DEFAULT 'phone',
  details TEXT, reminders_sent TEXT, created_at TEXT, updated_at TEXT);
CREATE INDEX IF NOT EXISTS idx_appt_time ON appointments(start_at, end_at);
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT UNIQUE, contact_id INTEGER, items TEXT, subtotal REAL,
  discount_pct REAL DEFAULT 0, total REAL, currency TEXT DEFAULT 'EUR', status TEXT DEFAULT 'sent',
  mockup_url TEXT, notes TEXT, payment_url TEXT, payment_ref TEXT, paid_at TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, payload TEXT, run_at TEXT, status TEXT DEFAULT 'pending',
  attempts INTEGER DEFAULT 0, max_attempts INTEGER DEFAULT 5, last_error TEXT, dedupe_key TEXT UNIQUE,
  created_at TEXT, started_at TEXT, finished_at TEXT);
CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(status, run_at);
CREATE TABLE IF NOT EXISTS triggers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, event TEXT, delay_minutes INTEGER DEFAULT 0, condition TEXT DEFAULT 'always',
  action TEXT, enabled INTEGER DEFAULT 1, created_at TEXT);
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT, contact_id INTEGER, kind TEXT, content TEXT, created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_mem_contact ON memories(contact_id);
CREATE TABLE IF NOT EXISTS knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, content TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, contact_id INTEGER, call_id INTEGER, summary TEXT, payload TEXT,
  status TEXT DEFAULT 'pending', answer TEXT, created_at TEXT, answered_at TEXT);
CREATE TABLE IF NOT EXISTS spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, kind TEXT, amount REAL, ref TEXT);
CREATE INDEX IF NOT EXISTS idx_spend_ts ON spend(ts);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, actor TEXT, action TEXT, detail TEXT);
`);

export const run = (sql, ...p) => db.prepare(sql).run(...p);
export const get = (sql, ...p) => db.prepare(sql).get(...p);
export const all = (sql, ...p) => db.prepare(sql).all(...p);

export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export const kvGet = (k, d = null) => { const r = get('SELECT value FROM kv WHERE key=?', k); return r ? parseJson(r.value, d) : d; };
export const kvSet = (k, v) => { run('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, JSON.stringify(v)); };

export function audit(actor, action, detail = {}) {
  run('INSERT INTO audit(ts,actor,action,detail) VALUES(?,?,?,?)', nowIso(), actor, action, JSON.stringify(detail));
}
