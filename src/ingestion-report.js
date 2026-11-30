/**
 * ingestion-report.js — Fase 1 Step 2
 * Produce ingestion_report.jsonl (una riga per anomalia) e
 * ingestion_summary.json (conteggi aggregati per tipo).
 * Se le soglie D35 vengono superate → exit code 1.
 */

import fs from 'fs';
import path from 'path';

export const REPORT_VERSION = 'v1';

const REPORT_DIR   = path.resolve('./reports');
const REPORT_JSONL = path.join(REPORT_DIR, 'ingestion_report.jsonl');
const SUMMARY_JSON = path.join(REPORT_DIR, 'ingestion_summary.json');

// Soglie D35 — riaprire Fase 0 se superate
const THRESHOLDS = {
  unknown_column_count:    0,    // qualunque caso
  unknown_header_keyword:  0,    // qualunque caso
  date_unrecognized:       5,    // più di 5 casi distinti
  filename_unparsed_pct:   0.10, // più del 10% dei file totali
};

fs.mkdirSync(REPORT_DIR, { recursive: true });

/** Svuota il report all'inizio del run */
export function resetReport() {
  if (fs.existsSync(REPORT_JSONL)) fs.unlinkSync(REPORT_JSONL);
  if (fs.existsSync(SUMMARY_JSON)) fs.unlinkSync(SUMMARY_JSON);
}

/**
 * Aggiunge una anomalia al file JSONL.
 * @param {object} anomaly — deve avere almeno { type, file }
 */
export function appendAnomaly(anomaly) {
  const entry = { ...anomaly, ts: new Date().toISOString() };
  fs.appendFileSync(REPORT_JSONL, JSON.stringify(entry) + '\n', 'utf-8');
}

/**
 * Legge il JSONL, aggrega per tipo, produce il JSON di summary.
 * Controlla soglie D35 e restituisce { ok: bool, violations: [] }.
 * @param {number} totalFiles    — numero totale di file processati
 * @param {string} parserVersion — versione del parser che ha generato il run
 */
export function produceSummary(totalFiles = 0, parserVersion = null) {
  const counts = {};
  const dateUnrecognizedDistinct = new Set();
  let filenameUnparsedCount = 0;

  if (fs.existsSync(REPORT_JSONL)) {
    const lines = fs.readFileSync(REPORT_JSONL, 'utf-8')
      .split('\n')
      .filter(l => l.trim());

    for (const line of lines) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }

      const t = entry.type || 'unknown';
      counts[t] = (counts[t] || 0) + 1;

      if (t === 'date_unrecognized' && entry.value) {
        dateUnrecognizedDistinct.add(entry.value);
      }
      if (t === 'filename_unparsed') {
        filenameUnparsedCount++;
      }
    }
  }

  const summary = {
    ts:                         new Date().toISOString(),
    report_version:             REPORT_VERSION,
    parser_version:             parserVersion,
    total_files:                totalFiles,
    anomaly_counts:             counts,
    date_unrecognized_distinct: dateUnrecognizedDistinct.size,
    filename_unparsed_count:    filenameUnparsedCount,
    filename_unparsed_pct:      totalFiles > 0 ? filenameUnparsedCount / totalFiles : 0,
  };

  fs.writeFileSync(SUMMARY_JSON, JSON.stringify(summary, null, 2), 'utf-8');

  // Verifica soglie D35
  const violations = [];

  if ((counts.unknown_column_count || 0) > THRESHOLDS.unknown_column_count) {
    violations.push(`unknown_column_count = ${counts.unknown_column_count} (soglia: ${THRESHOLDS.unknown_column_count})`);
  }
  if ((counts.unknown_header_keyword || 0) > THRESHOLDS.unknown_header_keyword) {
    violations.push(`unknown_header_keyword = ${counts.unknown_header_keyword} (soglia: ${THRESHOLDS.unknown_header_keyword})`);
  }
  if (dateUnrecognizedDistinct.size > THRESHOLDS.date_unrecognized) {
    violations.push(`date_unrecognized_distinct = ${dateUnrecognizedDistinct.size} (soglia: ${THRESHOLDS.date_unrecognized})`);
  }
  if (totalFiles > 0 && summary.filename_unparsed_pct > THRESHOLDS.filename_unparsed_pct) {
    violations.push(`filename_unparsed = ${(summary.filename_unparsed_pct * 100).toFixed(1)}% (soglia: ${THRESHOLDS.filename_unparsed_pct * 100}%)`);
  }

  summary.violations = violations;
  summary.ok = violations.length === 0;

  fs.writeFileSync(SUMMARY_JSON, JSON.stringify(summary, null, 2), 'utf-8');

  return { ok: summary.ok, violations, summary };
}
