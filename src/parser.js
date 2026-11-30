/**
 * parser.js — Fase 1 Step 2
 * Legge i file HTML scaricati da ./data/html/, estrae struttura tabellare,
 * inserisce in raw_source, raw_table, raw_row (schema Raw immutabile D1/D2).
 *
 * Vincoli rispettati:
 * D6/D17 — header rilevato per keyword matching, MAI per posizione fissa
 * D7     — Row legenda (colspan) e row separatore vuoto vengono scartate
 * D8     — <br> → " | " dentro le celle
 * D9     — cella con solo <br> o <p><br></p> → NULL
 * D13    — testo in blu → cross_ref = true nel raw (salvato in raw_cells flags)
 * D18    — schema colonne rilevato dall'header, non dalla posizione
 * D24    — file con doppia sotto-tabella (processetti): più raw_table per stesso raw_source
 * D25    — file senza header: tutte le righe sono dati, act_type da filename
 * D26    — supporto .html e .htm
 * D27    — fallback filename: filename_unparsed = true se regex non matcha
 * D35    — produce anomalie per ingestion-report
 */

import 'dotenv/config';
import fs from 'fs';

export const PARSER_VERSION = 'v5';
import path from 'path';
import { JSDOM } from 'jsdom';
import pg from 'pg';
import { appendAnomaly } from './ingestion-report.js';

const { Pool } = pg;

// ────────────────────────────────────────────────────────────────────────────
// Database
// ────────────────────────────────────────────────────────────────────────────

let pool;

export function initDb(connectionString) {
  pool = new Pool({ connectionString });
  return pool;
}

// ────────────────────────────────────────────────────────────────────────────
// Costanti: keyword per rilevamento header (D6, RICOGNIZIONE §1.3)
// ────────────────────────────────────────────────────────────────────────────

const HEADER_KEYWORDS = {
  marriage: ['data', 'sposo', 'sposa', 'genitori', 'testimoni', 'particolarità',
             'età', 'nato', 'nata', 'nato/dom', 'nata/dom', 'luogo'],
  baptism:  ['data battesimo', 'data bat', 'data nascit', 'padre', 'madre',
             'battezzato', 'bambino', 'bambina', 'padrino', 'madrina'],
  death:    ['defunto', 'defunta', 'socio di', 'socio', 'età', 'padre', 'madre',
             'particolarità', 'testimoni', 'nato / domiciliato', 'infante', 'no.'],
  confirmation: ['data cresima', 'cresimato', 'cresimata', 'padre', 'madre',
                 'padrino', 'madrina', 'particolarità'],
  census:   ['numero casa', 'numero', 'casa', 'abitante', 'relazione', 'realzione', 'eta', 'età',
             'particolarità', 'annotazioni', 'anno di nasc', 'località', 'famiglia'],
  pre_marriage: ['data nascità', 'data della morte', 'bambino/a', 'sposo/a',
                 'anno del matrimonio', 'relazione'],
  fiscal_census: ['numero', 'abitante', 'relazione', 'età', 'annotazioni', 'professione', 'censato', 'paga', 'famiglia', 'no.'],
  birth_index:  ['cognome', 'nome', 'padre', 'madre', 'anno'],
  death_index:  ['cognome', 'nome', 'padre', 'madre', 'anno'],
  land_register: ['tenente', 'descrizione', 'paga', 'nella margine', 'nr'],
};

// Keyword generica per qualsiasi header genealogico
const ALL_HEADER_KEYWORDS = new Set(
  Object.values(HEADER_KEYWORDS).flat().map(k => k.toLowerCase())
);

// ────────────────────────────────────────────────────────────────────────────
// Costanti: normalizzazione act_type da filename (D16/D23/D33, RICOGNIZIONE §7.4)
// ────────────────────────────────────────────────────────────────────────────

const ACT_TYPE_MAP = {
  matrimoni:          'marriage',
  battesimi:          'baptism',
  defunti:            'death',
  cresime:            'confirmation',
  stato_di_famiglia:  'census',
  statodifamiglia:    'census',
  statodelleanime:    'census',
  processetti:        'pre_marriage',
  catasto_onciario:   'fiscal_census',
  catastoonciario:    'fiscal_census',
  catasto:            'fiscal_census',
  platea:             'land_register',
  sinodo:             'clerical_list',
  clerici:            'clerical_list',
  nati:               'birth_index',
  morti:              'death_index',
  robba:              'land_register',
  robbaindomanio:     'land_register',
  domanio:            'land_register',
  matrimonisegreti:   'marriage',
};

// Regex filename (D15, RICOGNIZIONE §7.3)
// Gestisce sia il pattern standard che i filename anomali
const FILENAME_RE = /^(?:Indice_)?(.+?)(?:_[Pp]ar__(.+?))?_(matrimoni|battesimi|defunti|cresime|stato_di_famiglia|processetti|catasto_onciario|sinodo|clerici|nati|morti|robba|domanio)_(\d{4})(?:-(\d{4}))?\.html?$/i;

// Pattern per filename anomali senza separatori (D27, RICOGNIZIONE §7.2)
// es: bivongicresime1876-1948.htm, reggionati1866-1875ad.htm
const FILENAME_FUSED_RE = /^([a-z\u00C0-\u024F_]+?)(matrimoni|battesimi|defunti|cresime|statodifamiglia|statodelleanime|processetti|catastoonciario|catasto|platea|sinodo|clerici|nati|morti|robbaindomanio|robba|domanio)_?(\d{4})?(?:[e\-](\d{4}))?([a-z]{0,20})?\.html?$/i;

// ────────────────────────────────────────────────────────────────────────────
// Parsing filename → metadati (D15, D27)
// ────────────────────────────────────────────────────────────────────────────

export function parseFilename(filename) {
  let base = path.basename(filename);
  base = decodeURIComponent(base).replace(/ /g, '_');

  // Tentativo 1: grammatica standard
  let m = base.match(FILENAME_RE);
  if (m) {
    const actTypeRaw = m[3].toLowerCase();
    return {
      filename_unparsed: false,
      locality_raw: m[1].replace(/_/g, ' ').trim(),
      parish_raw: m[2] ? m[2].replace(/__/g, ' ').replace(/_/g, ' ').trim() : null,
      act_type_raw: actTypeRaw,
      act_type: ACT_TYPE_MAP[actTypeRaw] || actTypeRaw,
      year_start: m[4] ? parseInt(m[4]) : null,
      year_end: m[5] ? parseInt(m[5]) : null,
      is_index: base.startsWith('Indice_'),
      filename_part: null,
    };
  }

  // Tentativo 2: grammatica fusa (es. bivongicresime1876-1948.htm)
  m = base.match(FILENAME_FUSED_RE);
  if (m) {
    const actTypeRaw = m[2].toLowerCase();
    const part = m[5] && m[5].length > 0 ? m[5] : null; // es. "ad", "el"
    return {
      filename_unparsed: false,
      locality_raw: m[1],
      parish_raw: null,
      act_type_raw: actTypeRaw,
      act_type: ACT_TYPE_MAP[actTypeRaw] || actTypeRaw,
      year_start: m[3] ? parseInt(m[3]) : null,
      year_end: m[4] ? parseInt(m[4]) : null,
      is_index: false,
      filename_part: part,
    };
  }

  // Tentativo 3: casi speciali con tipo multi-parola o senza anno
  // matrimonisegreti.htm, matrimonisegreti1769-1859.htm, Matrimoni_segreti_1769-1859.html
  // Clerici_al_sinodo_del_1709.html
  const specialRaw = base.toLowerCase().replace(/_/g, '').replace('.html', '').replace('.htm', '');
  if (specialRaw.startsWith('matrimonisegreti') || specialRaw === 'matrimonisegreti') {
    const yearMatch = base.match(/(\d{4})(?:[\-e](\d{4}))?/);
    return {
      filename_unparsed: false,
      locality_raw: null,
      parish_raw: null,
      act_type_raw: 'matrimonisegreti',
      act_type: 'marriage',
      year_start: yearMatch ? parseInt(yearMatch[1]) : null,
      year_end: yearMatch?.[2] ? parseInt(yearMatch[2]) : null,
      is_index: false,
      filename_part: null,
    };
  }
  if (specialRaw.includes('sinodo') || specialRaw.startsWith('bovaclerici') || specialRaw.startsWith('clerici')) {
    const yearMatch = base.match(/(\d{4})/);
    return {
      filename_unparsed: false,
      locality_raw: null,
      parish_raw: null,
      act_type_raw: 'sinodo',
      act_type: 'clerical_list',
      year_start: yearMatch ? parseInt(yearMatch[1]) : null,
      year_end: null,
      is_index: false,
      filename_part: null,
    };
  }

  // Fallback D27 — filename non parsato
  appendAnomaly({ type: 'filename_unparsed', file: base });
  return {
    filename_unparsed: true,
    locality_raw: null,
    parish_raw: null,
    act_type_raw: null,
    act_type: null,
    year_start: null,
    year_end: null,
    is_index: false,
    filename_part: null,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Estrazione celle da una <tr> (D8, D9, D13)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Estrae il contenuto testuale di una <td>, gestendo <br> e celle vuote.
 * Restituisce { value: string|null, is_blue: bool }
 */
function extractCell(td) {
  // Rileva colore blu (D13 — cross_ref)
  const fontEl = td.querySelector('font[color]');
  const style = td.getAttribute('style') || '';
  const is_blue = !!(
    (fontEl && /^#?0{0,2}0{0,2}[fF]{2}/i.test(fontEl.getAttribute('color'))) ||
    style.includes('color:#0000ff') ||
    style.includes('color: #0000ff') ||
    style.includes('color:blue')
  );

  // Sostituisce <br> con placeholder prima di estrarre il testo (D8)
  const clone = td.cloneNode(true);
  for (const br of clone.querySelectorAll('br')) {
    br.replaceWith(' | ');
  }

  // Testo pulito
  let text = clone.textContent || '';
  // Normalizza whitespace multipli ma preserva i separatori " | "
  text = text.replace(/[\s]+/g, ' ').replace(/ \| /g, ' | ').trim();

  // Celle vuote (D9): solo "|", solo spazi, stringa vuota, pattern tipico del dataset
  if (!text || text === '|' || text === '||' || /^[\s|]+$/.test(text)) {
    return { value: null, is_blue };
  }

  return { value: text, is_blue };
}

/**
 * Estrae tutte le celle di una <tr>.
 * Restituisce array di { value, is_blue, colspan }.
 */
function extractRow(tr) {
  const cells = [];
  for (const td of tr.querySelectorAll('td')) {
    const colspan = parseInt(td.getAttribute('colspan') || '1');
    const { value, is_blue } = extractCell(td);
    cells.push({ value, is_blue, colspan });
  }
  return cells;
}

// ────────────────────────────────────────────────────────────────────────────
// Rilevamento tipo riga (D6, D7, D17)
// ────────────────────────────────────────────────────────────────────────────

/**
 * True se la riga è la legenda del dataset (ha colspan > 1 e contiene
 * simboli come "……", "----", "blu=", "(?)").
 */
function isLegendRow(cells) {
  if (cells.length === 0) return false;
  const hasColspan = cells.some(c => c.colspan > 1);
  const text = cells.map(c => c.value || '').join(' ').toLowerCase();
  const hasLegendMarkers = /illeggibile|non c'è|da altro atto|incerto|\.{4,}|-{4,}|blu=/.test(text);
  if (hasColspan && hasLegendMarkers) return true;
  const nonEmpty = cells.filter(c => c.value !== null);
  if (nonEmpty.length === 1 && (nonEmpty[0].value || '').length > 30) {
    const v = (nonEmpty[0].value || '').toLowerCase();
    const isTitle = /parrocchia|registro|stato di|catasto|sinodo|lista|indice|anno|libro/.test(v);
    const hasGenealogyKw = /data|sposo|sposa|defunto|battesimo|cresima|padre|madre|abitante|relazione/.test(v);
    if (isTitle && !hasGenealogyKw) return true;
  }
  return false;
}

/**
 * True se la riga è completamente vuota (separatore decorativo D7).
 */
function isEmptyRow(cells) {
  return cells.every(c => c.value === null);
}

/**
 * True se la riga sembra un header genealogico (D6/D17).
 * Usa keyword matching — mai posizione fissa.
 */
function isHeaderRow(cells) {
  const nonEmpty = cells.filter(c => c.value !== null);
  if (nonEmpty.length === 0) return false;
  if (nonEmpty.length < 2) return false;
  if (nonEmpty.some(c => (c.value || '').length > 40)) return false;
  if (nonEmpty.some(c => /^\d{4}-\d{2}-\d{2}/.test(c.value || ''))) return false;
  const namePattern = nonEmpty.filter(c => /^[A-Z\u00C0-\u00D6\u00D8-\u00DE][a-zA-Z\u00C0-\u024F]+,\s/.test(c.value || '')).length;
  if (namePattern > nonEmpty.length * 0.4) return false;
  let matchCount = 0;
  for (const cell of nonEmpty) {
    const lower = (cell.value || '').toLowerCase();
    for (const kw of ALL_HEADER_KEYWORDS) {
      if (lower.includes(kw)) { matchCount++; break; }
    }
  }
  return matchCount >= Math.ceil(nonEmpty.length * 0.8);
}

/**
 * True se la riga è una nota del clerico (2 celle, seconda > 50 char) (D31).
 */
function isClericNote(cells) {
  const nonEmpty = cells.filter(c => c.value !== null);
  if (nonEmpty.length === 0) return false;
  if (nonEmpty.length === 2 && (nonEmpty[1].value || '').length > 50) return true;
  if (nonEmpty.length === 1 && (nonEmpty[0].value || '').length > 80) return true;
  return false;
}

// ────────────────────────────────────────────────────────────────────────────
// Segmentazione tabella in sezioni (header + righe dati) — gestisce D24
// Supporta file con più header (processetti: 2 sotto-tabelle)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Dato un array di righe (già estratte), segmenta in sezioni.
 * Ogni sezione = { header_cells, data_rows, notes }
 */
function segmentTable(allRows, filename) {
  const sections = [];
  let currentSection = null;
  const fileNotes = [];

  for (let i = 0; i < allRows.length; i++) {
    const cells = allRows[i];

    // Scarta legenda (D7)
    if (isLegendRow(cells)) continue;

    // Scarta separatore vuoto (D7)
    if (isEmptyRow(cells)) {
      // Se siamo già in una sezione, chiudiamo e resettiamo
      // (utile per separatori tra sotto-tabelle)
      continue;
    }

    // Nota del clerico (D31)
    if (isClericNote(cells)) {
      const noteText = cells.filter(c => c.value).map(c => c.value).join(' ');
      fileNotes.push(noteText);
      continue;
    }

    // Header row (D6/D17)
    if (isHeaderRow(cells)) {
      // Nuovo header → nuova sezione
      if (currentSection && currentSection.data_rows.length > 0) {
        sections.push(currentSection);
      }
      currentSection = {
        header_cells: cells,
        header_values: cells.map(c => c.value || ''),
        data_rows: [],
        notes: [],
      };

      // Alert D35: più di un header in file non-processetti
      if (sections.length > 0) {
        const actType = parseFilename(filename).act_type;
        if (actType !== 'pre_marriage') {
          appendAnomaly({
            type: 'multi_table_unexpected',
            file: filename,
            section_count: sections.length + 1,
          });
        }
      }
      continue;
    }

    // Riga dati normale
    if (currentSection) {
      currentSection.data_rows.push(cells);
    } else {
      // D25: file senza header riconoscibile — tutte le righe sono dati
      // Crea una sezione fittizia senza header
      currentSection = {
        header_cells: [],
        header_values: [],
        data_rows: [cells],
        notes: [],
        no_header: true,
      };
    }
  }

  // Chiude l'ultima sezione
  if (currentSection && (currentSection.data_rows.length > 0 || currentSection.no_header)) {
    sections.push(currentSection);
  }

  return { sections, fileNotes };
}

// ────────────────────────────────────────────────────────────────────────────
// Determinazione column_count e alert schema (D35)
// ────────────────────────────────────────────────────────────────────────────

const EXPECTED_COLUMN_COUNTS = {
  marriage:     [6, 7, 10],
  baptism:      [5],
  death:        [5, 7, 8],
  confirmation: [4, 5, 6],
  census:       [4, 5, 6, 7],
  fiscal_census:[4, 5, 6],
  pre_marriage: [5, 7],
  birth_index:  [3, 4, 5],
  death_index:  [3, 4, 5],
  land_register:[4, 5],
  clerical_list:[2],
};

function checkColumnCount(actType, colCount, filename, header) {
  const expected = EXPECTED_COLUMN_COUNTS[actType];
  if (!expected) return;
  if (header.length === 0 && colCount < 5) return;
  if (!expected.includes(colCount)) {
    appendAnomaly({
      type: 'unknown_column_count',
      file: filename,
      act_type: actType,
      cols: colCount,
      expected,
      header,
    });
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Parsing HTML completo di un file
// ────────────────────────────────────────────────────────────────────────────

/**
 * Parsa un file HTML e restituisce struttura pronta per l'inserimento in DB.
 * @returns { sourceMeta, tables: [{ header, rows, section_index }], notes }
 */
export function parseHtmlFile(filename, htmlContent) {
  const meta = parseFilename(filename);
  const dom = new JSDOM(htmlContent);
  const doc = dom.window.document;

  // Trova la tabella principale (prima <table> con border="1")
  let mainTable = doc.querySelector('table[border="1"]');
  if (!mainTable) {
    // Fallback: prendi la prima tabella qualsiasi
    mainTable = doc.querySelector('table');
  }

  if (!mainTable) {
    appendAnomaly({ type: 'empty_table', file: filename, reason: 'nessuna tabella trovata' });
    return { sourceMeta: meta, tables: [], notes: [] };
  }

  // Estrae tutte le <tr>
  const trs = Array.from(mainTable.querySelectorAll('tr'));
  const allRows = trs.map(tr => extractRow(tr));

  // Segmenta in sezioni (gestisce D24 — doppia sotto-tabella)
  const { sections, fileNotes } = segmentTable(allRows, filename);

  if (sections.length === 0) {
    appendAnomaly({ type: 'empty_table', file: filename, reason: 'nessuna sezione dopo segmentazione' });
    return { sourceMeta: meta, tables: [], notes: fileNotes };
  }

  // Costruisce struttura tabelle
  const tables = sections.map((section, idx) => {
    const colCount = section.header_values.length || (section.data_rows[0]?.length || 0);

    // Check schema colonne (D35)
    if (meta.act_type) {
      checkColumnCount(meta.act_type, colCount, filename, section.header_values);
    }

    // Verifica keyword header sconosciute (D35)
    if (!section.no_header) {
      for (const kw of section.header_values) {
        if (!kw) continue;
        const lower = kw.toLowerCase();
        let recognized = false;
        for (const k of ALL_HEADER_KEYWORDS) {
          if (lower.includes(k)) { recognized = true; break; }
        }
        if (!recognized) {
          appendAnomaly({
            type: 'unknown_header_keyword',
            file: filename,
            keyword: kw,
            section: idx,
          });
        }
      }
    }

    // Costruisce le righe in formato raw_cells JSON
    const rows = section.data_rows.map((cells, rowIdx) => {
      // Alert riga troppo larga (D35)
      if (cells.length > colCount + 3) {
        appendAnomaly({ type: 'row_too_wide', file: filename, row_index: rowIdx, cols: cells.length });
      }

      // Costruisce raw_cells: array di { col_index, value, is_blue }
      const raw_cells = cells.map((cell, colIdx) => ({
        col_index: colIdx,
        col_name: section.header_values[colIdx] || null,
        value: cell.value,
        is_blue: cell.is_blue || false,
      }));

      return {
        row_index: rowIdx,
        raw_cells,
        is_empty: cells.every(c => c.value === null),
      };
    }).filter(r => !r.is_empty);

    return {
      section_index: idx,
      header: section.header_values,
      no_header: section.no_header || false,
      col_count: colCount,
      rows,
    };
  });

  return { sourceMeta: meta, tables, notes: fileNotes };
}

// ────────────────────────────────────────────────────────────────────────────
// Inserimento DB
// ────────────────────────────────────────────────────────────────────────────

/**
 * Inserisce raw_source, raw_table[], raw_row[] per un file parsato.
 * Usa transazione per atomicità.
 */
export async function insertParsedFile(filename, htmlContent) {
  const { sourceMeta, tables, notes } = parseHtmlFile(filename, htmlContent);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // ── raw_source ──────────────────────────────────────────────────────────
    const sourceRes = await client.query(`
      INSERT INTO raw.raw_source (
        filename,
        url,
        locality_raw,
        parish_raw,
        act_type_raw,
        act_type,
        year_start,
        year_end,
        is_index,
        filename_part,
        filename_unparsed,
        notes,
        scraped_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
      ON CONFLICT (filename) DO UPDATE SET
        scraped_at = NOW(),
        notes = EXCLUDED.notes
      RETURNING id
    `, [
      filename,
      null,  // url: verrà aggiornato dal crawler se necessario
      sourceMeta.locality_raw,
      sourceMeta.parish_raw,
      sourceMeta.act_type_raw,
      sourceMeta.act_type,
      sourceMeta.year_start,
      sourceMeta.year_end,
      sourceMeta.is_index,
      sourceMeta.filename_part,
      sourceMeta.filename_unparsed,
      notes.length > 0 ? JSON.stringify(notes) : null,
    ]);

    const sourceId = sourceRes.rows[0].id;

    // Rimuove raw_table/raw_row esistenti (re-ingestion)
    await client.query('DELETE FROM raw.raw_row WHERE raw_table_id IN (SELECT id FROM raw.raw_table WHERE raw_source_id = $1)', [sourceId]);
    await client.query('DELETE FROM raw.raw_table WHERE raw_source_id = $1', [sourceId]);

    // ── raw_table + raw_row ──────────────────────────────────────────────────
    for (const table of tables) {
      const tableRes = await client.query(`
        INSERT INTO raw.raw_table (
          raw_source_id,
          section_index,
          header_json,
          col_count,
          no_header,
          row_count
        ) VALUES ($1,$2,$3,$4,$5,$6)
        RETURNING id
      `, [
        sourceId,
        table.section_index,
        JSON.stringify(table.header),
        table.col_count,
        table.no_header,
        table.rows.length,
      ]);

      const tableId = tableRes.rows[0].id;

      // Inserimento righe in batch (chunked per evitare query troppo grandi)
      const CHUNK = 500;
      for (let i = 0; i < table.rows.length; i += CHUNK) {
        const chunk = table.rows.slice(i, i + CHUNK);
        if (chunk.length === 0) continue;

        const values = [];
        const params = [];
        let p = 1;

        for (const row of chunk) {
          values.push(`($${p++},$${p++},$${p++})`);
          params.push(tableId, row.row_index, JSON.stringify(row.raw_cells));
        }

        await client.query(
          `INSERT INTO raw.raw_row (raw_table_id, row_index, raw_cells) VALUES ${values.join(',')}`,
          params
        );
      }
    }

    await client.query('COMMIT');

    const totalRows = tables.reduce((s, t) => s + t.rows.length, 0);
    return { sourceId, tables: tables.length, rows: totalRows };

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Runner principale: processa tutti i file in ./data/html/
// ────────────────────────────────────────────────────────────────────────────

export async function runParser(connectionString, dataDir = './data/html') {
  initDb(connectionString);

  const files = fs.readdirSync(dataDir).filter(f => /\.html?$/i.test(f));
  console.log(`[parser] ${PARSER_VERSION} — ${files.length} file da processare in ${dataDir}`);

  let processed = 0, errors = 0;
  const total = files.length;

  for (let i = 0; i < files.length; i++) {
    const filename = files[i];
    const filePath = path.join(dataDir, filename);
    const pct = ((i + 1) / total * 100).toFixed(1);
    const bar = '█'.repeat(Math.round((i + 1) / total * 20)).padEnd(20, '░');
    process.stdout.write(`\r[parser] [${bar}] ${pct}% (${i + 1}/${total}) ${filename.slice(0, 40).padEnd(40)}`);

    let html;
    try {
      html = fs.readFileSync(filePath, 'latin1');
    } catch (err) {
      console.error(`[parser] ✗ Lettura file: ${err.message}`);
      appendAnomaly({ type: 'encoding_error', file: filename, error: err.message });
      errors++;
      continue;
    }

    try {
      const result = await insertParsedFile(filename, html);
      console.log(`[parser] ✓ ${filename}: ${result.tables} tabelle, ${result.rows} righe`);
      processed++;
    } catch (err) {
      console.error(`[parser] ✗ DB insert ${filename}: ${err.message}`);
      appendAnomaly({ type: 'db_error', file: filename, error: err.message });
      errors++;
    }
  }

  await pool.end();

  process.stdout.write('\n');
  console.log('[parser] ────────────────────────────────');
  console.log(`[parser] Completato: ${processed} ok, ${errors} errori`);

  return { total: files.length, processed, errors };
}

// ────────────────────────────────────────────────────────────────────────────
// Costruisce DATABASE_URL dai componenti POSTGRES_* del .env
// Priorità: DATABASE_URL esplicita > componenti singoli > default fallback
// ────────────────────────────────────────────────────────────────────────────

export function buildDbUrl() {
  // Se DATABASE_URL è già impostata e coerente, usala
  if (process.env.DATABASE_URL) {
    // Verifica che non usi le credenziali placeholder di default
    const url = process.env.DATABASE_URL;
    const isPlaceholder = url.includes('genealogia:genealogia@') || url.includes('user:password@');
    if (!isPlaceholder) return url;
  }

  // Costruisce dai componenti individuali (più affidabile)
  const user     = process.env.POSTGRES_USER     || 'genealogia_user';
  const password = process.env.POSTGRES_PASSWORD || '';
  const host     = process.env.POSTGRES_HOST     || 'localhost';
  const port     = process.env.POSTGRES_PORT     || '5432';
  const db       = process.env.POSTGRES_DB       || 'genealogia';

  const built = `postgres://${user}:${encodeURIComponent(password)}@${host}:${port}/${db}`;
  console.log(`[parser] DATABASE_URL costruita da POSTGRES_*: postgres://${user}:***@${host}:${port}/${db}`);
  return built;
}

// Esecuzione diretta: node src/parser.js
if (process.argv[1] && process.argv[1].endsWith('parser.js')) {
  const DB_URL   = buildDbUrl();
  const DATA_DIR = process.env.DATA_DIR || './data/html';

  runParser(DB_URL, DATA_DIR).catch(err => {
    console.error('[parser] ERRORE fatale:', err);
    process.exit(1);
  });
}
