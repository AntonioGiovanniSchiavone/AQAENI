/**
 * build-family-units.js — Post-ER: costruisce le unità familiari
 *
 * Per ogni battesimo con padre e madre già risolti come gold_person,
 * crea (o recupera) la family_unit corrispondente e collega il figlio.
 *
 * Prerequisito: resolver v2c già eseguito.
 *
 * Uso:
 *   node src/build-family-units.js
 *   node src/build-family-units.js --dry-run
 *   node src/build-family-units.js --limit 10000
 *
 * Decisioni: D123 (family_unit), D165 (gender check)
 *
 * D165 — Validazione gender:
 *   Il bug ricorrente "Lucrezia Cotroneo come PADRE" deriva dal fatto che
 *   build-family-units assegnava i ruoli puramente in base al role della
 *   mention nell'atto, senza verificare che il gold_person inferito fosse
 *   coerente di genere. Con V016 + resolver v2g, ogni gold_person ha un
 *   campo gender inferito. Questo modulo ora:
 *   1. carica gender di father_pm e mother_pm dal gold_person
 *   2. se entrambi sono noti e invertiti (father=female AND mother=male),
 *      la coppia viene saltata: è quasi certamente un over-merge del resolver
 *   3. salva un flag gender_consistent sulla family_unit per le metriche
 */

import 'dotenv/config';
import pg from 'pg';

const { Pool } = pg;
export const BUILD_VERSION = 'v2'; // D165: gender validation

const pool = new Pool({
  connectionString: process.env.DATABASE_URL ||
    'postgresql://genealogia_user:genealogia_pass@localhost:5433/genealogia',
});

const args    = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const LIMIT   = (() => { const i = args.indexOf('--limit'); return i >= 0 ? parseInt(args[i+1]) : null; })();
const BATCH   = 1000;

function formatTs(d) { return d.toISOString().replace('T',' ').slice(0,19); }
function formatEta(s) {
  if (!s || s < 0) return '?';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s/60)}m${s%60}s`;
  return `${Math.floor(s/3600)}h${Math.floor((s%3600)/60)}m`;
}

async function run() {
  const RUN_START = new Date();
  console.log(`\n[family] ${BUILD_VERSION} — Costruzione unità familiari`);
  console.log(`[family] Avvio: ${formatTs(RUN_START)}`);
  if (DRY_RUN) console.log('[family] DRY-RUN: nessuna scrittura');
  if (LIMIT)   console.log(`[family] Limite: ${LIMIT} battesimi`);

  const client = await pool.connect();
  try {
    // Conta battesimi con genitori risolti
    const { rows: countRows } = await client.query(`
      SELECT COUNT(DISTINCT child.id) AS n
      FROM clean.clean_person_mention child
      JOIN clean.clean_act ca ON ca.id = child.act_id
      JOIN clean.clean_person_mention father_pm
        ON father_pm.act_id = child.act_id AND father_pm.role = 'father'
        AND father_pm.gold_person_id IS NOT NULL
      JOIN clean.clean_person_mention mother_pm
        ON mother_pm.act_id = child.act_id AND mother_pm.role = 'mother'
        AND mother_pm.gold_person_id IS NOT NULL
      WHERE child.role IN ('baptized', 'subject')
        AND child.gold_person_id IS NOT NULL
        AND ca.act_type IN ('baptism', 'birth_index')
    `);
    const total = parseInt(countRows[0].n);
    console.log(`[family] ${total.toLocaleString()} battesimi con genitori risolti`);

    if (total === 0) {
      console.log('[family] Nessun battesimo con genitori risolti — eseguire prima il resolver v2c.');
      return;
    }

    // Carica tutti i battesimi
    // D165: include il gender di father e mother dal gold_person per la
    // validazione coerenza ruoli (vedi header).
    const { rows: baptisms } = await client.query(`
      SELECT DISTINCT
        child.gold_person_id     AS child_gold_id,
        father_pm.gold_person_id AS father_gold_id,
        mother_pm.gold_person_id AS mother_gold_id,
        gp_father.gender         AS father_gender,
        gp_mother.gender         AS mother_gender,
        ca.date_year,
        -- locality_id: cerca in geo_place il luogo normalizzato dell'atto
        -- Rappresenta la residenza familiare più probabile
        gp.id AS locality_id
      FROM clean.clean_person_mention child
      JOIN clean.clean_act ca ON ca.id = child.act_id
      JOIN raw.raw_source rs ON rs.id = ca.raw_source_id
      LEFT JOIN clean.geo_place gp
        ON gp.name = COALESCE(ca.locality_normalized, rs.locality_raw)
      JOIN clean.clean_person_mention father_pm
        ON father_pm.act_id = child.act_id AND father_pm.role = 'father'
        AND father_pm.gold_person_id IS NOT NULL
      JOIN clean.clean_person_mention mother_pm
        ON mother_pm.act_id = child.act_id AND mother_pm.role = 'mother'
        AND mother_pm.gold_person_id IS NOT NULL
      JOIN gold.gold_person gp_father ON gp_father.id = father_pm.gold_person_id
      JOIN gold.gold_person gp_mother ON gp_mother.id = mother_pm.gold_person_id
      WHERE child.role IN ('baptized', 'subject')
        AND child.gold_person_id IS NOT NULL
        AND ca.act_type IN ('baptism', 'birth_index')
      ORDER BY child.gold_person_id
      ${LIMIT ? `LIMIT ${LIMIT}` : ''}
    `, []);

    console.log(`[family] ${baptisms.length.toLocaleString()} righe caricate`);

    // D165: helper di validazione gender
    function computeGenderConsistency(fatherGender, motherGender) {
      if (fatherGender === 'unknown' || motherGender === 'unknown') return null;
      if (fatherGender === null || motherGender === null) return null;
      return fatherGender === 'male' && motherGender === 'female';
    }

    let familiesCreated = 0, familiesReused = 0, linksCreated = 0;
    let genderInverted = 0;       // D165: coppie scartate per ruoli invertiti
    let genderInconsistent = 0;   // D165: family_unit con gender_consistent=FALSE
    const startTime = Date.now();
    const familyCache = new Map();

    for (let i = 0; i < baptisms.length; i += BATCH) {
      const batchItems = baptisms.slice(i, i + BATCH);

      if (!DRY_RUN) {
        await client.query('BEGIN');
        try {
          for (const b of batchItems) {
            // D165: skip coppie con ruoli chiaramente invertiti.
            // Sono bug del resolver: gold_person classificato male è stato
            // etichettato come "father" nella mention, e viceversa.
            // Il dato è inutilizzabile per costruire una family_unit valida.
            if (b.father_gender === 'female' && b.mother_gender === 'male') {
              genderInverted++;
              continue;
            }

            const genderConsistent = computeGenderConsistency(b.father_gender, b.mother_gender);
            if (genderConsistent === false) genderInconsistent++;

            const cacheKey = `${b.father_gold_id}_${b.mother_gold_id}`;
            let familyId = familyCache.get(cacheKey);

            if (!familyId) {
              const { rows: existing } = await client.query(
                `SELECT id FROM gold.family_unit
                 WHERE father_person_id = $1 AND mother_person_id = $2`,
                [b.father_gold_id, b.mother_gold_id]
              );
              if (existing.length > 0) {
                familyId = existing[0].id;
                familiesReused++;
              } else {
                const { rows: created } = await client.query(`
                  INSERT INTO gold.family_unit
                    (father_person_id, mother_person_id, locality_id,
                     start_year, end_year, children_count,
                     gender_consistent, resolver_version)
                  VALUES ($1, $2, $3, $4, $4, 0, $5, 'v2g')
                  RETURNING id`,
                  [b.father_gold_id, b.mother_gold_id, b.locality_id,
                   b.date_year, genderConsistent]
                );
                familyId = created[0].id;
                familiesCreated++;
              }
              familyCache.set(cacheKey, familyId);
            }

            await client.query(`
              UPDATE gold.family_unit
              SET start_year     = LEAST(start_year, $2),
                  end_year       = GREATEST(end_year, $2),
                  children_count = children_count + 1
              WHERE id = $1`, [familyId, b.date_year]);

            for (const [pid, role] of [
              [b.father_gold_id, 'father'],
              [b.mother_gold_id, 'mother'],
              [b.child_gold_id,  'child'],
            ]) {
              await client.query(`
                INSERT INTO gold.person_family_link (person_id, family_id, role)
                VALUES ($1, $2, $3)
                ON CONFLICT (person_id, family_id, role) DO NOTHING`,
                [pid, familyId, role]
              );
            }
            linksCreated++;
          }
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          console.error(`\n[family] ERRORE batch ${i}: ${err.message}`);
        }
      } else {
        for (const b of batchItems) {
          // D165: stessa logica di skip anche in dry-run per stime accurate
          if (b.father_gender === 'female' && b.mother_gender === 'male') {
            genderInverted++;
            continue;
          }
          const genderConsistent = computeGenderConsistency(b.father_gender, b.mother_gender);
          if (genderConsistent === false) genderInconsistent++;
          const k = `${b.father_gold_id}_${b.mother_gold_id}`;
          if (!familyCache.has(k)) { familyCache.set(k, true); familiesCreated++; }
          else familiesReused++;
          linksCreated++;
        }
      }

      const processed = Math.min(i + BATCH, baptisms.length);
      const elapsed = (Date.now() - startTime) / 1000;
      const rate = processed / elapsed;
      const etaSec = rate > 0 ? Math.round((baptisms.length - processed) / rate) : null;
      const pct = (processed / baptisms.length * 100).toFixed(1);
      const bar = '█'.repeat(Math.round(processed / baptisms.length * 20)).padEnd(20, '░');
      process.stdout.write(
        `\r[family] [${bar}] ${pct}% (${processed.toLocaleString()}/${baptisms.length.toLocaleString()})` +
        ` — new: ${familiesCreated.toLocaleString()} reused: ${familiesReused.toLocaleString()}` +
        ` — ${formatEta(Math.round(elapsed))}`
      );
    }

    process.stdout.write('\n');
    const duration = ((Date.now() - RUN_START) / 1000).toFixed(1);
    console.log(`\n[family] Completato in ${duration}s:`);
    console.log(`  Family units create:           ${familiesCreated.toLocaleString()}`);
    console.log(`  Family units riutilizzate:     ${familiesReused.toLocaleString()}`);
    console.log(`  Link persona-famiglia:         ${linksCreated.toLocaleString()}`);
    console.log(`  D165 — Coppie skippate (gender invertito):  ${genderInverted.toLocaleString()}`);
    console.log(`  D165 — Family inconsistenti (gender_unknown su uno dei due): ${genderInconsistent.toLocaleString()}`);

    if (!DRY_RUN) {
      const { rows: stats } = await client.query(`
        SELECT COUNT(*) AS total, ROUND(AVG(children_count),1) AS avg_ch,
               MAX(children_count) AS max_ch,
               COUNT(*) FILTER (WHERE children_count >= 5) AS big,
               COUNT(*) FILTER (WHERE gender_consistent = TRUE) AS gender_ok,
               COUNT(*) FILTER (WHERE gender_consistent = FALSE) AS gender_bad,
               COUNT(*) FILTER (WHERE gender_consistent IS NULL) AS gender_unknown
        FROM gold.family_unit`);
      const s = stats[0];
      console.log(`\n[family] Statistiche family_unit:`);
      console.log(`  Totale famiglie:           ${parseInt(s.total).toLocaleString()}`);
      console.log(`  Figli medi:                ${s.avg_ch}`);
      console.log(`  Max figli:                 ${s.max_ch}`);
      console.log(`  Famiglie ≥5 figli:         ${parseInt(s.big).toLocaleString()}`);
      console.log(`  D165 — gender consistent:  ${parseInt(s.gender_ok).toLocaleString()}`);
      console.log(`  D165 — gender bad:         ${parseInt(s.gender_bad).toLocaleString()}`);
      console.log(`  D165 — gender unknown:     ${parseInt(s.gender_unknown).toLocaleString()}`);
    }

  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(err => {
  console.error('[family] ERRORE FATALE:', err);
  process.exit(1);
});
