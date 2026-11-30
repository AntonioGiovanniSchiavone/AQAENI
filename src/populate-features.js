/**
 * populate-features.js — Fase Gold 0
 * Calcola e salva le feature ER in clean_person_mention:
 *   - name_last_soundex
 *   - name_last_metaphone
 *   - birth_year_estimated, birth_year_min, birth_year_max
 *
 * Uso:
 *   node src/populate-features.js
 *   node src/populate-features.js --dry-run
 *   node src/populate-features.js --limit 10000
 */

import 'dotenv/config';
import pg from 'pg';

const { Pool } = pg;

export const FEATURES_VERSION = 'v2'; // D133: COALESCE year_start + processa anche birth_year_estimated IS NULL
// D135: age_days reale per groom/bride (da matrimoni civili) usato invece dell'offset fisso

const pool = new Pool({
  connectionString: process.env.DATABASE_URL ||
    'postgresql://genealogia_user:genealogia_pass@localhost:5433/genealogia',
});

const args     = process.argv.slice(2);
const DRY_RUN  = args.includes('--dry-run');
const LIMIT    = (() => { const i = args.indexOf('--limit'); return i >= 0 ? parseInt(args[i+1]) : null; })();
const BATCH    = 5000;

// ─── Soundex italiano ─────────────────────────────────────────────────────
// Adattato per consonanti italiane: C/G/J/K/Q/S/X/Z → 2, B/F/P/V → 1, ecc.

const SOUNDEX_MAP = {
  'B': '1', 'F': '1', 'P': '1', 'V': '1',
  'C': '2', 'G': '2', 'J': '2', 'K': '2', 'Q': '2', 'S': '2', 'X': '2', 'Z': '2',
  'D': '3', 'T': '3',
  'L': '4',
  'M': '5', 'N': '5',
  'R': '6',
};

export function soundexIT(s) {
  if (!s) return null;
  // Normalizza: rimuovi accenti, uppercase, solo lettere
  const norm = s.toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z]/g, '');
  if (!norm) return null;

  let code = norm[0];
  let prev = SOUNDEX_MAP[norm[0]] ?? '0';

  for (let i = 1; i < norm.length && code.length < 4; i++) {
    const ch = norm[i];
    // Salta vocali (H, W, Y trattati come vocali)
    if ('AEIOUYHW'.includes(ch)) { prev = '0'; continue; }
    const digit = SOUNDEX_MAP[ch] ?? '0';
    if (digit !== '0' && digit !== prev) code += digit;
    prev = digit;
  }
  return code.padEnd(4, '0');
}

// ─── Metaphone italiano semplificato ──────────────────────────────────────
// Non è lo standard americano — adattato per fonemi italiani/calabresi

export function metaphoneIT(s) {
  if (!s) return null;
  let w = s.toUpperCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z]/g, '');
  if (!w) return null;

  // Sostituzioni fonetiche italiane
  w = w
    .replace(/SCH/g, 'SK')
    .replace(/SC([EI])/g, 'SH$1')
    .replace(/GH/g, 'K')
    .replace(/GL([I])/g, 'LY')
    .replace(/GN/g, 'NY')
    .replace(/QU/g, 'KW')
    .replace(/PH/g, 'F')
    .replace(/TZ/g, 'TS')
    .replace(/Z/g, 'TS')
    .replace(/X/g, 'KS')
    .replace(/CI([AEO])/g, 'CH$1')
    .replace(/CE/g, 'CHE')
    .replace(/GI([AEO])/g, 'J$1');

  // Rimuovi doppie
  let result = '';
  for (let i = 0; i < w.length; i++) {
    if (i > 0 && w[i] === w[i-1]) continue;
    // Rimuovi vocali non iniziali
    if (i > 0 && 'AEIOU'.includes(w[i])) continue;
    result += w[i];
  }

  return result.slice(0, 6) || null; // max 6 caratteri
}

// ─── Stima anno nascita per ruolo ─────────────────────────────────────────
// Offset basati su statistiche demografiche corpus calabrese 1600-1900

const BIRTH_YEAR_OFFSETS = {
  // [offset_stimato, margine_min, margine_max]
  'baptized':         [  0,   0,   2],  // data battesimo ≈ data nascita
  'confirmed':        [-10, -14,  -7],  // cresima tra 7-14 anni
  'groom':            [-25, -35, -18],  // sposo tipicamente 18-35 anni
  'bride':            [-22, -30, -15],  // sposa tipicamente 15-30 anni
  'subject':          [  0,  -5,   5],  // soggetto generico
  'father':           [-32, -50, -18],  // padre 18-50 anni più vecchio del figlio
  'mother':           [-28, -45, -15],  // madre 15-45 anni più vecchia del figlio
  'spouse':           [-40, -60, -20],  // coniuge del defunto
  'deceased':         [  0,   0,   0],  // usare age_days se disponibile
  'godfather':        [-35, -50, -20],
  'godmother':        [-30, -45, -15],
  'witness':          [-30, -50, -18],
  'inhabitant':       [-30, -60,   0],  // stato famiglia: range ampio
  'deceased_relative':[-40, -70, -10],
  'tenant':           [-35, -55, -18],
  'cleric':           [-40, -60, -25],
};

export function estimateBirthYear(role, dateYear, ageDays) {
  if (!dateYear) return { est: null, min: null, max: null };

  // Caso speciale: defunto con età nota
  if (role === 'deceased' && ageDays && ageDays > 0) {
    const ageYears = Math.round(ageDays / 365.25);
    const est = dateYear - ageYears;
    return { est, min: est - 2, max: est + 2 };
  }

  // D135: groom/bride con età reale dai matrimoni civili (variante 10 col)
  // age_days ora popolato dal cleaner v4 — usa età reale invece dell'offset fisso.
  // Margine ±3 anni per trascrizioni imprecise dell'età nei registri.
  if ((role === 'groom' || role === 'bride') && ageDays && ageDays > 365) {
    const ageYears = Math.round(ageDays / 365.25);
    const est = dateYear - ageYears;
    return { est, min: est - 3, max: est + 3 };
  }

  const config = BIRTH_YEAR_OFFSETS[role] ?? [-30, -60, 0];
  const [offset, marginMin, marginMax] = config;
  return {
    est: dateYear + offset,
    min: dateYear + marginMin,
    max: dateYear + marginMax,
  };
}

// ─── Main ─────────────────────────────────────────────────────────────────

function formatEta(seconds) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds/60)}m${seconds%60}s`;
  return `${Math.floor(seconds/3600)}h${Math.floor((seconds%3600)/60)}m`;
}

function formatTs(d) {
  return d.toISOString().replace('T',' ').slice(0,19);
}

async function run() {
  const RUN_START = new Date();
  console.log(`\n[features] ${FEATURES_VERSION} — Calcolo feature ER per entity resolution`);
  console.log(`[features] Avvio: ${formatTs(RUN_START)}`);
  if (DRY_RUN) console.log('[features] DRY-RUN: nessuna scrittura');
  if (LIMIT)   console.log(`[features] Limite: ${LIMIT} menzioni`);

  const client = await pool.connect();
  try {
    // Conta menzioni da processare:
    // - senza soundex (nuove dal cleaner)
    // - con soundex ma birth_year_estimated NULL (D133: fix stabile)
    const { rows: countRows } = await client.query(`
      SELECT COUNT(*) FROM clean.clean_person_mention
      WHERE name_last IS NOT NULL
        AND (name_last_soundex IS NULL
             OR birth_year_estimated IS NULL
             OR (role IN ('groom','bride') AND age_days IS NOT NULL))
        ${LIMIT ? `LIMIT ${LIMIT}` : ''}
    `);
    const total = parseInt(countRows[0].count);
    console.log(`[features] ${total.toLocaleString()} menzioni da processare`);

    let processed = 0;
    const startTime = Date.now();

    // Fix D73: carica tutti gli ID pendenti prima di iniziare.
    // Fix D133: include anche menzioni con soundex già popolato ma
    // birth_year_estimated NULL — fix stabile che sopravvive ai re-run.
    const { rows: idRows } = await client.query(`
      SELECT pm.id
      FROM clean.clean_person_mention pm
      WHERE pm.name_last IS NOT NULL
        AND (pm.name_last_soundex IS NULL
             OR pm.birth_year_estimated IS NULL
             OR (pm.role IN ('groom','bride') AND pm.age_days IS NOT NULL))
      ORDER BY pm.id
      ${LIMIT ? `LIMIT ${LIMIT}` : ''}
    `);
    const allIds = idRows.map(r => r.id);
    console.log(`[features] ${allIds.length.toLocaleString()} ID caricati — avvio elaborazione`);

    for (let batchStart = 0; batchStart < allIds.length; batchStart += BATCH) {
      const batchIds = allIds.slice(batchStart, batchStart + BATCH);
      // D133: COALESCE(date_year, year_start) come anno base — riduce blocchi _unknown
      const { rows } = await client.query(`
        SELECT pm.id, pm.name_last, pm.role, pm.age_days,
               COALESCE(ca.date_year, rs.year_start) AS date_year
        FROM clean.clean_person_mention pm
        JOIN clean.clean_act ca ON ca.id = pm.act_id
        JOIN raw.raw_source rs ON rs.id = ca.raw_source_id
        WHERE pm.id = ANY($1::BIGINT[])
        ORDER BY pm.id
      `, [batchIds]);

      if (rows.length === 0) break;

      // Calcola feature per ogni menzione
      const updates = rows.map(row => {
        const soundex = soundexIT(row.name_last);
        const metaphone = metaphoneIT(row.name_last);
        const { est, min, max } = estimateBirthYear(
          row.role, row.date_year, row.age_days
        );
        return { id: row.id, soundex, metaphone, est, min, max };
      });

      if (!DRY_RUN) {
        // Batch UPDATE con unnest per efficienza
        await client.query(`
          UPDATE clean.clean_person_mention pm
          SET
            name_last_soundex    = u.soundex,
            name_last_metaphone  = u.metaphone,
            birth_year_estimated = u.est::SMALLINT,
            birth_year_min       = u.min::SMALLINT,
            birth_year_max       = u.max::SMALLINT
          FROM unnest($1::BIGINT[], $2::TEXT[], $3::TEXT[],
                      $4::SMALLINT[], $5::SMALLINT[], $6::SMALLINT[])
            AS u(id, soundex, metaphone, est, min, max)
          WHERE pm.id = u.id
        `, [
          updates.map(u => u.id),
          updates.map(u => u.soundex),
          updates.map(u => u.metaphone),
          updates.map(u => u.est),
          updates.map(u => u.min),
          updates.map(u => u.max),
        ]);
      }

      processed += rows.length;

      // Progress bar con ETA
      const elapsed = (Date.now() - startTime) / 1000;
      const rate = processed / elapsed;
      const remaining = total - processed;
      const etaSec = rate > 0 ? Math.round(remaining / rate) : null;
      const eta = etaSec ? formatEta(etaSec) : '?';
      const pct = ((processed / total) * 100).toFixed(1);
      const bar = '█'.repeat(Math.round(processed / total * 20)).padEnd(20, '░');

      process.stdout.write(
        `\r[features] ${FEATURES_VERSION} [${bar}] ${pct}% ` +
        `(${processed.toLocaleString()}/${total.toLocaleString()}) ` +
        `— ${Math.round(rate)}/s — trascorso: ${formatEta(Math.round(elapsed))} — ETA: ${eta}`
      );

    }

    process.stdout.write('\n');
    const duration = ((Date.now() - RUN_START) / 1000).toFixed(1);
    console.log(`[features] Completato: ${processed.toLocaleString()} menzioni processate`);
    console.log(`[features] Fine: ${formatTs(new Date())} — durata: ${duration}s`);
    console.log(`[features] D135: birth_year stimato da età reale per groom/bride con age_days popolato`);

    // Verifica distribuzione Soundex (top 10 chiavi)
    if (!DRY_RUN) {
      const { rows: distRows } = await client.query(`
        SELECT name_last_soundex, COUNT(*) as cnt
        FROM clean.clean_person_mention
        WHERE name_last_soundex IS NOT NULL
        GROUP BY name_last_soundex
        ORDER BY cnt DESC
        LIMIT 10
      `);
      console.log('\n[features] Top 10 chiavi Soundex (dimensione blocchi):');
      for (const r of distRows) {
        console.log(`  ${r.name_last_soundex}: ${r.cnt} menzioni`);
      }
    }

  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(err => {
  console.error('[features] ERRORE FATALE:', err);
  process.exit(1);
});
