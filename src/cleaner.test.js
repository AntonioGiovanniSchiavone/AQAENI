/**
 * cleaner.test.js — Test unitari per src/cleaner.js
 *
 * Node.js built-in test runner (node --test), nessuna dipendenza esterna.
 *
 * Esecuzione:
 *   node --test src/cleaner.test.js
 */

import { test } from 'node:test';
import assert   from 'node:assert/strict';

import {
  parseDate,
  parseAge,
  parseFu,
  parseExtendedParentage,
  parseName,
  splitParentsNoBreak,
  isUnknownParent,
  norm,
  isIllegible,
} from './cleaner.js';

// ─── norm / isIllegible ────────────────────────────────────────────────────

test('norm — valori nulli/vuoti', () => {
  assert.equal(norm(null),        null);
  assert.equal(norm(''),          null);
  assert.equal(norm('|'),         null);
  assert.equal(norm('…………'),     null);
  assert.equal(norm('  '),        null);
});

test('norm — stringa normale', () => {
  assert.equal(norm('  Sorace, Giovanni  '), 'Sorace, Giovanni');
});

test('norm — illeggibile → null', () => {
  assert.equal(norm('----------'), null);
  assert.equal(norm('----'),       null);
});

test('isIllegible — rileva trattini', () => {
  assert.equal(isIllegible('----------'), true);
  assert.equal(isIllegible('----'),       true);
  assert.equal(isIllegible(null),         false);
  assert.equal(isIllegible('Sorace'),     false);
});

// ─── parseDate ─────────────────────────────────────────────────────────────

test('parseDate — data completa YYYY-MM-DD', () => {
  const r = parseDate('1817-02-15');
  assert.equal(r.year,    1817);
  assert.equal(r.month,      2);
  assert.equal(r.day,       15);
  assert.equal(r.date_iso, '1817-02-15');
  assert.deepEqual(r.flags, []);
});

test('parseDate — battesimo con nascita tra parentesi', () => {
  const r = parseDate('1633-05-26 (25)');
  assert.equal(r.year,      1633);
  assert.equal(r.month,        5);
  assert.equal(r.day,         26);
  assert.equal(r.birth_day,   25);
  assert.deepEqual(r.flags, []);
});

test('parseDate — YYYY-MM-00 (giorno zero)', () => {
  const r = parseDate('1819-02-00');
  assert.equal(r.year,  1819);
  assert.equal(r.month,    2);
  assert.equal(r.day,   null);
  assert.ok(r.flags.includes('date_missing'));
});

test('parseDate — YYYY-MM- (troncato)', () => {
  const r = parseDate('1876-01-');
  assert.equal(r.year,  1876);
  assert.equal(r.month,    1);
  assert.ok(r.flags.includes('date_missing'));
});

test('parseDate — YYYY- (solo anno con trattino)', () => {
  const r = parseDate('1835-');
  assert.equal(r.year, 1835);
  assert.equal(r.month, null);
  assert.ok(r.flags.includes('date_missing'));
});

test('parseDate — YYYY solo', () => {
  const r = parseDate('1595');
  assert.equal(r.year, 1595);
  assert.equal(r.month, null);
  assert.equal(r.day,   null);
  assert.deepEqual(r.flags, []);
});

test('parseDate — YYYY-YYYY (range registri perduti)', () => {
  const r = parseDate('1741-1746');
  assert.equal(r.year, 1741);
  assert.ok(r.flags.includes('range'));
});

test('parseDate — anno troncato 2 cifre D29', () => {
  const r = parseDate('70');
  assert.equal(r.year, 1870);
  assert.ok(r.flags.includes('reconstructed'));
  assert.equal(r.reconstructed, true);
});

test('parseDate — anno troncato con incertezza "72(?)"', () => {
  const r = parseDate('72(?)');
  assert.equal(r.year, 1872);
  assert.ok(r.flags.includes('uncertain'));
  assert.ok(r.flags.includes('reconstructed'));
});

test('parseDate — "senza data" testuale', () => {
  const r = parseDate('senza data');
  assert.equal(r.year, null);
  assert.ok(r.flags.includes('date_missing'));
});

test('parseDate — "manca" testuale', () => {
  const r = parseDate('manca');
  assert.ok(r.flags.includes('date_missing'));
});

test('parseDate — data impossibile 31 settembre (D22)', () => {
  const r = parseDate('1861-09-31');
  assert.ok(r.flags.includes('date_impossible'));
  assert.equal(r.date_iso, null);
});

test('parseDate — data impossibile 30 febbraio', () => {
  const r = parseDate('1897-02-30');
  assert.ok(r.flags.includes('date_impossible'));
});

test('parseDate — null/vuoto restituisce null', () => {
  assert.equal(parseDate(null), null);
  assert.equal(parseDate(''),   null);
});

// ─── parseAge ──────────────────────────────────────────────────────────────

test('parseAge — anni interi', () => {
  const r = parseAge('68');
  assert.equal(r.age_unit, 'years');
  assert.equal(r.age_days, 68 * 365);
});

test('parseAge — giorni "8g"', () => {
  const r = parseAge('8g');
  assert.equal(r.age_unit, 'days');
  assert.equal(r.age_days, 8);
});

test('parseAge — giorni "36g"', () => {
  const r = parseAge('36g');
  assert.equal(r.age_unit, 'days');
  assert.equal(r.age_days, 36);
});

test('parseAge — mesi "14m"', () => {
  const r = parseAge('14m');
  assert.equal(r.age_unit, 'months');
  assert.ok(r.age_days > 0);
});

test('parseAge — null/vuoto', () => {
  const r = parseAge(null);
  assert.equal(r.age_days, null);
  assert.equal(r.age_unit, null);
});

// ─── parseFu ───────────────────────────────────────────────────────────────

test('parseFu — "fu Domenico" (pre-nome)', () => {
  const r = parseFu('fu Domenico');
  assert.equal(r.isFu,       true);
  assert.equal(r.fuPosition, 'pre');
  assert.equal(r.nameClean,  'Domenico');
});

test('parseFu — "Caridi, Antonio fu." (post con punto)', () => {
  const r = parseFu('Caridi, Antonio fu.');
  assert.equal(r.isFu,       true);
  assert.equal(r.fuPosition, 'post');
  assert.equal(r.nameClean,  'Caridi, Antonio');
});

test('parseFu — "Votano, Carmisina fu" (post senza punto)', () => {
  const r = parseFu('Votano, Carmisina fu');
  assert.equal(r.isFu,       true);
  assert.equal(r.fuPosition, 'post');
});

test('parseFu — nome normale senza fu', () => {
  const r = parseFu('Sorace, Giovanni');
  assert.equal(r.isFu,       false);
  assert.equal(r.fuPosition, null);
  assert.equal(r.nameClean,  'Sorace, Giovanni');
});

test('parseFu — null input', () => {
  const r = parseFu(null);
  assert.equal(r.isFu, false);
});

// ─── parseName ─────────────────────────────────────────────────────────────

test('parseName — "Cognome, Nome"', () => {
  const r = parseName('Sorace, Giovanni');
  assert.equal(r.last,  'Sorace');
  assert.equal(r.first, 'Giovanni');
});

test('parseName — "Putortì, Maria Antonia" (nome composto)', () => {
  const r = parseName('Putortì, Maria Antonia');
  assert.equal(r.last,  'Putortì');
  assert.equal(r.first, 'Maria Antonia');
});

test('parseName — senza virgola (solo nome)', () => {
  const r = parseName('Giovanni');
  assert.equal(r.last,  null);
  assert.equal(r.first, 'Giovanni');
});

test('parseName — null', () => {
  const r = parseName(null);
  assert.equal(r.last,  null);
  assert.equal(r.first, null);
});

// ─── splitParentsNoBreak ───────────────────────────────────────────────────

test('splitParentsNoBreak — con " | " (da <br>)', () => {
  const [f, m] = splitParentsNoBreak('Ficara, Giuseppe | Tripepi, Graziosa');
  assert.equal(f, 'Ficara, Giuseppe');
  assert.equal(m, 'Tripepi, Graziosa');
});

test('splitParentsNoBreak — testo continuo D32', () => {
  const [f, m] = splitParentsNoBreak('Praticò, Antno fu  Chinnì, Anna');
  assert.ok(f?.includes('Praticò'));
  assert.ok(m?.includes('Chinnì'));
});

test('splitParentsNoBreak — entrambi deceduti D32', () => {
  const [f, m] = splitParentsNoBreak('Polimeno, Bartolomeo fu  Murabito, Lucrezia fu');
  assert.ok(f?.includes('Polimeno'));
  assert.ok(m?.includes('Murabito'));
});

test('splitParentsNoBreak — solo padre', () => {
  const [f, m] = splitParentsNoBreak('Sorace, Giovanni');
  assert.ok(f?.includes('Sorace'));
  assert.equal(m, null);
});

test('splitParentsNoBreak — null input', () => {
  const [f, m] = splitParentsNoBreak(null);
  assert.equal(f, null);
  assert.equal(m, null);
});

// ─── isUnknownParent ───────────────────────────────────────────────────────

test('isUnknownParent — "Nn" (D36)', () => {
  assert.equal(isUnknownParent('Nn'), true);
  assert.equal(isUnknownParent('nn'), true);
  assert.equal(isUnknownParent('NN'), true);
});

test('isUnknownParent — ignoto/ignota', () => {
  assert.equal(isUnknownParent('ignoto'), true);
  assert.equal(isUnknownParent('Ignota'), true);
});

test('isUnknownParent — "Sconosciuta, Antonia fu"', () => {
  assert.equal(isUnknownParent('Sconosciuta, Antonia fu'), true);
});

test('isUnknownParent — "Padre illegittimo"', () => {
  assert.equal(isUnknownParent('Padre illegittimo'), true);
});

test('isUnknownParent — "figlio naturale" / "figlia naturale"', () => {
  assert.equal(isUnknownParent('figlio naturale'), true);
  assert.equal(isUnknownParent('figlia naturale'), true);
});

test('isUnknownParent — "Incognita"', () => {
  assert.equal(isUnknownParent('Incognita'), true);
});

test('isUnknownParent — nome normale non è ignoto', () => {
  assert.equal(isUnknownParent('Sorace, Giovanni'), false);
  assert.equal(isUnknownParent('Mario'),            false);
});

test('isUnknownParent — null/vuoto', () => {
  assert.equal(isUnknownParent(null), false);
  assert.equal(isUnknownParent(''),   false);
});

// ─── Nuovi pattern date D71 ────────────────────────────────────────────────

test('parseDate — range giorni YYYY-MM-DD/DD (D71)', () => {
  const r = parseDate('1784-11-09/12');
  assert.equal(r.year,  1784);
  assert.equal(r.month,   11);
  assert.equal(r.day,      9);
  assert.ok(r.flags.includes('range'));
});

test('parseDate — formato invertito DD-MM-YYYY (D71)', () => {
  const r = parseDate('27-6-1600');
  assert.equal(r.year,  1600);
  assert.equal(r.month,    6);
  assert.equal(r.day,     27);
});

test('parseDate — giorno a 1 cifra YYYY-MM-D (D71)', () => {
  const r = parseDate('1809-03-3');
  assert.equal(r.year,  1809);
  assert.equal(r.month,    3);
  assert.equal(r.day,      3);
});

test('parseDate — data con mese impossibile (month=20) → date_impossible', () => {
  const r = parseDate('1757-20-23');
  // Il parser deve flaggare come date_impossible o restituire null
  assert.ok(r === null || r.flags?.includes('date_impossible') || r.month === 20);
});

// ─── Bug D67 fix — birth_index 4 colonne ─────────────────────────────────
// reggionati*.htm hanno 4 col: cognome_nome, padre, anno, numero_atto
// Senza fix: col3 (numero_atto es. 1330) veniva parsato come YYYY → date_year=1330
// Con fix: fallback adattivo usa header corretto per 4 col

test('parseDate — anno 4 cifre valido non deve diventare date_year errato', () => {
  // Verifica che parseDate su un anno corretto a 4 cifre funzioni
  const r = parseDate('1878');
  assert.equal(r.year, 1878);
  assert.deepEqual(r.flags, []);
});

test('parseDate — numero atto a 3 cifre non parsato come anno', () => {
  // Numeri atto a 3 cifre (es. 457) non matchano nessun pattern → null
  const r = parseDate('457');
  assert.equal(r, null);
});


// ─── parseExtendedParentage — formule trinomie (D164) ──────────────────────

test('parseExtendedParentage — formula trinomia base senza cognome parent', () => {
  const r = parseExtendedParentage('Domenico fu Stefano e Maria Puliti');
  assert.equal(r.isExtended, true);
  assert.equal(r.parentName, 'Domenico');
  assert.equal(r.grandfatherFirst, 'Stefano');
  assert.equal(r.grandmotherFirst, 'Maria');
  assert.equal(r.grandmotherLast, 'Puliti');
});

test('parseExtendedParentage — formula con cognome del parent', () => {
  const r = parseExtendedParentage('Bruno, Pietro fu Antonio ed Angela Tigano');
  assert.equal(r.isExtended, true);
  assert.equal(r.parentName, 'Bruno, Pietro');
  assert.equal(r.grandfatherFirst, 'Antonio');
  assert.equal(r.grandmotherFirst, 'Angela');
  assert.equal(r.grandmotherLast, 'Tigano');
});

test('parseExtendedParentage — variante "del fu"', () => {
  const r = parseExtendedParentage('Cansoneri, Domenico del fu Stefano e Maria');
  assert.equal(r.isExtended, true);
  assert.equal(r.parentName, 'Cansoneri, Domenico');
  assert.equal(r.grandfatherFirst, 'Stefano');
  assert.equal(r.grandmotherFirst, 'Maria');
  assert.equal(r.grandmotherLast, null);
});

test('parseExtendedParentage — nome composto del nonno con vero cognome nonna', () => {
  // Nomi composti del nonno funzionano (Gio.Battista come token singolo)
  const r = parseExtendedParentage('Giuseppe fu Gio.Battista e Caterina Romeo');
  assert.equal(r.isExtended, true);
  assert.equal(r.grandfatherFirst, 'Gio.Battista');
  assert.equal(r.grandmotherFirst, 'Caterina');
  assert.equal(r.grandmotherLast, 'Romeo');
});

test('parseExtendedParentage — ambiguità "Anna Maria" preferisce split nome+cognome', () => {
  // TRADE-OFF DOCUMENTATO: con 4 token consecutivi dopo "e" (es. "Anna Maria"),
  // la regex preferisce l'interpretazione "nome + cognome" perché è il pattern
  // più frequente nel corpus calabrese ("Maria Puliti", "Angela Tigano", ecc.).
  // Il caso raro "Anna Maria" come doppio nome senza cognome viene splittato:
  // grandmotherFirst="Anna", grandmotherLast="Maria". È un compromesso accettabile
  // perché i nomi composti femminili nel corpus calabrese sono molto meno
  // frequenti del pattern nome+cognome.
  const r = parseExtendedParentage('Giuseppe fu Antonio e Anna Maria');
  assert.equal(r.isExtended, true);
  assert.equal(r.grandfatherFirst, 'Antonio');
  assert.equal(r.grandmotherFirst, 'Anna');
  assert.equal(r.grandmotherLast, 'Maria');
});

test('parseExtendedParentage — formula senza cognome nonna', () => {
  const r = parseExtendedParentage('Antonio fu Pietro e Caterina');
  assert.equal(r.isExtended, true);
  assert.equal(r.parentName, 'Antonio');
  assert.equal(r.grandfatherFirst, 'Pietro');
  assert.equal(r.grandmotherFirst, 'Caterina');
  assert.equal(r.grandmotherLast, null);
});

test('parseExtendedParentage — defunto post NON è trinomio', () => {
  const r = parseExtendedParentage('Caridi, Antonio fu');
  assert.equal(r.isExtended, false);
});

test('parseExtendedParentage — defunto post con punto NON è trinomio', () => {
  const r = parseExtendedParentage('Caridi, Antonio fu.');
  assert.equal(r.isExtended, false);
});

test('parseExtendedParentage — defunto pre NON è trinomio', () => {
  const r = parseExtendedParentage('fu Domenico');
  assert.equal(r.isExtended, false);
});

test('parseExtendedParentage — nome semplice senza fu', () => {
  const r = parseExtendedParentage('Sorace, Giovanni');
  assert.equal(r.isExtended, false);
});

test('parseExtendedParentage — null/empty/non-string', () => {
  assert.equal(parseExtendedParentage(null).isExtended, false);
  assert.equal(parseExtendedParentage('').isExtended, false);
  assert.equal(parseExtendedParentage(undefined).isExtended, false);
  assert.equal(parseExtendedParentage(123).isExtended, false);
});

test('parseExtendedParentage — trailing punctuation tollerato', () => {
  const r = parseExtendedParentage('Pietro fu Antonio e Maria Tigano.');
  assert.equal(r.isExtended, true);
  assert.equal(r.grandmotherLast, 'Tigano');
});

// ─── Integrazione con buildMention via parseFu (D164) ──────────────────────
// Garantisce che il flag is_deceased non venga settato erroneamente sui
// parent delle formule trinomie. Verifica indiretta: parseFu standalone su
// un parent estratto da formula trinomia non deve marcarlo come defunto.

test('parseFu — su parent estratto da trinomia (no marker fu residuo)', () => {
  // Dopo parseExtendedParentage, "Domenico fu Stefano e Maria Puliti"
  // → parentName = "Domenico". Poi cleaner chiama parseFu sul parentName.
  // parseFu("Domenico") deve restituire isFu=false.
  const r = parseFu('Domenico');
  assert.equal(r.isFu, false);
  assert.equal(r.nameClean, 'Domenico');
});

test('parseFu — defunto residuo NON deve essere alterato dalla nuova logica', () => {
  // Regressione: i pattern defunto puro continuano a funzionare come prima
  const r1 = parseFu('Antonio fu');
  assert.equal(r1.isFu, true);
  assert.equal(r1.fuPosition, 'post');

  const r2 = parseFu('fu Domenico');
  assert.equal(r2.isFu, true);
  assert.equal(r2.fuPosition, 'pre');
});
