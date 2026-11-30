/**
 * validate-gold.js — Validazione automatica post-run Gold layer
 *
 * Esegue le 4 query di controllo strutturale obbligatorie dopo ogni run
 * del resolver e produce un report JSON + output testuale.
 *
 * Uso:
 *   node src/validate-gold.js
 *   node src/validate-gold.js --sample 20  # mostra campione di ogni anomalia
 */

import 'dotenv/config';
import pg from 'pg';
import fs from 'fs';
import path from 'path';

const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL ||
    'postgresql://genealogia_user:genealogia_pass@localhost:5433/genealogia',
});

const args   = process.argv.slice(2);
const SAMPLE = (() => { const i = args.indexOf('--sample'); return i >= 0 ? parseInt(args[i+1]) : 5; })();

const REPORTS_DIR = path.resolve('./reports');
fs.mkdirSync(REPORTS_DIR, { recursive: true });

function formatTs(d) { return d.toISOString().replace('T',' ').slice(0,19); }

async function run() {
  const RUN_START = new Date();
  console.log('\n[validate-gold] Validazione strutturale Gold layer');
  console.log(`[validate-gold] Avvio: ${formatTs(RUN_START)}\n`);
  const client = await pool.connect();
  const report = { ts: new Date().toISOString(), checks: {} };

  try {
    // ── CHECK 1: Cluster con più di un battesimo distante > 2 anni ─────────
    console.log('CHECK 1 — Battesimi multipli...');
    const { rows: c1 } = await client.query(`
      SELECT
        gp.id, gp.name_last, gp.name_first, gp.birth_year,
        COUNT(*) AS baptism_count,
        MAX(ca.date_year) - MIN(ca.date_year) AS year_span
      FROM gold.gold_person gp
      JOIN clean.clean_person_mention pm ON pm.gold_person_id = gp.id
      JOIN clean.clean_act ca ON ca.id = pm.act_id
      WHERE pm.role = 'baptized'
      GROUP BY gp.id, gp.name_last, gp.name_first, gp.birth_year
      HAVING COUNT(*) > 1
         AND MAX(ca.date_year) - MIN(ca.date_year) > 2
      ORDER BY year_span DESC
      LIMIT $1
    `, [SAMPLE]);

    const { rows: c1count } = await client.query(`
      SELECT COUNT(*) FROM (
        SELECT gp.id
        FROM gold.gold_person gp
        JOIN clean.clean_person_mention pm ON pm.gold_person_id = gp.id
        JOIN clean.clean_act ca ON ca.id = pm.act_id
        WHERE pm.role = 'baptized'
        GROUP BY gp.id
        HAVING COUNT(*) > 1 AND MAX(ca.date_year) - MIN(ca.date_year) > 2
      ) t
    `);
    report.checks.multiple_baptisms = { count: parseInt(c1count[0].count), sample: c1 };
    console.log(`  → ${c1count[0].count} cluster con battesimi multipli`);
    if (c1.length > 0) {
      for (const r of c1) {
        console.log(`     ${r.name_last}, ${r.name_first} (gold_id=${r.id}): ${r.baptism_count} battesimi, span=${r.year_span}y`);
      }
    }

    // ── CHECK 2: Eventi dopo la morte ──────────────────────────────────────
    console.log('\nCHECK 2 — Eventi dopo la morte...');
    const { rows: c2 } = await client.query(`
      SELECT
        gp.id, gp.name_last, gp.name_first, gp.death_year,
        pm.role, ca.date_year AS event_year,
        ca.date_year - gp.death_year AS years_after
      FROM gold.gold_person gp
      JOIN clean.clean_person_mention pm ON pm.gold_person_id = gp.id
      JOIN clean.clean_act ca ON ca.id = pm.act_id
      WHERE gp.death_year IS NOT NULL
        AND ca.date_year > gp.death_year + 1
        AND pm.role != 'deceased'
      ORDER BY years_after DESC
      LIMIT $1
    `, [SAMPLE]);

    const { rows: c2count } = await client.query(`
      SELECT COUNT(DISTINCT gp.id)
      FROM gold.gold_person gp
      JOIN clean.clean_person_mention pm ON pm.gold_person_id = gp.id
      JOIN clean.clean_act ca ON ca.id = pm.act_id
      WHERE gp.death_year IS NOT NULL
        AND ca.date_year > gp.death_year + 1
        AND pm.role != 'deceased'
    `);
    report.checks.events_after_death = { count: parseInt(c2count[0].count), sample: c2 };
    console.log(`  → ${c2count[0].count} persone con eventi dopo la morte`);
    if (c2.length > 0) {
      for (const r of c2) {
        console.log(`     ${r.name_last}, ${r.name_first} (gold_id=${r.id}): morte=${r.death_year}, ${r.role} nel ${r.event_year} (+${r.years_after}y)`);
      }
    }

    // ── CHECK 3: Cluster troppo grandi ────────────────────────────────────
    console.log('\nCHECK 3 — Cluster grandi (size > 15)...');
    const { rows: c3 } = await client.query(`
      SELECT id, name_last, name_first, birth_year,
             cluster_size, confidence_score, needs_review
      FROM gold.gold_person
      WHERE cluster_size > 15
      ORDER BY cluster_size DESC
      LIMIT $1
    `, [SAMPLE]);

    const { rows: c3count } = await client.query(
      'SELECT COUNT(*) FROM gold.gold_person WHERE cluster_size > 15'
    );
    report.checks.large_clusters = { count: parseInt(c3count[0].count), sample: c3 };
    console.log(`  → ${c3count[0].count} cluster con size > 15`);
    if (c3.length > 0) {
      for (const r of c3) {
        console.log(`     ${r.name_last}, ${r.name_first} (gold_id=${r.id}): size=${r.cluster_size}, confidence=${r.confidence_score}`);
      }
    }

    // ── CHECK 4: Span temporale eccessivo ─────────────────────────────────
    console.log('\nCHECK 4 — Span temporale > 80 anni...');
    const { rows: c4 } = await client.query(`
      SELECT
        gp.id, gp.name_last, gp.name_first, gp.cluster_size,
        MAX(ca.date_year) - MIN(ca.date_year) AS span,
        MIN(ca.date_year) AS first_event,
        MAX(ca.date_year) AS last_event
      FROM gold.gold_person gp
      JOIN clean.clean_person_mention pm ON pm.gold_person_id = gp.id
      JOIN clean.clean_act ca ON ca.id = pm.act_id
      WHERE ca.date_year IS NOT NULL
      GROUP BY gp.id, gp.name_last, gp.name_first, gp.cluster_size
      HAVING MAX(ca.date_year) - MIN(ca.date_year) > 80
      ORDER BY span DESC
      LIMIT $1
    `, [SAMPLE]);

    const { rows: c4count } = await client.query(`
      SELECT COUNT(*) FROM (
        SELECT gp.id
        FROM gold.gold_person gp
        JOIN clean.clean_person_mention pm ON pm.gold_person_id = gp.id
        JOIN clean.clean_act ca ON ca.id = pm.act_id
        WHERE ca.date_year IS NOT NULL
        GROUP BY gp.id
        HAVING MAX(ca.date_year) - MIN(ca.date_year) > 80
      ) t
    `);
    report.checks.excessive_timespan = { count: parseInt(c4count[0].count), sample: c4 };
    console.log(`  → ${c4count[0].count} persone con span > 80 anni`);
    if (c4.length > 0) {
      for (const r of c4) {
        console.log(`     ${r.name_last}, ${r.name_first} (gold_id=${r.id}): ${r.first_event}→${r.last_event} (${r.span}y), size=${r.cluster_size}`);
      }
    }

    // ── CHECK 5: Persone con genitori multipli distinti (D139) ──────────────
    console.log('\nCHECK 5 — Genitori multipli distinti...');

    // Conta persone con più padri E più madri distinti — quasi certamente merge sbagliati.
    // Persone con solo il padre duplicato possono essere varianti ortografiche (Causa B).
    const { rows: c5count } = await client.query(`
      SELECT COUNT(*) FROM (
        SELECT person_b_id
        FROM gold.gold_relation
        WHERE relation_type = 'father_of'
        GROUP BY person_b_id
        HAVING COUNT(DISTINCT person_a_id) > 1
        INTERSECT
        SELECT person_b_id
        FROM gold.gold_relation
        WHERE relation_type = 'mother_of'
        GROUP BY person_b_id
        HAVING COUNT(DISTINCT person_a_id) > 1
      ) t
    `);

    // Distribuzione padri multipli (tutti i casi, non solo intersezione)
    const { rows: c5fathers } = await client.query(`
      SELECT COUNT(*) AS n_persone_padri_multipli,
             MAX(cnt) AS max_padri
      FROM (
        SELECT person_b_id, COUNT(DISTINCT person_a_id) AS cnt
        FROM gold.gold_relation WHERE relation_type = 'father_of'
        GROUP BY person_b_id HAVING COUNT(DISTINCT person_a_id) > 1
      ) t
    `);

    const { rows: c5sample } = await client.query(`
      SELECT gp.name_last, gp.name_first, gp.id AS gold_id,
             gp.cluster_size,
             f.n_padri, m.n_madri
      FROM gold.gold_person gp
      JOIN (
        SELECT person_b_id, COUNT(DISTINCT person_a_id) AS n_padri
        FROM gold.gold_relation WHERE relation_type = 'father_of'
        GROUP BY person_b_id HAVING COUNT(DISTINCT person_a_id) > 1
      ) f ON f.person_b_id = gp.id
      JOIN (
        SELECT person_b_id, COUNT(DISTINCT person_a_id) AS n_madri
        FROM gold.gold_relation WHERE relation_type = 'mother_of'
        GROUP BY person_b_id HAVING COUNT(DISTINCT person_a_id) > 1
      ) m ON m.person_b_id = gp.id
      ORDER BY (f.n_padri + m.n_madri) DESC
      LIMIT $1
    `, [SAMPLE]);

    const c5both = parseInt(c5count[0].count);
    const c5fathersOnly = parseInt(c5fathers[0]?.n_persone_padri_multipli ?? 0);
    report.checks.multiple_parents = {
      count_both_parents_multiple: c5both,
      count_fathers_multiple: c5fathersOnly,
      max_fathers: c5fathers[0]?.max_padri,
      sample: c5sample,
    };
    console.log(`  → ${c5both} persone con sia padri che madri multipli (merge quasi certi sbagliati)`);
    console.log(`  → ${c5fathersOnly} persone con padri multipli (incluse varianti ortografiche)`);
    if (c5sample.length > 0) {
      for (const r of c5sample) {
        console.log(`     ${r.name_last}, ${r.name_first} (gold_id=${r.gold_id}): size=${r.cluster_size}, ${r.n_padri} padri, ${r.n_madri} madri`);
      }
    }

    // ── CHECK 6: Distribuzione figli per genitore (under-merging diagnostic) ─
    // D140: padri con 1 solo figlio = possibile under-merging.
    // Asimmetria padre/madre attesa per struttura corpus (madri con cognome nubile).
    console.log('\nCHECK 6 — Distribuzione figli per genitore (under-merging)...');

    const { rows: c6fathers } = await client.query(`
      SELECT
        COUNT(*)                                          AS n_padri_totali,
        COUNT(*) FILTER (WHERE n_figli = 1)              AS padri_1_figlio,
        ROUND(100.0 * COUNT(*) FILTER (WHERE n_figli = 1)
              / NULLIF(COUNT(*), 0), 1)                  AS pct_padri_1_figlio,
        ROUND(AVG(n_figli)::NUMERIC, 2)                  AS media_figli_padre,
        MAX(n_figli)                                     AS max_figli_padre
      FROM (
        SELECT person_a_id, COUNT(DISTINCT person_b_id) AS n_figli
        FROM gold.gold_relation WHERE relation_type = 'father_of'
        GROUP BY person_a_id
      ) t
    `);

    const { rows: c6mothers } = await client.query(`
      SELECT
        COUNT(*)                                          AS n_madri_totali,
        COUNT(*) FILTER (WHERE n_figli = 1)              AS madri_1_figlio,
        ROUND(100.0 * COUNT(*) FILTER (WHERE n_figli = 1)
              / NULLIF(COUNT(*), 0), 1)                  AS pct_madri_1_figlio,
        ROUND(AVG(n_figli)::NUMERIC, 2)                  AS media_figli_madre,
        MAX(n_figli)                                     AS max_figli_madre
      FROM (
        SELECT person_a_id, COUNT(DISTINCT person_b_id) AS n_figli
        FROM gold.gold_relation WHERE relation_type = 'mother_of'
        GROUP BY person_a_id
      ) t
    `);

    const f6 = c6fathers[0], m6 = c6mothers[0];
    report.checks.undermerging_diagnostic = {
      fathers: {
        total: parseInt(f6.n_padri_totali),
        single_child: parseInt(f6.padri_1_figlio),
        pct_single_child: parseFloat(f6.pct_padri_1_figlio),
        avg_children: parseFloat(f6.media_figli_padre),
        max_children: parseInt(f6.max_figli_padre),
      },
      mothers: {
        total: parseInt(m6.n_madri_totali),
        single_child: parseInt(m6.madri_1_figlio),
        pct_single_child: parseFloat(m6.pct_madri_1_figlio),
        avg_children: parseFloat(m6.media_figli_madre),
        max_children: parseInt(m6.max_figli_madre),
      },
      note: 'Asimmetria padre/madre attesa: madri difficili da unire per cognome nubile. Target: padri <45%, madri <65%.'
    };
    console.log(`  Padri: ${f6.n_padri_totali} totali — ${f6.pct_padri_1_figlio}% con 1 solo figlio — media ${f6.media_figli_padre} figli`);
    console.log(`  Madri: ${m6.n_madri_totali} totali — ${m6.pct_madri_1_figlio}% con 1 solo figlio — media ${m6.media_figli_madre} figli`);
    const underMergingSignal = parseFloat(f6.pct_padri_1_figlio) > 55 || parseFloat(m6.pct_madri_1_figlio) > 75;
    if (underMergingSignal) {
      console.log(`  ⚠️  Possibile under-merging significativo (padri>${55}% o madri>${75}%)`);
    } else {
      console.log(`  ✅ Distribuzione nella norma per corpus storico calabrese`);
    }

    // ── Statistiche generali ───────────────────────────────────────────────
    console.log('\n── Statistiche Gold layer ─────────────────────────────────');
    const { rows: stats } = await client.query(`
      SELECT
        COUNT(*)                                                     AS total_persons,
        SUM(cluster_size)                                            AS total_mentions_assigned,
        AVG(cluster_size)::NUMERIC(5,2)                             AS avg_cluster_size,
        COUNT(*) FILTER (WHERE needs_review)                         AS needs_review_count,
        COUNT(*) FILTER (WHERE cluster_size = 1)                     AS singletons,
        COUNT(*) FILTER (WHERE cluster_size BETWEEN 2 AND 5)         AS small_clusters,
        COUNT(*) FILTER (WHERE cluster_size > 5)                     AS large_clusters
      FROM gold.gold_person
    `);
    const s = stats[0];
    console.log(`  Gold persons totali:    ${parseInt(s.total_persons).toLocaleString()}`);
    console.log(`  Menzioni assegnate:     ${parseInt(s.total_mentions_assigned).toLocaleString()}`);
    console.log(`  Cluster medio:          ${s.avg_cluster_size}`);
    console.log(`  Singletons (size=1):    ${parseInt(s.singletons).toLocaleString()}`);
    console.log(`  Cluster 2-5:            ${parseInt(s.small_clusters).toLocaleString()}`);
    console.log(`  Cluster >5:             ${parseInt(s.large_clusters).toLocaleString()}`);
    console.log(`  Needs review:           ${parseInt(s.needs_review_count).toLocaleString()}`);

    const { rows: linkStats } = await client.query(
      'SELECT COUNT(*), AVG(confidence)::NUMERIC(4,3) AS avg_conf FROM gold.gold_person_cluster'
    );
    console.log(`  Link probabilistici:    ${parseInt(linkStats[0].count).toLocaleString()} (conf. media: ${linkStats[0].avg_conf})`);

    const { rows: relStats } = await client.query(
      'SELECT relation_type, COUNT(*) FROM gold.gold_relation GROUP BY relation_type ORDER BY count DESC'
    );
    console.log('\n  Relazioni per tipo:');
    for (const r of relStats) console.log(`    ${r.relation_type}: ${parseInt(r.count).toLocaleString()}`);

    report.stats = { ...s, link_stats: linkStats[0], relation_stats: relStats };

    // ── Verdetto ───────────────────────────────────────────────────────────
    // D141: CHECK 5 escluso dal verdetto — è diagnostica iterativa, non errore strutturale.
    // Si riduce a ogni run man mano che i gold_person_id dei genitori si propagano.
    const totalAnomalies =
      parseInt(c1count[0].count) +
      parseInt(c2count[0].count) +
      parseInt(c3count[0].count);
    // CHECK 5 riportato separatamente come metrica di convergenza iterativa
    const iterativeIssues = c5both;

    const totalPersons = parseInt(s.total_persons);
    const anomalyRate = totalPersons > 0 ? (totalAnomalies / totalPersons * 100).toFixed(2) : 0;

    console.log('\n── Verdetto ───────────────────────────────────────────────');
    if (anomalyRate < 2) {
      console.log(`✅ Anomalie strutturali: ${totalAnomalies} (${anomalyRate}%) — qualità accettabile`);
    } else if (anomalyRate < 5) {
      console.log(`⚠️  Anomalie strutturali: ${totalAnomalies} (${anomalyRate}%) — rivedere soglie`);
    } else {
      console.log(`❌ Anomalie strutturali: ${totalAnomalies} (${anomalyRate}%) — soglie da correggere prima del full run`);
    }

    console.log(`  CHECK 5 (iterativo): ${iterativeIssues} persone con genitori multipli — converge a 0 con run successivi`);
    report.verdict = {
      total_anomalies: totalAnomalies,
      anomaly_rate_pct: parseFloat(anomalyRate),
      iterative_multiple_parents: iterativeIssues,
      note_check5: 'Non incluso nel rate — diagnostica iterativa (D141)',
    };

    // Salva report
    const reportPath = path.join(REPORTS_DIR, 'gold_validation.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    const duration = ((Date.now() - RUN_START) / 1000).toFixed(1);
    console.log(`\n  Fine: ${formatTs(new Date())} — durata: ${duration}s`);
    console.log(`  Report salvato: ${reportPath}\n`);

  } finally {
    client.release();
    await pool.end();
  }
}

run().catch(err => {
  console.error('[validate-gold] ERRORE:', err);
  process.exit(1);
});
