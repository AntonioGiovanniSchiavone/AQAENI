/**
 * ingest.js — Entry point unificato
 * Esegue in sequenza: crawl → parse → report
 * Exit code 1 se le soglie D35 vengono superate.
 *
 * Uso:
 *   node src/ingest.js                   # crawl + parse
 *   node src/ingest.js --skip-crawl      # solo parse (file già scaricati)
 *   node src/ingest.js --crawl-only      # solo crawl
 *   node src/ingest.js --force-download  # ri-scarica anche i file esistenti
 */

import 'dotenv/config';
import { runCrawler, CRAWLER_VERSION } from './crawler.js';
import { runParser, buildDbUrl, PARSER_VERSION } from './parser.js';
import { resetReport, produceSummary, REPORT_VERSION } from './ingestion-report.js';

export const INGEST_VERSION = 'v1';

const args          = process.argv.slice(2);
const skipCrawl     = args.includes('--skip-crawl');
const crawlOnly     = args.includes('--crawl-only');
const forceDownload = args.includes('--force-download');

const DB_URL   = buildDbUrl();
const DATA_DIR = process.env.DATA_DIR || './data/html';

function formatTs(d) { return d.toISOString().replace('T',' ').slice(0,19); }

async function main() {
  const RUN_START = new Date();
  console.log('═══════════════════════════════════════════════════════');
  console.log(` INGESTION — Genealogia Calabria`);
  console.log(` ingest ${INGEST_VERSION} | crawler ${CRAWLER_VERSION} | parser ${PARSER_VERSION} | report ${REPORT_VERSION}`);
  console.log(` Avvio: ${formatTs(RUN_START)}`);
  console.log('═══════════════════════════════════════════════════════');

  resetReport();

  let crawlResult = { total: 0, downloaded: 0, skipped: 0, errors: 0, files: [] };
  let parseResult = { total: 0, processed: 0, errors: 0 };

  // ── STEP 1: Crawl ──────────────────────────────────────────────────────────
  if (!skipCrawl) {
    console.log('\n[ingest] STEP 1: Crawl\n');
    crawlResult = await runCrawler({ force: forceDownload });
  } else {
    console.log('\n[ingest] STEP 1: Crawl saltato (--skip-crawl)\n');
  }

  if (crawlOnly) {
    console.log('\n[ingest] --crawl-only: termine dopo il crawl.\n');
    const { ok, violations, summary } = produceSummary(crawlResult.total, PARSER_VERSION);
    printSummary(summary, violations);
    process.exit(ok ? 0 : 1);
  }

  // ── STEP 2: Parse ──────────────────────────────────────────────────────────
  console.log('\n[ingest] STEP 2: Parse\n');
  parseResult = await runParser(DB_URL, DATA_DIR);

  // ── STEP 3: Report ─────────────────────────────────────────────────────────
  console.log('\n[ingest] STEP 3: Report anomalie\n');
  const { ok, violations, summary } = produceSummary(parseResult.total, PARSER_VERSION);

  printSummary(summary, violations);

  if (!ok) {
    console.error('\n╔═══════════════════════════════════════════════════════╗');
    console.error('║  RIAPRIRE FASE 0: vedere ingestion_summary.json       ║');
    console.error('╚═══════════════════════════════════════════════════════╝\n');
    process.exit(1);
  }

  const duration = ((Date.now() - RUN_START) / 1000 / 60).toFixed(1);
  console.log(`\n[ingest] ✓ Ingestion completata. Fine: ${formatTs(new Date())} — durata: ${duration} minuti\n`);
  process.exit(0);
}

function printSummary(summary, violations) {
  console.log(`\n── Riepilogo anomalie (ingest ${INGEST_VERSION} | parser ${PARSER_VERSION}) ─────`);
  for (const [type, count] of Object.entries(summary.anomaly_counts || {})) {
    console.log(`  ${type}: ${count}`);
  }
  if (violations.length > 0) {
    console.log('\n⚠️  Soglie superate:');
    for (const v of violations) console.log(`  • ${v}`);
  } else {
    console.log('  (nessuna soglia superata)');
  }
  console.log(`\n  Report completo: reports/ingestion_summary.json`);
}

main().catch(err => {
  console.error('[ingest] ERRORE fatale:', err);
  process.exit(1);
});
