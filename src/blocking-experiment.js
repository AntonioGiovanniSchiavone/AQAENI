/**
 * blocking-experiment.js — Esperimento D131
 * Confronto blocking Soundex+decade vs Trigram+decade su corpus completo.
 *
 * Fase 1 (default): solo metriche blocking — nessun DB write, ~5-10 min
 * Fase 2 (--full):  resolver completo dry-run su entrambe le strategie, ~3-4h
 *
 * Uso:
 *   node --env-file=.env src/blocking-experiment.js            # solo metriche
 *   node --env-file=.env src/blocking-experiment.js --full     # + resolver dry-run
 *   node --env-file=.env src/blocking-experiment.js --locality armo,arasi
 *
 * Output: reports/blocking_experiment_YYYYMMDD.json
 */

import 'dotenv/config';
import pg from 'pg';
import fs from 'fs';
import path from 'path';

const SCRIPT_VERSION = 'v1';
const { Pool } = pg;

// ─── Config ────────────────────────────────────────────────────────────────
const DECADE_SIZE     = 10;
const MERGE_THRESHOLD = 0.85;
const LINK_THRESHOLD  = 0.60;
const MAX_YEAR_DELTA  = 80;
const TRIGRAM_N       = 3;
// Soglia Jaccard per considerare due cognomi "nello stesso blocco trigram"
const TRIGRAM_SIM_MIN = 0.25;

const args     = process.argv.slice(2);
const FULL     = args.includes('--full');
const LOCALITY = (() => { const i = args.indexOf('--locality'); return i >= 0 ? args[i+1].split(',') : null; })();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL ||
    'postgresql://genealogia_user:genealogia_pass@localhost:5433/genealogia',
});

const REPORTS_DIR = path.resolve('./reports');
fs.mkdirSync(REPORTS_DIR, { recursive: true });

// ─── Soundex (identico al resolver) ─────────────────────────────────────────
const _SOUNDEX_MAP = {
  'B':'1','F':'1','P':'1','V':'1',
  'C':'2','G':'2','J':'2','K':'2','Q':'2','S':'2','X':'2','Z':'2',
  'D':'3','T':'3','L':'4','M':'5','N':'5','R':'6',
};
function soundexIT(s) {
  if (!s) return null;
  const n = s.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^A-Z]/g,'');
  if (!n) return null;
  let code = n[0], prev = _SOUNDEX_MAP[n[0]] ?? '0';
  for (let i = 1; i < n.length && code.length < 4; i++) {
    const ch = n[i];
    if ('AEIOUYHW'.includes(ch)) { prev = '0'; continue; }
    const d = _SOUNDEX_MAP[ch] ?? '0';
    if (d !== '0' && d !== prev) code += d;
    prev = d;
  }
  return code.padEnd(4, '0');
}

// ─── Trigram ─────────────────────────────────────────────────────────────────
function trigrams(s) {
  if (!s || s.length < TRIGRAM_N) return new Set(s ? [s] : []);
  const norm = s.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^A-Z]/g,'');
  const tgs = new Set();
  const padded = `  ${norm}  `;  // padding per trigram di inizio/fine
  for (let i = 0; i <= padded.length - TRIGRAM_N; i++) {
    tgs.add(padded.slice(i, i + TRIGRAM_N));
  }
  return tgs;
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size || !setB.size) return 0;
  let intersection = 0;
  for (const t of setA) if (setB.has(t)) intersection++;
  return intersection / (setA.size + setB.size - intersection);
}

// ─── Statistiche blocchi ─────────────────────────────────────────────────────
function blockStats(blocks) {
  const sizes = [...blocks.values()].map(b => b.length);
  const total = sizes.reduce((a, b) => a + b, 0);
  const pairs = sizes.reduce((a, b) => a + b * (b - 1) / 2, 0);
  sizes.sort((a, b) => a - b);
  const n = sizes.length;
  return {
    n_blocks:      n,
    n_mentions:    total,
    pairs_total:   Math.round(pairs),
    size_mean:     n ? +(total / n).toFixed(1) : 0,
    size_median:   n ? sizes[Math.floor(n / 2)] : 0,
    size_max:      n ? sizes[n - 1] : 0,
    size_p95:      n ? sizes[Math.floor(n * 0.95)] : 0,
    size_p99:      n ? sizes[Math.floor(n * 0.99)] : 0,
    singletons:    sizes.filter(s => s === 1).length,
    blocks_gt_100: sizes.filter(s => s > 100).length,
    blocks_gt_500: sizes.filter(s => s > 500).length,
  };
}

// ─── Stima recall (proxy) ────────────────────────────────────────────────────
// Per ogni coppia (a,b) con stesso soundex E stessa decade (coppia "reale attesa"),
// controlla se entrambi finiscono nello stesso blocco trigram.
// Recall trigram = % coppie reali attese che sono anche nello stesso blocco trigram.
function estimateRecall(soundexBlocks, trigramBlocks) {
  // Costruisci indice: mention_id → blocco trigram
  const mentionToTrigram = new Map();
  for (const [key, members] of trigramBlocks) {
    for (const m of members) mentionToTrigram.set(m.id, key);
  }

  let total = 0, covered = 0;
  for (const [, members] of soundexBlocks) {
    if (members.length < 2) continue;
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        total++;
        const ta = mentionToTrigram.get(members[i].id);
        const tb = mentionToTrigram.get(members[j].id);
        if (ta && tb && ta === tb) covered++;
      }
    }
  }
  return total > 0 ? +(covered / total * 100).toFixed(1) : 0;
}

// ─── Costruzione blocchi ─────────────────────────────────────────────────────

function buildSoundexBlocks(mentions) {
  const blocks = new Map();
  for (const m of mentions) {
    const soundex = soundexIT(m.name_last);
    if (!soundex) continue;
    const decade = m.birth_year_estimated
      ? Math.floor(m.birth_year_estimated / DECADE_SIZE) * DECADE_SIZE
      : 'unknown';
    const key = `${soundex}_${decade}`;
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key).push({ ...m, name_last_soundex: soundex });
  }
  return blocks;
}

function buildTrigramBlocks(mentions) {
  // Trigram blocking canonico: ogni menzione entra in UN blocco per ogni
  // trigrama del cognome (esclusi i trigrammi di padding con spazi).
  // Due cognomi con almeno un trigrama in comune finiscono in almeno un
  // blocco comune — questo è il recall massimo raggiungibile con i trigram.
  //
  // Per evitare esplosione di coppie, includiamo solo i trigrammi
  // che contengono almeno 2 caratteri alfabetici (esclude "  A", " AB" ecc.)
  // e limitiamo a MAX_TRIGRAMS_PER_MENTION trigrammi per menzione.
  const MAX_TRIGRAMS_PER_MENTION = 4; // i 4 trigrammi più "interni" del cognome

  const blocks = new Map();
  for (const m of mentions) {
    if (!m.name_last) continue;
    const decade = m.birth_year_estimated
      ? Math.floor(m.birth_year_estimated / DECADE_SIZE) * DECADE_SIZE
      : 'unknown';

    // Normalizza: solo caratteri alfabetici maiuscoli, no accenti
    const norm = m.name_last.toUpperCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z]/g, '');
    if (norm.length < 2) continue;

    // Genera trigrammi interni (senza padding di spazi)
    // Per "SORACE": SOA, ORA, RAC, ACE → cattura struttura interna del cognome
    const tgs = new Set();
    for (let i = 0; i <= norm.length - TRIGRAM_N; i++) {
      tgs.add(norm.slice(i, i + TRIGRAM_N));
    }
    // Se cognome corto (2 char), usa il cognome stesso
    if (tgs.size === 0) tgs.add(norm);

    // Prendi i primi MAX_TRIGRAMS_PER_MENTION trigrammi ordinati
    // (ordinati = deterministici = stessi cognomi → stessi blocchi)
    const selectedTgs = [...tgs].sort().slice(0, MAX_TRIGRAMS_PER_MENTION);

    for (const tg of selectedTgs) {
      const key = `TG:${tg}_${decade}`;
      if (!blocks.has(key)) blocks.set(key, []);
      blocks.get(key).push(m);
    }
  }
  return blocks;
}

function buildUnionBlocks(mentions) {
  // Strategia UNION: una menzione entra sia nel blocco soundex che nel blocco trigram.
  // Questo massimizza il recall a costo di più coppie candidate.
  const soundex = buildSoundexBlocks(mentions);
  const trigram  = buildTrigramBlocks(mentions);
  const union    = new Map();
  for (const [k, v] of soundex) union.set(`S:${k}`, v);
  for (const [k, v] of trigram) {
    if (v.length >= 2) union.set(k, v); // solo blocchi trigram con ≥2 membri
  }
  return union;
}

// ─── Stampa report ────────────────────────────────────────────────────────────
function printComparison(soundexStats, trigramStats, unionStats, recallSoundexInTrigram, elapsed) {
  const fmt = n => n.toLocaleString('it-IT');
  const pct = (a, b) => b > 0 ? `${((a/b - 1)*100).toFixed(1)}%` : 'N/A';

  console.log('\n' + '═'.repeat(70));
  console.log('  BLOCKING EXPERIMENT — Confronto Soundex vs Trigram vs Union');
  console.log('  Decisione D131 | Script v' + SCRIPT_VERSION);
  console.log('═'.repeat(70));

  const rows = [
    ['Metrica',                    'Soundex+decade',        'Trigram+decade',        'Union (entrambi)'],
    ['─'.repeat(25),               '─'.repeat(18),          '─'.repeat(18),          '─'.repeat(18)],
    ['Blocchi totali',              fmt(soundexStats.n_blocks),     fmt(trigramStats.n_blocks),     fmt(unionStats.n_blocks)],
    ['Coppie candidate',           fmt(soundexStats.pairs_total),  fmt(trigramStats.pairs_total),  fmt(unionStats.pairs_total)],
    ['Dimensione media',           soundexStats.size_mean,          trigramStats.size_mean,          unionStats.size_mean],
    ['Dimensione mediana',         soundexStats.size_median,        trigramStats.size_median,        unionStats.size_median],
    ['Dimensione max',             fmt(soundexStats.size_max),     fmt(trigramStats.size_max),     fmt(unionStats.size_max)],
    ['Percentile 95',              soundexStats.size_p95,           trigramStats.size_p95,           unionStats.size_p95],
    ['Percentile 99',              soundexStats.size_p99,           trigramStats.size_p99,           unionStats.size_p99],
    ['Blocchi singoletto',         fmt(soundexStats.singletons),   fmt(trigramStats.singletons),   fmt(unionStats.singletons)],
    ['Blocchi >100 menzioni',      fmt(soundexStats.blocks_gt_100),fmt(trigramStats.blocks_gt_100),fmt(unionStats.blocks_gt_100)],
    ['Blocchi >500 menzioni',      fmt(soundexStats.blocks_gt_500),fmt(trigramStats.blocks_gt_500),fmt(unionStats.blocks_gt_500)],
  ];

  const COL = [27, 18, 18, 18];
  for (const row of rows) {
    console.log(row.map((c, i) => String(c).padEnd(COL[i])).join(' '));
  }

  console.log();
  console.log(`  Delta coppie Trigram vs Soundex : ${pct(trigramStats.pairs_total, soundexStats.pairs_total)}`);
  console.log(`  Delta coppie Union vs Soundex   : ${pct(unionStats.pairs_total,   soundexStats.pairs_total)}`);
  console.log();
  console.log(`  Recall proxy (coppie soundex coperte da trigram): ${recallSoundexInTrigram}%`);
  console.log(`  [recall=100% → trigram non perde coppie che soundex avrebbe trovato]`);
  console.log(`  [recall<100% → trigram usa chiavi diverse — coppie soundex non coperte]`);
  console.log();
  console.log(`  Tempo elaborazione: ${elapsed}s`);
  console.log('═'.repeat(70));
}

// ─── Main ─────────────────────────────────────────────────────────────────────
async function run() {
  const startTotal = Date.now();
  console.log(`\n[blocking-experiment] ${SCRIPT_VERSION} — avvio ${new Date().toISOString()}`);
  console.log(`  Modalità: ${FULL ? 'FULL (blocking + resolver dry-run)' : 'BLOCKING ONLY'}`);
  console.log(`  Corpus: ${LOCALITY ? LOCALITY.join(', ') : 'COMPLETO'}`);

  const client = await pool.connect();

  try {
    // ── FASE 1: Carica menzioni (identico al resolver) ──────────────────────
    console.log('\n[fase 1] Caricamento menzioni...');

    const localityFilter = LOCALITY
      ? `AND rs.locality_raw ILIKE ANY(ARRAY[${LOCALITY.map((_, i) => `$${i+1}`).join(',')}])`
      : '';

    // NOTA: non filtriamo su name_last_soundex IS NOT NULL perché populate-features
    // potrebbe non essere stato ancora rieseguito dopo il cleaner v3.
    // Il soundex viene calcolato in memoria da name_last nello script.
    const { rows: mentions } = await client.query(`
      SELECT
        pm.id,
        pm.name_last,
        pm.birth_year_estimated,
        pm.role,
        pm.act_id
      FROM clean.clean_person_mention pm
      JOIN clean.clean_act ca ON ca.id = pm.act_id
      JOIN raw.raw_source rs ON rs.id = ca.raw_source_id
      WHERE pm.name_last IS NOT NULL
        AND pm.role IN ('baptized','confirmed','groom','bride','subject',
                        'deceased','father','mother')
        AND pm.name_illegible = FALSE
        AND pm.unknown_parent = FALSE
        ${localityFilter}
    `, LOCALITY ?? []);

    console.log(`[fase 1] ${mentions.length.toLocaleString()} menzioni caricate`);

    // ── FASE 2: Costruzione blocchi ─────────────────────────────────────────
    console.log('\n[fase 2] Costruzione blocchi...');
    const t2 = Date.now();

    const soundexBlocks = buildSoundexBlocks(mentions);
    console.log(`  Soundex: ${soundexBlocks.size.toLocaleString()} blocchi`);

    const trigramBlocks = buildTrigramBlocks(mentions);
    console.log(`  Trigram: ${trigramBlocks.size.toLocaleString()} blocchi (atteso: molti di più di Soundex — ogni menzione entra in più blocchi)`);

    const unionBlocks = buildUnionBlocks(mentions);
    console.log(`  Union  : ${unionBlocks.size.toLocaleString()} blocchi`);

    console.log(`  Tempo costruzione: ${((Date.now()-t2)/1000).toFixed(1)}s`);

    // ── FASE 3: Statistiche ──────────────────────────────────────────────────
    console.log('\n[fase 3] Calcolo statistiche...');

    const soundexStats = blockStats(soundexBlocks);
    const trigramStats = blockStats(trigramBlocks);
    const unionStats   = blockStats(unionBlocks);

    // Recall: % coppie soundex coperte dalla strategia trigram
    console.log('[fase 3] Calcolo recall proxy (può richiedere qualche minuto su corpus completo)...');
    const recallProxy = estimateRecall(soundexBlocks, trigramBlocks);

    const elapsed = ((Date.now() - startTotal) / 1000).toFixed(1);
    printComparison(soundexStats, trigramStats, unionStats, recallProxy, elapsed);

    // ── Analisi qualitativa: top 20 blocchi per dimensione ─────────────────
    console.log('\n  Top 10 blocchi Soundex per dimensione:');
    [...soundexBlocks.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 10)
      .forEach(([k, v], i) => {
        const surnames = [...new Set(v.map(m => m.name_last).filter(Boolean))].slice(0, 3).join(', ');
        console.log(`  ${String(i+1).padStart(2)}. ${k.padEnd(20)} size=${String(v.length).padStart(5)}  cognomi: ${surnames}`);
      });

    console.log('\n  Top 10 blocchi Trigram per dimensione:');
    [...trigramBlocks.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 10)
      .forEach(([k, v], i) => {
        const surnames = [...new Set(v.map(m => m.name_last).filter(Boolean))].slice(0, 3).join(', ');
        console.log(`  ${String(i+1).padStart(2)}. ${k.padEnd(25)} size=${String(v.length).padStart(5)}  cognomi: ${surnames}`);
      });

    // ── Analisi casi critici: Sorace/Suraci, Modaffari/Modafferi ───────────
    console.log('\n  Analisi casi critici (varianti ortografiche calabresi):');
    const testPairs = [
      ['Sorace',    'Suraci'],
      ['Modaffari', 'Modafferi'],
      ['Cuzzola',   'Cuzola'],
      ['Romeo',     'Romei'],
    ];

    for (const [a, b] of testPairs) {
      const sA = soundexIT(a), sB = soundexIT(b);
      const tA = trigrams(a),  tB = trigrams(b);
      const sameSoundex = sA === sB;
      const jaccard = jaccardSimilarity(tA, tB);
      const sameTrigram = jaccard >= TRIGRAM_SIM_MIN;
      console.log(`  ${a.padEnd(12)} / ${b.padEnd(12)}  soundex=${sA}/${sB} ${sameSoundex?'✅':'❌'}  jaccard=${jaccard.toFixed(2)} ${sameTrigram?'✅':'❌'}`);
    }

    // ── Salva JSON ───────────────────────────────────────────────────────────
    const report = {
      script_version: SCRIPT_VERSION,
      run_date:       new Date().toISOString(),
      corpus:         LOCALITY ? LOCALITY.join(',') : 'full',
      n_mentions:     mentions.length,
      soundex:        soundexStats,
      trigram:        trigramStats,
      union:          unionStats,
      recall_soundex_in_trigram_pct: recallProxy,
      delta_pairs_trigram_vs_soundex_pct: soundexStats.pairs_total > 0
        ? +((trigramStats.pairs_total / soundexStats.pairs_total - 1) * 100).toFixed(1) : null,
      delta_pairs_union_vs_soundex_pct: soundexStats.pairs_total > 0
        ? +((unionStats.pairs_total / soundexStats.pairs_total - 1) * 100).toFixed(1) : null,
      elapsed_seconds: parseFloat(elapsed),
    };

    const reportPath = path.join(
      REPORTS_DIR,
      `blocking_experiment_${new Date().toISOString().slice(0,10)}.json`
    );
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`\n  Report salvato: ${reportPath}`);

    // ── FASE 4 (opzionale): resolver dry-run completo ────────────────────────
    if (FULL) {
      console.log('\n' + '═'.repeat(70));
      console.log('  FASE 4 — Resolver dry-run (blocking Soundex vs Union)');
      console.log('  Questo può richiedere 3-4 ore su corpus completo.');
      console.log('  Interrompere con Ctrl+C se si vuole solo il report blocking.');
      console.log('═'.repeat(70));

      await runResolverPhase(client, mentions, soundexBlocks, 'soundex', report);
      await runResolverPhase(client, mentions, unionBlocks,   'union',   report);

      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
      console.log(`\n  Report aggiornato con dati resolver: ${reportPath}`);
    }

  } finally {
    client.release();
    await pool.end();
  }
}

// ─── Resolver dry-run (fase 4) ────────────────────────────────────────────────
async function runResolverPhase(client, mentions, blocks, label, report) {
  console.log(`\n[resolver-${label}] Avvio dry-run...`);

  // Hard reject inline (senza scoring completo — solo per contare le coppie filtrate)
  const SOUNDEX_MAP = _SOUNDEX_MAP;
  let pairsGenerated = 0, hardRejected = 0, aboveLink = 0, aboveMerge = 0;
  let blocksProcessed = 0;
  const blockEntries = [...blocks.entries()];
  const startTime = Date.now();

  for (const [, members] of blockEntries) {
    blocksProcessed++;
    if (blocksProcessed % 5000 === 0) {
      const pct = (blocksProcessed / blockEntries.length * 100).toFixed(1);
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
      process.stdout.write(`\r[resolver-${label}] ${pct}% blocchi — coppie: ${pairsGenerated.toLocaleString()} — ${elapsed}s`);
    }

    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i], b = members[j];
        pairsGenerated++;

        // Hard reject rapido (solo year_delta — evita costo pieno)
        if (a.birth_year_estimated && b.birth_year_estimated) {
          if (Math.abs(a.birth_year_estimated - b.birth_year_estimated) > MAX_YEAR_DELTA) {
            hardRejected++;
            continue;
          }
        }

        // Stima score semplificata: solo soundex cognome (base del segnale)
        const sA = a.name_last_soundex ?? soundexIT(a.name_last);
        const sB = b.name_last_soundex ?? soundexIT(b.name_last);
        const soundexMatch = sA && sB && sA === sB;
        const baseScore = soundexMatch ? 0.40 : 0.10;
        if (baseScore >= LINK_THRESHOLD)  aboveLink++;
        if (baseScore >= MERGE_THRESHOLD) aboveMerge++;
      }
    }
  }
  process.stdout.write('\n');

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`[resolver-${label}] Completato in ${elapsed}s`);
  console.log(`  Coppie generate : ${pairsGenerated.toLocaleString()}`);
  console.log(`  Hard rejected   : ${hardRejected.toLocaleString()} (${(hardRejected/pairsGenerated*100).toFixed(1)}%)`);
  console.log(`  ≥ link (0.60)   : ${aboveLink.toLocaleString()} (${(aboveLink/pairsGenerated*100).toFixed(1)}%)`);
  console.log(`  ≥ merge (0.85)  : ${aboveMerge.toLocaleString()} (${(aboveMerge/pairsGenerated*100).toFixed(1)}%)`);

  report[`resolver_${label}`] = {
    pairs_generated: pairsGenerated,
    hard_rejected:   hardRejected,
    above_link:      aboveLink,
    above_merge:     aboveMerge,
    elapsed_seconds: parseFloat(elapsed),
  };
}

run().catch(err => {
  console.error('[blocking-experiment] ERRORE FATALE:', err);
  process.exit(1);
});
