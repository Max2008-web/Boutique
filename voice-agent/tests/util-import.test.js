import './_env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { deepMerge, normalizePhone, countryCodeOf, zonedToUtc, tzParts, parseWhen } from '../src/util.js';
import { parseCsv, parseFreeText, parseXlsx, rowsToContacts, importContacts, sheetIdFromUrl } from '../src/importer.js';
import { createCampaign } from '../src/campaigns.js';
import { getContact, findContactByPhone, setDnc } from '../src/crm.js';

test('normalisation des numéros français et internationaux', () => {
  assert.equal(normalizePhone('06 12 34 56 78'), '+33612345678');
  assert.equal(normalizePhone('+33 (0)6 12 34 56 78'), '+33612345678');
  assert.equal(normalizePhone('0033 6 12 34 56 78'), '+33612345678');
  assert.equal(normalizePhone('612345678'), '+33612345678');
  assert.equal(normalizePhone('+32 475 12 34 56'), '+32475123456');
  assert.equal(normalizePhone('abc'), null);
  assert.equal(normalizePhone('123'), null);
  assert.equal(countryCodeOf('+32475123456'), '32');
  assert.equal(countryCodeOf('+14155550100'), '1');
});

test('deepMerge : objets fusionnés, tableaux remplacés, null supprime, pas de pollution de prototype', () => {
  const r = deepMerge({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { b: 9 }, l: [3], x: null, __proto__: { evil: 1 } });
  assert.deepEqual(r, { a: { b: 9, c: 2 }, l: [3] });
  const p = deepMerge({}, JSON.parse('{"__proto__":{"polluted":true}}'));
  assert.equal({}.polluted, undefined); assert.equal(p.polluted, undefined);
});

test('fuseaux horaires : Paris été/hiver', () => {
  assert.equal(zonedToUtc(2026, 7, 1, 12, 0, 'Europe/Paris').toISOString(), '2026-07-01T10:00:00.000Z');
  assert.equal(zonedToUtc(2026, 12, 1, 12, 0, 'Europe/Paris').toISOString(), '2026-12-01T11:00:00.000Z');
  assert.equal(tzParts(new Date('2026-12-06T10:00:00Z'), 'Europe/Paris').weekday, 0);
  assert.equal(parseWhen('2026-12-03T14:30', 'Europe/Paris').toISOString(), '2026-12-03T13:30:00.000Z');
  assert.equal(parseWhen('2026-12-03T14:30:00+01:00', 'Europe/Paris').toISOString(), '2026-12-03T13:30:00.000Z');
});

test('CSV : délimiteur ;, guillemets, en-têtes français, BOM', () => {
  const csv = '﻿Nom;Entreprise;Téléphone;Email\n"Dupont, Jean";"Boulangerie ""Le Pain"""; 06 12 34 56 78;jean@x.fr\nMartin;Garage Martin;07.11.22.33.44;\n';
  const rows = parseCsv(csv);
  assert.equal(rows.length, 3);
  const c = rowsToContacts(rows);
  assert.equal(c.length, 2);
  assert.equal(c[0].name, 'Dupont, Jean');
  assert.equal(c[0].company, 'Boulangerie "Le Pain"');
  assert.equal(c[0].email, 'jean@x.fr');
  assert.equal(c[1].phone, '07.11.22.33.44');
});

test('CSV sans en-tête : détection des colonnes par contenu', () => {
  const c = rowsToContacts(parseCsv('Boulangerie Dupont,0612345678\nGarage Martin,0711223344'));
  assert.equal(c.length, 2); assert.equal(c[0].phone, '0612345678'); assert.equal(c[0].company, 'Boulangerie Dupont');
});

test('Excel (.xlsx)', async () => {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Prospects');
  ws.addRow(['Société', 'Mobile', 'Ville']); ws.addRow(['Plomberie Durand', '0655443322', 'Lyon']); ws.addRow(['Hôtel Bellevue', '+33 4 72 00 11 22', 'Lyon']);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const c = rowsToContacts(await parseXlsx(buf));
  assert.equal(c.length, 2); assert.equal(c[0].company, 'Plomberie Durand'); assert.equal(c[0].city, 'Lyon');
});

test('texte libre collé dans un message', () => {
  const l = parseFreeText('Boulangerie Dupont 06 12 34 56 78\nGarage Martin - 07.11.22.33.44\nligne sans numéro');
  assert.equal(l.length, 2); assert.equal(l[0].company, 'Boulangerie Dupont'); assert.equal(l[1].company, 'Garage Martin');
});

test('importContacts : dédoublonnage, numéros invalides, DNC respecté, file de campagne', () => {
  const camp = createCampaign({ name: 't', instructions: 'x' });
  const first = importContacts([{ phone: '0612345678', company: 'A' }, { phone: '06 12 34 56 78', company: 'A bis' }, { phone: '12', company: 'bad' }, { phone: '0711223344', company: 'B' }], { campaignId: camp.id });
  assert.equal(first.invalid, 1); assert.equal(first.queued, 2); assert.equal(first.duplicates, 1);
  setDnc(findContactByPhone('0711223344').id, 'test');
  const camp2 = createCampaign({ name: 't2' });
  const second = importContacts([{ phone: '0711223344' }, { phone: '0699887766' }], { campaignId: camp2.id });
  assert.equal(second.dnc, 1); assert.equal(second.queued, 1);
  assert.equal(getContact(findContactByPhone('0612345678').id).company, 'A'); // l'existant n'est pas écrasé
});

test('URL Google Sheets', () => {
  assert.equal(sheetIdFromUrl('https://docs.google.com/spreadsheets/d/1AbC_dEf-1234567890abcdefghijklmnop/edit#gid=0'), '1AbC_dEf-1234567890abcdefghijklmnop');
  assert.equal(sheetIdFromUrl('pas une url'), null);
});
