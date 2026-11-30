/**
 * cleaner.js — Fase 2: Raw → Clean layer
 *
 * Legge raw.raw_row (con raw_table e raw_source) e popola:
 *   clean.clean_act           — un atto normalizzato per ogni raw_row
 *   clean.clean_person_mention — ogni persona citata nell'atto
 *
 * Decisioni applicate: D1–D54, D111, D112, D119 (vedere PROGETTO_STATO.md)
 * Nomi colonne post-migration V004–V006, V010:
 *   raw_table.raw_source_id, section_index, header_json, row_count
 *   raw_row.raw_table_id
 *
 * Uso:
 *   node src/cleaner.js              # elabora tutto il raw layer
 *   node src/cleaner.js --dry-run    # simula senza scrivere sul DB
 *   node src/cleaner.js --act-type marriage  # solo un tipo atto
 *   node src/cleaner.js --limit 500  # primi N raw_row (debug)
 */

import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;

// ─── Configurazione ────────────────────────────────────────────────────────

export const CLEANER_VERSION = 'v5'; // D164: estrazione formule trinomie "X fu Y e Z" (nonni)

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    'postgresql://genealogia_user:genealogia_pass@localhost:5433/genealogia',
});

const args      = process.argv.slice(2);
const DRY_RUN   = args.includes('--dry-run');
const ACT_FILTER = (() => { const i = args.indexOf('--act-type'); return i >= 0 ? args[i + 1] : null; })();
const LIMIT      = (() => { const i = args.indexOf('--limit');    return i >= 0 ? parseInt(args[i + 1]) : null; })();
const BATCH_SIZE = 200;

// ─── Lookup tables ─────────────────────────────────────────────────────────

// D36 — varianti genitore ignoto (normalizzate nel Clean, non nel Raw)
const UNKNOWN_PARENT_PATTERNS = [
  /^nn$/i,
  /^ignot[oa]$/i,
  /^sconosciut[oa]/i,
  /^padre\s+illegittimo$/i,
  /^incognit[oa]$/i,
  /^figlio\s+naturale$/i,
  /^figlia\s+naturale$/i,
];

// D21 — trovatelli: pattern su cognome
const FOUNDLING_SURNAME_PATTERNS = [/^espost[oa]$/i, /^incognit[oa]$/i, /^n$/i];

// Valori ammessi per role_enum (V002)
const VALID_ROLES = new Set([
  'subject', 'groom', 'bride', 'deceased', 'baptized', 'confirmed',
  'father', 'mother', 'spouse', 'godfather', 'godmother', 'witness',
  'deceased_relative', 'inhabitant', 'tenant', 'cleric',
]);

// Pattern date (D12, RICOGNIZIONE §5) — ordine: dal più specifico al più generico
const DATE_PATTERNS = [
  // YYYY-MM-DD (DD) — battesimo + data nascita tra parentesi
  { re: /^(\d{4})-(\d{2})-(\d{2})\s*\((\d{1,2})\)$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: +m[3], birth_day: +m[4], flags: [],
  }) },
  // YYYY-MM-00 — DEVE stare PRIMA di YYYY-MM-DD generico (che matcherebbe "00" come day=0)
  { re: /^(\d{4})-(\d{2})-00$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: null, flags: ['date_missing'],
  }) },
  // YYYY-MM-DD
  { re: /^(\d{4})-(\d{2})-(\d{2})$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: +m[3], flags: [],
  }) },
  // YYYY-MM-?? o YYYY-MM-D?
  { re: /^(\d{4})-(\d{2})-[?d]\?$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: null, flags: ['uncertain_day'],
  }) },
  // YYYY-MM -?? (con spazio)
  { re: /^(\d{4})-(\d{2})\s+-\?\?$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: null, flags: ['uncertain_day'],
  }) },
  // YYYY-MM- (troncato)
  { re: /^(\d{4})-(\d{2})-$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: null, flags: ['date_missing'],
  }) },
  // YYYY-
  { re: /^(\d{4})-$/, fn: (m) => ({
    year: +m[1], month: null, day: null, flags: ['date_missing'],
  }) },
  // 18??-MM-DD
  { re: /^18\?\?-(\d{2})-(\d{2})$/, fn: (m) => ({
    year: null, month: +m[1], day: +m[2], flags: ['uncertain'],
  }) },
  // YYYY-YYYY (range — registri perduti §9.1)
  { re: /^(\d{4})-(\d{4})$/, fn: (m) => ({
    year: +m[1], month: null, day: null, flags: ['range'],
  }) },
  // Range giorni YYYY-MM-DD/DD (cresime su più giorni) — prende la prima data
  { re: /^(\d{4})-(\d{2})-(\d{2})[/,].*$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: +m[3], flags: ['range'],
  }) },
  // Formato invertito DD-MM-YYYY o D-M-YYYY (trovato in cresime antiche)
  { re: /^(\d{1,2})-(\d{1,2})-(\d{4})$/, fn: (m) => ({
    year: +m[3], month: +m[2], day: +m[1], flags: [],
  }) },
  // Range giorni YYYY-MM-DD/DD (cresime su più giorni) — prende la prima data
  { re: /^(\d{4})-(\d{2})-(\d{2})[/,].*$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: +m[3], flags: ['range'],
  }) },
  // YYYY-MM-D — giorno a 1 cifra (es. "1809-03-3")
  { re: /^(\d{4})-(\d{2})-(\d{1,2})$/, fn: (m) => ({
    year: +m[1], month: +m[2], day: +m[3], flags: [],
  }) },
  // Formato invertito DD-MM-YYYY o D-M-YYYY (cresime antiche)
  { re: /^(\d{1,2})-(\d{1,2})-(\d{4})$/, fn: (m) => ({
    year: +m[3], month: +m[2], day: +m[1], flags: [],
  }) },
  // Anno 2 cifre con incertezza — PRIMA del pattern 4 cifre per evitare falsi match
  { re: /^(\d{2})\(\??\)$/, fn: (m) => ({
    year: 1800 + +m[1], month: null, day: null,
    flags: ['uncertain', 'reconstructed'], reconstructed: true,
  }) },
  // YYYY solo — PRIMA di 2 cifre
  { re: /^(\d{4})$/, fn: (m) => ({
    year: +m[1], month: null, day: null, flags: [],
  }) },
  // Anno 2 cifre (D29 — registri civili)
  { re: /^(\d{2})$/, fn: (m) => ({
    year: 1800 + +m[1], month: null, day: null,
    flags: ['reconstructed'], reconstructed: true,
  }) },
];

// ─── Column mapping per tipo atto ──────────────────────────────────────────
// Chiavi: keyword lowercase come appaiono in header_json dal parser v5.
// Valori speciali non-persona: '__household_number__', '__family_relation__'

const COLUMN_ROLES = {
  marriage: {
    'sposo':            'groom',
    'sposa':            'bride',
    'genitori sposo':   'father',     // splitting → father + mother
    'genitori sposa':   'father',     // idem
    'testimoni':        'witness',
    'testimoni / particolarità': 'witness',  // variante colonna unificata
    // Indice matrimoni civile Reggio 6 col (no_header)
    'padre sposo':      'father',
    'padre sposa':      'father',
    // Variante civile 10 col (RICOGNIZIONE §2.1 variante B)
    // età sposo (col 2) e età sposa (col 6) — gestite separatamente sotto (D135)
    'eta':              '__groom_bride_age__', // senza accento
    'età':              '__groom_bride_age__',
    'nato/dom.':        '__ignore__',
    'nata/dom.':        '__ignore__',
    'luogo':            '__ignore__', // matrimoni segreti (D53)
  },
  baptism: {
    'padre':                           'father',
    'madre':                           'mother',
    'battezzato':                      'baptized',
    'bambino':                         'baptized',  // D20
    'padrino/madrina e particolarità': 'godfather',
    'padrino':                         'godfather',
    'madrina':                         'godmother',
  },
  death: {
    'defunto':  'deceased',
    'socio di': 'spouse',
    'padre':    'father',
    'madre':    'mother',
  },
  confirmation: {
    'cresimato/a':                     'confirmed',
    'cresimato':                       'confirmed',
    'padre':                           'father',
    'madre':                           'mother',
    'padrino/madrina e particolarità': 'godfather',
    'padrino/madrina':                 'godfather', // variante senza "e particolarità"
    'padrino':                         'godfather',
    'madrina':                         'godmother',
    'età':                             '__ignore__', // variante 6 col con età
    'eta':                             '__ignore__',
  },
  census: {
    'abitante':    'inhabitant',
    'relazione':   '__family_relation__',
    'realzione':   '__family_relation__',  // D51 — errore tipografico curatore
    'numero casa': '__household_number__',
    'famiglia':    '__household_number__',
  },
  fiscal_census: {
    'abitante':     'inhabitant',
    'famiglia':     'inhabitant',   // variante colonna (catasto onciario, §2.8)
    'censato':      'inhabitant',
    'relazione':    '__family_relation__',
    'realzione':    '__family_relation__',
    'numero':       '__household_number__',
    'no.':          '__household_number__',
    'professione':  '__ignore__',   // già in header, non è una menzione persona
    'paga':         '__ignore__',
    'eta':          '__ignore__',   // età — già estratta dal cleaner separatamente
    'età':          '__ignore__',
  },
  pre_marriage: {
    'padre':               'father',
    'madre':               'mother',
    'bambino/a - sposo/a': 'subject',
    'defunto':             'deceased_relative',
  },
  birth_index: {
    'cognome, nome':   'subject',
    'nato/nata':       'subject',  // variante
    'data nascità':    '__date__', // gestita separatamente
    'padre':           'father',
    'madre':           'mother',
  },
  death_index: {
    'defunto':        'deceased',
    'nato/nata':      'subject',   // variante birth_index con header
    'padre':          'father',
    'madre':          'mother',
  },
  clerical_list: {
    'nome': 'cleric',
  },
  land_register: {
    'tenente': 'tenant',
  },
};

// ─── Parsing utilities (esportate per i test) ──────────────────────────────

/** Normalizza valore cella grezzo: null / "|" / "…………" / "-----" → null */
export function norm(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (s === '' || s === '|' || s === '…………' || s === '……….' || s === '……….') return null;
  if (/^-{4,}$/.test(s)) return null;
  return s;
}

/** Ritorna true se il valore era illeggibile (---------) */
export function isIllegible(v) {
  if (v == null) return false;
  return /^-{4,}$/.test(String(v).trim());
}

/**
 * Parsing data grezza → { year, month, day, date_iso, flags[], birth_day?, reconstructed }
 * D12, RICOGNIZIONE §5
 */
export function parseDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;

  if (/senza\s+data|manca/i.test(s))
    return { year: null, month: null, day: null, date_iso: null, flags: ['date_missing'] };
  if (/^[.…]{4,}$/.test(s))
    return { year: null, month: null, day: null, date_iso: null, flags: ['illegible'] };
  if (/^\(?\?\)\s*$/.test(s))
    return { year: null, month: null, day: null, date_iso: null, flags: ['uncertain'] };

  for (const { re, fn } of DATE_PATTERNS) {
    const m = s.match(re);
    if (!m) continue;
    const r = fn(m);

    // Verifica date impossibili (D22) — flagga senza correggere
    let impossible = false;
    if (r.year && r.month && r.day) {
      // Mese fuori range (es. "1889-23-03" = dato con mese e giorno invertiti)
      if (r.month < 1 || r.month > 12) {
        impossible = true;
        r.flags = [...(r.flags || []), 'date_impossible'];
      } else {
        const maxDay = new Date(r.year, r.month, 0).getDate();
        if (r.day > maxDay) {
          impossible = true;
          r.flags = [...(r.flags || []), 'date_impossible'];
        }
      }
    }

    const date_iso = (r.year && r.month && r.day && !impossible)
      ? `${String(r.year).padStart(4, '0')}-${String(r.month).padStart(2, '0')}-${String(r.day).padStart(2, '0')}`
      : null;

    return { ...r, date_iso, flags: r.flags || [] };
  }

  return { year: null, month: null, day: null, date_iso: null, flags: ['uncertain'] };
}

/**
 * Parsing età — D11, RICOGNIZIONE §6
 * Ritorna { age_days, age_unit }
 */
export function parseAge(raw) {
  if (!raw) return { age_days: null, age_unit: null };
  const s = String(raw).trim();

  const g = s.match(/^(\d+)\s*g$/i);
  if (g) return { age_days: +g[1], age_unit: 'days' };

  const mo = s.match(/^(\d+)\s*m$/i);
  if (mo) return { age_days: Math.round(+mo[1] * 30.44), age_unit: 'months' };

  const y = s.match(/^(\d+)$/);
  if (y) return { age_days: +y[1] * 365, age_unit: 'years' };

  return { age_days: null, age_unit: null };
}

/**
 * Estrae il marcatore "fu" (D10, RICOGNIZIONE §4)
 * Ritorna { nameClean, isFu, fuPosition }
 */
export function parseFu(raw) {
  if (!raw) return { nameClean: raw, isFu: false, fuPosition: null };
  let s = String(raw).trim();
  let isFu = false, fuPosition = null;

  if (/^fu\s+/i.test(s)) {
    isFu = true; fuPosition = 'pre';
    s = s.replace(/^fu\s+/i, '').trim();
  }
  if (/\s+fu\.?\s*$/i.test(s)) {
    isFu = true; fuPosition = fuPosition ? 'both' : 'post';
    s = s.replace(/\s+fu\.?\s*$/i, '').trim();
  }

  return { nameClean: s, isFu, fuPosition };
}

/**
 * Estrae le formule genealogiche estese trinomie "X fu Y e Z W" (D164).
 *
 * Pattern dominante nei registri parrocchiali calabresi:
 *
 *   "Domenico fu Stefano e Maria Puliti"
 *      ↑          ↑           ↑      ↑
 *   parent   grandfather   gm.first  gm.last
 *
 * Riconosce anche le varianti:
 *   "Cognome, Nome fu Padre e Madre Cognome"
 *   "Cognome, Nome del fu Padre e Madre"        (variante con "del")
 *   "Nome fu Padre ed Anna ..."                  (ed davanti a vocale)
 *   "Giuseppe fu Gio.Battista e Anna Maria"      (nomi composti)
 *
 * NON matcha (questi rimangono gestiti da parseFu come marker defunto):
 *   "Caridi, Antonio fu"     → defunto post
 *   "Caridi, Antonio fu."    → defunto post
 *   "fu Domenico"            → defunto pre
 *
 * Distinzione critica: il "fu" trinomio NON marca la persona come defunta —
 * introduce solo i nonni. Il parser standard parseFu interpretava
 * erroneamente "Domenico fu Stefano e Maria Puliti" come "Domenico defunto"
 * più residuo da scartare, corrompendo l'estrazione del cognome del padre.
 *
 * Ritorna {
 *   isExtended: bool,
 *   parentName: string,         // testo del genitore, da passare a parseFu/parseName
 *   grandfatherFirst: string,   // nome del nonno (mai cognome — non presente nel pattern)
 *   grandmotherFirst: string,   // nome della nonna
 *   grandmotherLast: string|null  // cognome della nonna se presente
 * }
 */
export function parseExtendedParentage(raw) {
  const NULL_RESULT = {
    isExtended: false,
    parentName: raw,
    grandfatherFirst: null,
    grandmotherFirst: null,
    grandmotherLast: null,
  };
  if (!raw || typeof raw !== 'string') return NULL_RESULT;

  const s = raw.trim().replace(/\.+$/, '').trim();  // tollera punto finale

  // Token nome italiano: lettera maiuscola accentata o no, seguita da
  // lettere minuscole/accentate/apostrofi/punti (per nomi tipo Gio.Battista).
  const SINGLE = "[A-ZÀ-Ý][\\w.'àèéìòùÀ-Ý]+";
  // Token "nome a 1 o 2 parole" (per nonno/nonna composti tipo Anna Maria)
  const NAME = `${SINGLE}(?:\\s+${SINGLE})?`;

  // Strategia per disambiguare "Maria Puliti" (nonna+cognome) da "Anna Maria" (nonna composta):
  // proviamo PRIMA la versione con cognome esplicito (nonna a 1 parola + cognome),
  // poi se non matcha proviamo la versione senza cognome (nonna fino a 2 parole).
  //
  // Pattern A: PARENT (del)? fu GRANDFATHER (e|ed) GRANDMOTHER_FIRST GRANDMOTHER_LAST
  //   "Domenico fu Stefano e Maria Puliti"      → gm.first=Maria, gm.last=Puliti
  //   "Pietro fu Antonio ed Angela Tigano"      → gm.first=Angela, gm.last=Tigano
  //
  // Pattern B: PARENT (del)? fu GRANDFATHER (e|ed) GRANDMOTHER_NAME
  //   "Antonio fu Pietro e Caterina"            → gm.first=Caterina, gm.last=null
  //   "Giuseppe fu Gio.Battista e Anna Maria"   → gm.first=Anna Maria, gm.last=null

  const RE_WITH_LAST = new RegExp(
    `^(.+?)\\s+(?:del\\s+)?fu\\s+(${NAME})\\s+(?:e|ed)\\s+(${SINGLE})\\s+(${SINGLE})\\s*$`
  );
  const RE_NO_LAST = new RegExp(
    `^(.+?)\\s+(?:del\\s+)?fu\\s+(${NAME})\\s+(?:e|ed)\\s+(${NAME})\\s*$`
  );

  // Prova prima il pattern con cognome esplicito (4 catture)
  let m = s.match(RE_WITH_LAST);
  if (m) {
    const parentName = m[1].trim();
    if (parentName && !/^fu$/i.test(parentName)) {
      return {
        isExtended: true,
        parentName,
        grandfatherFirst: m[2].trim(),
        grandmotherFirst: m[3].trim(),
        grandmotherLast: m[4].trim(),
      };
    }
  }

  // Fallback al pattern senza cognome (3 catture)
  m = s.match(RE_NO_LAST);
  if (m) {
    const parentName = m[1].trim();
    if (parentName && !/^fu$/i.test(parentName)) {
      return {
        isExtended: true,
        parentName,
        grandfatherFirst: m[2].trim(),
        grandmotherFirst: m[3].trim(),
        grandmotherLast: null,
      };
    }
  }

  return NULL_RESULT;
}

/**
 * Estrae cognome e nome da "Cognome, Nome"
 * Ritorna { last, first }
 */
export function parseName(raw) {
  if (!raw) return { last: null, first: null };
  const s = String(raw).trim();
  const i = s.indexOf(',');
  if (i > 0) return { last: s.slice(0, i).trim() || null, first: s.slice(i + 1).trim() || null };
  return { last: null, first: s || null };
}

/**
 * Verifica se una stringa è un genitore ignoto (D36)
 */
export function isUnknownParent(s) {
  if (!s) return false;
  return UNKNOWN_PARENT_PATTERNS.some((re) => re.test(s.trim()));
}

/**
 * Splitting genitori senza <br> (D32, §9.22)
 * "Cognome1, Nome1  Cognome2, Nome2" → ["Cognome1, Nome1", "Cognome2, Nome2"]
 */
export function splitParentsNoBreak(raw) {
  if (!raw) return [null, null];
  const s = String(raw).trim();

  if (s.includes(' | ')) {
    const parts = s.split(' | ');
    return [parts[0]?.trim() || null, parts[1]?.trim() || null];
  }

  const m = s.match(/\s+([A-ZÀÈÌÒÙÁÉÍÓÚ][a-zàèìòùáéíóú'\-]+,\s)/);
  if (m) {
    const idx = s.indexOf(m[0]) + 1;
    return [s.slice(0, idx).trim() || null, s.slice(idx).trim() || null];
  }

  return [s, null];
}

// ─── Funzioni interne ──────────────────────────────────────────────────────

function isFoundling(surname) {
  if (!surname) return false;
  return FOUNDLING_SURNAME_PATTERNS.some((re) => re.test(surname.trim()));
}

function parseConfirmationName(raw) {
  if (!raw) return { name: null, confirmationName: null };
  const m = String(raw).match(/mutato\s+nome\s+(\S+)/i);
  if (!m) return { name: raw, confirmationName: null };
  return { name: raw.replace(/mutato\s+nome\s+\S+/i, '').trim(), confirmationName: m[1] };
}

function parseParticulars(raw) {
  const base = { is_reconstructed: false, has_consanguinity: false, has_legitimation: false,
                  has_violent_death: false, has_latin_text: false, cause_of_death_raw: null };
  if (!raw) return base;
  return {
    is_reconstructed:  /deposizione\s+giurata/i.test(raw),
    has_consanguinity: /consanguineit|affinit[àa]/i.test(raw),
    has_legitimation:  /legittimato|legittimata/i.test(raw),
    has_violent_death: /morte\s+violenta|ucciso|uccisa|ob\s+flagellam|precipit|correptus/i.test(raw),
    has_latin_text:    /\b(ob|fuit|dum|retu\s+letaliter|in\s+loco\s+dict)\b/i.test(raw),
    cause_of_death_raw: /morte|uccis|precipit|correptus|flagellam|carcere|rocca|disgraziat/i.test(raw) ? raw : null,
  };
}

function buildBirthDate(dp) {
  if (!dp.year || !dp.month || !dp.birth_day) return null;
  // Verifica che la data di nascita sia valida prima di costruire la stringa ISO
  const maxDay = new Date(dp.year, dp.month, 0).getDate();
  if (dp.birth_day > maxDay) return null;
  return `${String(dp.year).padStart(4, '0')}-${String(dp.month).padStart(2, '0')}-${String(dp.birth_day).padStart(2, '0')}`;
}

function detectCrossRef(cellsBlue) {
  if (!Array.isArray(cellsBlue)) return false;
  return cellsBlue.some((b) => b === true);
}

function buildParentMentions(cellNorm, colName, act, mentions, cellBlue = false) {
  if (!cellNorm) return;
  const isGroom = colName.includes('sposo');
  const [fRaw, mRaw] = splitParentsNoBreak(cellNorm);
  if (fRaw) mentions.push(buildMention(fRaw, 'father', { act, subRole: isGroom ? 'of_groom' : 'of_bride', cellBlue }));
  if (mRaw) mentions.push(buildMention(mRaw, 'mother', { act, subRole: isGroom ? 'of_groom' : 'of_bride', cellBlue }));
}

function buildMultipleMentions(cellNorm, role, act, mentions, cellBlue = false) {
  if (!cellNorm) return;
  for (const part of cellNorm.split(' | ').map((s) => s.trim()).filter(Boolean)) {
    mentions.push(buildMention(part, role, { act, cellBlue }));
  }
}

function buildMention(cellRaw, role, { act, illegible = false, subRole = null, cellBlue = false }) {
  if (!VALID_ROLES.has(role)) throw new Error(`Role non valido: ${role}`);

  // D164: tenta prima il parsing della formula trinomia "X fu Y e Z W".
  // Se matcha, NON è un defunto: il "fu" introduce solo i nonni.
  // Solo se NON matcha, applica il parseFu standard (marker defunto).
  const inputText = illegible ? null : cellRaw;
  const extended = parseExtendedParentage(inputText);

  let nameClean, isFu, fuPosition;
  let grandfatherFirst = null, grandmotherFirst = null, grandmotherLast = null;
  let extendedFormula = false;

  if (extended.isExtended) {
    // Formula trinomia riconosciuta: il parent è considerato vivo
    // (il "fu" si riferisce ai nonni, non al parent stesso).
    // Si applica comunque parseFu sul nome del parent perché potrebbe
    // contenere un secondo "fu" finale (es. "Domenico fu Stefano e Maria fu" —
    // raro ma possibile).
    const fuOnParent = parseFu(extended.parentName);
    nameClean = fuOnParent.nameClean;
    isFu = fuOnParent.isFu;
    fuPosition = fuOnParent.fuPosition;
    grandfatherFirst = extended.grandfatherFirst;
    grandmotherFirst = extended.grandmotherFirst;
    grandmotherLast = extended.grandmotherLast;
    extendedFormula = true;
  } else {
    // Pattern non-trinomio: comportamento storico parseFu (marker defunto)
    const fuResult = parseFu(inputText);
    nameClean = fuResult.nameClean;
    isFu = fuResult.isFu;
    fuPosition = fuResult.fuPosition;
  }

  const unknownP = isUnknownParent(nameClean);

  let nameLast = null, nameFirst = null, foundling = false;
  if (!unknownP && nameClean && !illegible) {
    const p = parseName(nameClean);
    nameLast  = p.last;
    nameFirst = p.first;
    foundling = isFoundling(nameLast);
  }

  let confirmationName = null;
  if (role === 'confirmed' && nameClean) {
    const { name, confirmationName: cn } = parseConfirmationName(nameClean);
    if (cn) {
      confirmationName = cn;
      const rep = parseName(name);
      nameLast  = rep.last;
      nameFirst = rep.first;
    }
  }

  return {
    act_id: null,
    role,
    role_detail:        subRole,
    name_raw:           cellRaw,
    name_last:          nameLast,
    name_first:         nameFirst,
    name_raw_clean:     nameClean,
    grandfather_first:  grandfatherFirst,    // D164
    grandmother_first:  grandmotherFirst,    // D164
    grandmother_last:   grandmotherLast,     // D164
    extended_formula:   extendedFormula,     // D164
    is_deceased:        isFu,
    fu_position:        fuPosition,
    confirmation_name:  confirmationName,
    unknown_parent:     unknownP,
    unknown_parent_raw: unknownP ? cellRaw : null,
    foundling,
    illegitimate:       false,
    is_cross_ref:       cellBlue || act.has_cross_ref,
    name_illegible:     illegible,
    name_uncertain:     cellRaw ? /\(\?\)/.test(cellRaw) : false,
    age_raw:            null,
    age_days:           null,
    age_unit:           null,
    family_relation:    null,
    birthplace_raw:     null,
    domicile_raw:       null,
    legitimated_child_name:  null,
    processetto_relation:    null,
    processetto_year:        null,
    land_payment_raw:        null,
    land_description:        null,
  };
}

// ─── Core transformer ─────────────────────────────────────────────────────

// sanitizeDate — valida che una stringa ISO sia una data reale prima dell'INSERT.
// Blocca date con mese/giorno impossibili (es. "1757-20-22") che passano parseDate
// ma causano errore PostgreSQL "date/time field value out of range".
function sanitizeDate(s) {
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [, y, mo, d] = m.map(Number);
  if (mo < 1 || mo > 12) return null;
  const maxDay = new Date(y, mo, 0).getDate();
  if (d < 1 || d > maxDay) return null;
  return s;
}


function transformRow(row, source, table) {
  // Normalizza act_type: valori raw non mappati dal parser (es. "catasto" → "fiscal_census")
  const ACT_TYPE_NORMALIZE = {
    'catasto':           'fiscal_census',
    'catastoonciario':   'fiscal_census',
    'statodifamiglia':   'census',
    'statodelleanime':   'census',
    'robbaindomanio':    'land_register',
    'sinodo':            'clerical_list',
    'clerici':           'clerical_list',
    'nati':              'birth_index',
    'morti':             'death_index',
  };
  const actType  = ACT_TYPE_NORMALIZE[source.act_type] ?? source.act_type;
  const rawCells = row.raw_cells;
  // Normalizza header in lowercase — il parser v5 salva con case misto (es. "Padre", "Madre")
  let header = Array.isArray(table.header_json)
    ? table.header_json.map((h) => (h ? h.toLowerCase().trim() : h))
    : [];

  // Fallback posizionale per file senza header (D25)
  // birth_index: col0=soggetto, col1=padre, col2=madre, col3=anno, col4=numero_atto
  // death_index: col0=defunto, col1=padre, col2=madre, col3=anno, col4=numero_atto
  if (header.length === 0 && actType === 'birth_index') {
    header = ['cognome, nome', 'padre', 'madre', 'anno', 'numero atto'];
  }
  if (header.length === 0 && actType === 'marriage') {
    const rawLen = Array.isArray(rawCells) ? rawCells.length : 0;
    if (rawLen === 4) {
      // Indice decennale matrimoni Reggio (reggiomatrimoni*.htm) — header <th> non rilevato
      header = ['sposo', 'sposa', 'anno', 'numero atto'];
    } else if (rawLen === 6) {
      // Variante indice civile con genitori
      header = ['sposo', 'padre sposo', 'sposa', 'padre sposa', 'anno', 'numero atto'];
    } else if (rawLen === 10) {
      // Variante civile 10 col (RICOGNIZIONE §2.1 variante B)
      header = ['data', 'sposo', 'età', 'nato/dom.', 'genitori sposo', 'sposa', 'età', 'nata/dom.', 'genitori sposa', 'particolarità'];
    } else {
      // Schema standard 7 col
      header = ['data', 'sposo', 'sposa', 'genitori sposo', 'genitori sposa', 'testimoni', 'particolarità'];
    }
  }
    if (header.length === 0 && actType === 'death_index') {
    header = ['defunto', 'padre', 'madre', 'anno', 'numero atto'];
  }

  if (!rawCells || !actType) return null;
  // D70 — Guard: scarta righe che sono header salvate come dati (no_header=true)
  // Rilevamento: col0 contiene una keyword di intestazione nota invece di un valore dati
  const HEADER_KEYWORDS_SET = new Set([
    'data', 'sposo', 'sposa', 'defunto', 'battezzato', 'cresimato', 'cresimato/a',
    'padre', 'madre', 'abitante', 'censato', 'tenente', 'nome', 'cognome, nome',
    'data cresima', 'data battesimo', 'data nascità', 'data bat.',
  ]);
  if (Array.isArray(rawCells) && rawCells.length > 0) {
    const firstVal = rawCells[0]?.value ?? rawCells[0];
    if (firstVal && HEADER_KEYWORDS_SET.has(String(firstVal).toLowerCase().trim())) {
      return null;
    }
  }


  // Normalizza raw_cells → due array paralleli: cells (valori stringa) e cellsBlue (flag is_blue)
  // Il parser v5 salva ogni cella come oggetto: { value, is_blue, col_name, col_index }
  let cells, cellsBlue;
  if (Array.isArray(rawCells)) {
    if (rawCells.length > 0 && rawCells[0] !== null && typeof rawCells[0] === 'object' && 'value' in rawCells[0]) {
      // Formato oggetti { value, is_blue, col_name, col_index } — formato reale del parser v5
      cells     = rawCells.map((c) => (c ? c.value ?? null : null));
      cellsBlue = rawCells.map((c) => (c ? c.is_blue ?? false : false));
    } else {
      // Formato array di stringhe semplici (legacy / test)
      cells     = rawCells;
      cellsBlue = rawCells.map(() => false);
    }
  } else {
    // Oggetto { col0: v, col1: v, ... }
    const maxCol = Math.max(0, ...Object.keys(rawCells).map((k) => parseInt(k.replace('col', '')) || 0));
    cells     = Array.from({ length: maxCol + 1 }, (_, i) => rawCells[`col${i}`] ?? rawCells[i] ?? null);
    cellsBlue = cells.map(() => false);
  }

  // Data — cerca colonna con "data" o "anno" (death_index usa "Anno" come colonna data)
  const dateColIdx = header.findIndex((h) => /^data|^anno$/.test(h));
  const dateRaw    = norm(cells[dateColIdx >= 0 ? dateColIdx : 0]);
  let dateParsed = parseDate(dateRaw);

  // D72b — correzione anno impossibile: year < 1400 con year_start noto → sostituisce
  if (dateParsed?.year && dateParsed.year < 1400 && source.year_start) {
    dateParsed = {
      ...dateParsed,
      year: source.year_start,
      flags: [...(dateParsed.flags ?? []), 'year_corrected_from_filename'],
      reconstructed: true,
    };
  }

  // D119 — correzione simmetrica a D111: numero d'atto parsato come anno medievale.
  // I reggionati*.htm hanno numeri d'atto sequenziali a 4 cifre (es. 1400, 1401...)
  // che parseDate legge come anni storici. D72b copre solo year < 1400; questo fix
  // copre il range 1400 ≤ year < year_start - 10.
  // Verificato 2026-04-02: 703 record in reggionati1876-1885*.htm con date_raw="1400"-"1599".
  if (dateParsed?.year && source.year_start
      && dateParsed.year < source.year_start - 10
      && (actType === 'birth_index' || actType === 'death_index')) {
    dateParsed = {
      ...dateParsed,
      year: source.year_start,
      flags: [...(dateParsed.flags ?? []), 'year_corrected_from_filename'],
      reconstructed: true,
    };
  }

  // D111 — correzione anno corrotto per birth_index/death_index:
  // se date_year > year_end + 10 il numero d'atto è stato parsato come anno
  // (es. 8194, 2893 in reggionati*.htm). Fix: sostituisce con year_start.
  if (dateParsed?.year && source.year_end
      && dateParsed.year > source.year_end + 10
      && (actType === 'birth_index' || actType === 'death_index')) {
    dateParsed = {
      ...dateParsed,
      year: source.year_start,
      flags: [...(dateParsed.flags ?? []), 'year_corrected_from_filename'],
      reconstructed: true,
    };
  }
  // D72 — fallback year_start: se nessuna data trovata e il file ha year_start noto,
  // usa year_start come date_year (es. cannavocresime1686.htm senza colonna data,
  // fiscal_census senza colonna data, death_index con solo anno nel filename)
  if ((!dateParsed || !dateParsed.year) && source.year_start) {
    dateParsed = {
      year: source.year_start,
      month: null, day: null, date_iso: null,
      flags: ['reconstructed_from_filename'],
      reconstructed: true,
    };
  }

  // Particolarità / Annotazioni
  const partColIdx    = header.findIndex((h) => /particolarit|annotazioni/.test(h));
  const particularsRaw = partColIdx >= 0 ? norm(cells[partColIdx]) : null;
  const partFlags      = parseParticulars(particularsRaw);

  // Numero casa
  const hhColIdx  = header.findIndex((h) => /numero\s+casa|numero\s+famiglia|^numero$/.test(h));
  const hhRaw     = hhColIdx >= 0 ? norm(cells[hhColIdx]) : null;
  let hhNum = null;
  if (hhRaw) {
    if (/^prima$/i.test(hhRaw)) hhNum = 1;
    else if (/^\d+$/.test(hhRaw)) hhNum = parseInt(hhRaw);
  }

  // Numero atto
  const actNumColIdx = header.findIndex((h) => /^no\.|^numero\s+atto/.test(h));
  const actNumberRaw = actNumColIdx >= 0 ? norm(cells[actNumColIdx]) : null;

  const act = {
    raw_row_id:    row.id,
    raw_source_id: source.id,
    raw_table_id:  table.id,
    act_type:      actType,
    section_index: table.section_index,

    // D112 — denormalizzazione geography da V010 (municipality_normalized, parish_normalized)
    locality_normalized: source.locality_normalized ?? null,
    parish_normalized:   source.parish_normalized   ?? null,

    date_raw:   dateRaw,
    // Sanitize finale: date_iso e date_birth devono essere NULL se la data è impossibile
    // Evita errori PostgreSQL "date/time field value out of range" (D22)
    date_iso:   sanitizeDate((dateParsed?.flags?.includes('date_impossible') ? null : dateParsed?.date_iso) ?? null),
    date_year:  dateParsed?.year      ?? null,
    date_month: dateParsed?.month     ?? null,
    date_day:   dateParsed?.day       ?? null,
    date_birth: sanitizeDate(dateParsed?.birth_day ? buildBirthDate(dateParsed) : null),
    date_flags: dateParsed?.flags?.length ? JSON.stringify(dateParsed.flags) : null,
    date_year_reconstructed: dateParsed?.reconstructed ?? false,

    act_number_raw:      actNumberRaw,
    particulars_raw:     particularsRaw,
    household_number_raw: hhRaw,
    household_number:    hhNum,

    ...partFlags,
    has_cross_ref: detectCrossRef(cellsBlue),
  };

  // Menzioni persona
  const mentions = [];
  const schema   = COLUMN_ROLES[actType] || {};

  for (let ci = 0; ci < header.length; ci++) {
    const col  = header[ci];
    if (!col) continue;
    const role = schema[col];
    if (!role) continue;
    if (role === '__household_number__' || role === '__family_relation__' || role === '__date__' || role === '__ignore__' || role === '__groom_bride_age__') continue;

    const cellRaw  = cells[ci];
    const cellNorm = norm(cellRaw);

    const cellBlue = cellsBlue[ci] ?? false;

    if (col.startsWith('genitori')) {
      buildParentMentions(cellNorm, col, act, mentions, cellBlue);
      continue;
    }
    if (role === 'witness' || role === 'godfather' || role === 'godmother') {
      buildMultipleMentions(cellNorm, role, act, mentions, cellBlue);
      continue;
    }
    if (cellNorm || isIllegible(cellRaw)) {
      mentions.push(buildMention(cellNorm, role, { act, illegible: isIllegible(cellRaw), cellBlue }));
    }
  }

  // Relazione familiare + anomalia età/relazione §2.8
  const relColIdx = header.findIndex((h) => /^relazione$|^realzione$/.test(h));
  const relRaw    = relColIdx >= 0 ? norm(cells[relColIdx]) : null;
  let corrRel = relRaw, corrAge = null;
  if (relRaw && /^\d+$/.test(relRaw)) { corrAge = relRaw; corrRel = null; }

  const inh = mentions.find((m) => m.role === 'inhabitant');
  if (inh) {
    inh.family_relation = corrRel;
    if (!inh.age_raw && corrAge) {
      const ap = parseAge(corrAge);
      inh.age_raw = corrAge; inh.age_days = ap.age_days; inh.age_unit = ap.age_unit;
    }
  }

  // Età defunti
  const ageColIdx = header.findIndex((h) => /^et[àa]$/.test(h));
  if (ageColIdx >= 0) {
    const ageRaw = norm(cells[ageColIdx]);
    const dec    = mentions.find((m) => m.role === 'deceased');
    if (dec && ageRaw) {
      const ap = parseAge(ageRaw);
      dec.age_raw = ageRaw; dec.age_days = ap.age_days; dec.age_unit = ap.age_unit;
    }
  }

  // D135 — Età sposo e sposa nei matrimoni civili (variante 10 col)
  // Il header ha due colonne 'età'/'eta': pos 2 (sposo) e pos 6 (sposa).
  // findIndex trova solo la prima — usiamo findAll tramite reduce.
  if (actType === 'marriage') {
    const ageColIdxs = header.reduce((acc, h, i) => {
      if (/^et[àa]$/.test(h)) acc.push(i);
      return acc;
    }, []);
    const groomAgeIdx = ageColIdxs[0] ?? -1; // prima colonna età = sposo
    const brideAgeIdx = ageColIdxs[1] ?? -1; // seconda colonna età = sposa
    if (groomAgeIdx >= 0) {
      const ageRaw = norm(cells[groomAgeIdx]);
      const groom  = mentions.find((m) => m.role === 'groom');
      if (groom && ageRaw) {
        const ap = parseAge(ageRaw);
        groom.age_raw = ageRaw; groom.age_days = ap.age_days; groom.age_unit = ap.age_unit;
      }
    }
    if (brideAgeIdx >= 0) {
      const ageRaw = norm(cells[brideAgeIdx]);
      const bride  = mentions.find((m) => m.role === 'bride');
      if (bride && ageRaw) {
        const ap = parseAge(ageRaw);
        bride.age_raw = ageRaw; bride.age_days = ap.age_days; bride.age_unit = ap.age_unit;
      }
    }
  }

  // Legittimazioni §9.12
  if (particularsRaw && /legittimato|legittimata/i.test(particularsRaw)) {
    const lm = particularsRaw.match(/legittimati?a?\s+(?:il\s+figlio|la\s+figlia)\s+(.+)/i);
    if (lm) {
      const groom = mentions.find((mn) => mn.role === 'groom');
      if (groom) groom.legitimated_child_name = lm[1].trim();
    }
  }

  return { act, mentions };
}

// ─── DB I/O ───────────────────────────────────────────────────────────────

async function countAlreadyCleaned(client) {
  const { rows } = await client.query('SELECT COUNT(*) FROM clean.clean_act');
  return parseInt(rows[0].count);
}

async function countPendingRows(client, actType) {
  const params = [];
  const conditions = [
    'rs.act_type IS NOT NULL',
    'rs.filename_unparsed = FALSE',
    'NOT EXISTS (SELECT 1 FROM clean.clean_act ca WHERE ca.raw_row_id = rr.id)',
  ];
  if (actType) { params.push(actType); conditions.push(`rs.act_type = $1`); }
  const { rows } = await client.query(
    `SELECT COUNT(*) FROM raw.raw_row rr
     JOIN raw.raw_table  rt ON rt.id = rr.raw_table_id
     JOIN raw.raw_source rs ON rs.id = rt.raw_source_id
     WHERE ${conditions.join(' AND ')}`, params);
  return parseInt(rows[0].count);
}

async function* fetchRawRows(client, { actType, limit }) {
  // NOTA: usa cursore su rr.id invece di OFFSET per evitare il bug del 50%.
  // Il problema con OFFSET: la condizione NOT EXISTS cambia ad ogni batch inserito,
  // causando skip di righe quando l'offset supera il numero di righe rimaste.
  // Soluzione: carica prima tutti gli ID pendenti, poi fetcha per ID.

  const params = [];
  const conditions = [
    'rs.act_type IS NOT NULL',
    'rs.filename_unparsed = FALSE',
    'NOT EXISTS (SELECT 1 FROM clean.clean_act ca WHERE ca.raw_row_id = rr.id)',
  ];
  if (actType) { params.push(actType); conditions.push(`rs.act_type = $${params.length}`); }

  // Carica tutti gli ID pendenti in memoria (solo gli ID — leggero)
  const { rows: idRows } = await client.query(`
    SELECT rr.id
    FROM raw.raw_row    rr
    JOIN raw.raw_table  rt ON rt.id = rr.raw_table_id
    JOIN raw.raw_source rs ON rs.id = rt.raw_source_id
    WHERE ${conditions.join(' AND ')}
    ORDER BY rr.id
    ${limit ? `LIMIT ${limit}` : ''}
  `, params);

  const allIds = idRows.map(r => r.id);

  // Fetcha i dati in batch usando gli ID — l'OFFSET non cambia perché
  // stiamo iterando su una lista fissa di ID, non su una query dinamica
  for (let i = 0; i < allIds.length; i += BATCH_SIZE) {
    const batchIds = allIds.slice(i, i + BATCH_SIZE);
    const { rows } = await client.query(`
      SELECT
        rr.id,
        rr.raw_cells,
        rt.id            AS table_id,
        rt.section_index,
        rt.header_json,
        rt.act_type      AS table_act_type,
        rs.id            AS source_id,
        rs.act_type      AS source_act_type,
        rs.locality_raw,
        rs.parish_raw,
        rs.is_index,
        rs.filename_unparsed,
        rs.year_start,
        rs.year_end,
        rs.municipality_normalized,
        rs.parish_normalized
      FROM raw.raw_row    rr
      JOIN raw.raw_table  rt ON rt.id = rr.raw_table_id
      JOIN raw.raw_source rs ON rs.id = rt.raw_source_id
      WHERE rr.id = ANY($1::BIGINT[])
      ORDER BY rr.id
    `, [batchIds]);

    if (rows.length === 0) break;
    yield rows;
    if (limit && i + BATCH_SIZE >= limit) break;
  }
}

async function insertBatch(client, batch) {
  let actsInserted = 0, mentionsInserted = 0;

  for (const { act, mentions } of batch) {
    const { rows: ar } = await client.query(`
      INSERT INTO clean.clean_act (
        raw_row_id, raw_source_id, raw_table_id, act_type, section_index,
        locality_normalized, parish_normalized,
        date_raw, date_iso, date_year, date_month, date_day, date_birth,
        date_flags, date_year_reconstructed,
        act_number_raw, particulars_raw,
        household_number_raw, household_number,
        is_reconstructed, has_consanguinity, has_legitimation,
        has_violent_death, cause_of_death_raw, has_latin_text, has_cross_ref
      ) VALUES (
        $1,$2,$3,$4,$5,
        $6,$7,
        $8,$9,$10,$11,$12,$13,
        $14,$15,
        $16,$17,
        $18,$19,
        $20,$21,$22,
        $23,$24,$25,$26
      )
      ON CONFLICT (raw_row_id) DO NOTHING
      RETURNING id
    `, [
      act.raw_row_id, act.raw_source_id, act.raw_table_id, act.act_type, act.section_index,
      act.locality_normalized, act.parish_normalized,
      act.date_raw, act.date_iso, act.date_year, act.date_month, act.date_day, act.date_birth,
      act.date_flags, act.date_year_reconstructed,
      act.act_number_raw, act.particulars_raw,
      act.household_number_raw, act.household_number,
      act.is_reconstructed, act.has_consanguinity, act.has_legitimation,
      act.has_violent_death, act.cause_of_death_raw, act.has_latin_text, act.has_cross_ref,
    ]);

    if (ar.length === 0) continue;
    const actId = ar[0].id;
    actsInserted++;

    for (const m of mentions) {
      await client.query(`
        INSERT INTO clean.clean_person_mention (
          act_id, role, role_detail,
          name_raw, name_last, name_first, name_raw_clean,
          grandfather_first, grandmother_first, grandmother_last, extended_formula,
          is_deceased, fu_position, confirmation_name,
          unknown_parent, unknown_parent_raw, foundling, illegitimate,
          is_cross_ref, name_illegible, name_uncertain,
          age_raw, age_days, age_unit,
          family_relation, birthplace_raw, domicile_raw,
          legitimated_child_name,
          processetto_relation, processetto_year,
          land_payment_raw, land_description
        ) VALUES (
          $1,$2,$3,
          $4,$5,$6,$7,
          $8,$9,$10,$11,
          $12,$13,$14,
          $15,$16,$17,$18,
          $19,$20,$21,
          $22,$23,$24,
          $25,$26,$27,
          $28,
          $29,$30,
          $31,$32
        )
      `, [
        actId, m.role, m.role_detail,
        m.name_raw, m.name_last, m.name_first, m.name_raw_clean,
        m.grandfather_first, m.grandmother_first, m.grandmother_last, m.extended_formula,
        m.is_deceased, m.fu_position, m.confirmation_name,
        m.unknown_parent, m.unknown_parent_raw, m.foundling, m.illegitimate,
        m.is_cross_ref, m.name_illegible, m.name_uncertain,
        m.age_raw, m.age_days, m.age_unit,
        m.family_relation, m.birthplace_raw, m.domicile_raw,
        m.legitimated_child_name,
        m.processetto_relation, m.processetto_year,
        m.land_payment_raw, m.land_description,
      ]);
      mentionsInserted++;
    }
  }

  return { acts: actsInserted, mentions: mentionsInserted };
}

// ─── Report di completezza ─────────────────────────────────────────────────

async function generateReport(client, startTime) {
  const { rows } = await client.query(`
    SELECT
      ca.act_type,
      COUNT(*)                                                                            AS total_acts,
      COUNT(pm.id)                                                                        AS total_mentions,
      ROUND(100.0 * SUM(CASE WHEN ca.date_iso  IS NOT NULL THEN 1 ELSE 0 END)/COUNT(*),1) AS pct_date_full,
      ROUND(100.0 * SUM(CASE WHEN ca.date_year IS NOT NULL THEN 1 ELSE 0 END)/COUNT(*),1) AS pct_date_year,
      SUM(CASE WHEN ca.has_cross_ref   THEN 1 ELSE 0 END) AS cross_ref_count,
      SUM(CASE WHEN pm.is_deceased     THEN 1 ELSE 0 END) AS deceased_fu_count,
      SUM(CASE WHEN pm.foundling       THEN 1 ELSE 0 END) AS foundling_count,
      SUM(CASE WHEN pm.unknown_parent  THEN 1 ELSE 0 END) AS unknown_parent_count
    FROM clean.clean_act ca
    LEFT JOIN clean.clean_person_mention pm ON pm.act_id = ca.id
    GROUP BY ca.act_type
    ORDER BY total_acts DESC
  `);

  const L = 74;
  const eq = '═'.repeat(L), da = '─'.repeat(L);
  console.log(`\n${eq}`);
  console.log(`  CLEANER REPORT — ${CLEANER_VERSION} — ${new Date().toISOString()}`);
  console.log(eq);
  console.log(`${'act_type'.padEnd(18)} ${'atti'.padStart(7)} ${'menz.'.padStart(7)} ${'data%'.padStart(7)} ${'anno%'.padStart(7)} ${'fu'.padStart(6)} ${'trov.'.padStart(6)} ${'ign.'.padStart(6)}`);
  console.log(da);

  let totActs = 0, totMentions = 0;
  for (const r of rows) {
    totActs     += parseInt(r.total_acts);
    totMentions += parseInt(r.total_mentions);
    console.log(
      `${String(r.act_type).padEnd(18)} ${String(r.total_acts).padStart(7)} ` +
      `${String(r.total_mentions).padStart(7)} ${String(r.pct_date_full ?? '—').padStart(7)} ` +
      `${String(r.pct_date_year ?? '—').padStart(7)} ${String(r.deceased_fu_count).padStart(6)} ` +
      `${String(r.foundling_count).padStart(6)} ${String(r.unknown_parent_count).padStart(6)}`
    );
  }
  console.log(da);
  console.log(`${'TOTALE'.padEnd(18)} ${String(totActs).padStart(7)} ${String(totMentions).padStart(7)}`);
  console.log(`${eq}\n`);

  // Contratto Fase 3 (D3)
  const { rows: cc } = await client.query(`
    SELECT COUNT(*) AS violations FROM clean.clean_person_mention
    WHERE name_raw IS NULL AND name_first IS NULL
      AND unknown_parent = FALSE AND name_illegible = FALSE
  `);
  const v = parseInt(cc[0].violations);
  if (v > 0) {
    console.warn(`⚠️  CONTRATTO VIOLATO: ${v} menzioni senza name_raw e senza name_first`);
    console.warn('   Verificare COLUMN_ROLES per act_type senza mapping.\n');
  } else {
    console.log('✅  Contratto Fase 3 rispettato: ogni menzione ha name_raw o name_first.\n');
    const _duration = ((Date.now() - startTime) / 1000 / 60).toFixed(1);
    console.log(`[cleaner] Fine: ${formatTs(new Date())} — durata: ${_duration} minuti`);
  }
  return { totActs, totMentions, contractViolations: v };
}

// ─── Entry point ──────────────────────────────────────────────────────────

function formatTs(d) {
  return d.toISOString().replace('T',' ').slice(0,19);
}

function formatEta(s) {
  if (!s || s < 0) return '?';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s/60)}m${s%60}s`;
  return `${Math.floor(s/3600)}h${Math.floor((s%3600)/60)}m`;
}

async function run() {
  const RUN_START = new Date();
  console.log(`\n[cleaner] ${CLEANER_VERSION} — Raw → Clean layer`);
  console.log(`[cleaner] Avvio: ${formatTs(RUN_START)}`);
  if (DRY_RUN)    console.log('[cleaner] DRY-RUN attivo: nessuna scrittura sul DB');
  if (ACT_FILTER) console.log(`[cleaner] Filtro act_type: ${ACT_FILTER}`);
  if (LIMIT)      console.log(`[cleaner] Limite: ${LIMIT} righe`);

  const client = await pool.connect();
  try {
    const already = await countAlreadyCleaned(client);
    if (already > 0) console.log(`[cleaner] ${already} atti già presenti — saranno saltati (ON CONFLICT)`);

    const totalPending = await countPendingRows(client, ACT_FILTER);
    console.log(`[cleaner] ${CLEANER_VERSION} — ${totalPending.toLocaleString()} righe da processare${ACT_FILTER ? ` (act_type: ${ACT_FILTER})` : ''}`);

    let totalActs = 0, totalMentions = 0, totalErrors = 0, rowsProcessed = 0;
    const startTime = Date.now();

    for await (const rawBatch of fetchRawRows(client, { actType: ACT_FILTER, limit: LIMIT })) {
      const transformed = [];

      for (const rawRow of rawBatch) {
        const source = {
          id: rawRow.source_id,
          act_type: rawRow.source_act_type || rawRow.table_act_type,
          locality: rawRow.locality_raw,
          parish: rawRow.parish_raw,
          is_index: rawRow.is_index,
          filename_unparsed: rawRow.filename_unparsed,
          year_start: rawRow.year_start,  // D72 — fallback anno da filename
          year_end:   rawRow.year_end,    // D111 — soglia anno corrotto
          locality_normalized: rawRow.municipality_normalized,  // D112
          parish_normalized:   rawRow.parish_normalized,        // D112
        };
        const table = {
          id: rawRow.table_id,
          section_index: rawRow.section_index,
          header_json: rawRow.header_json,
        };

        try {
          const result = transformRow(rawRow, source, table);
          if (result) transformed.push(result);
        } catch (err) {
          totalErrors++;
          if (totalErrors <= 20) console.error(`[cleaner] Errore raw_row id=${rawRow.id}: ${err.message}`);
        }
        rowsProcessed++;
      }

      const elapsed = (Date.now() - startTime) / 1000;
      const rate    = elapsed > 0 ? rowsProcessed / elapsed : 0;
      const etaSec  = rate > 0 ? Math.round((totalPending - rowsProcessed) / rate) : null;
      const eta     = etaSec !== null ? formatEta(etaSec) : '?';
      const pct     = totalPending > 0 ? ((rowsProcessed / totalPending) * 100).toFixed(1) : '?';
      const bar     = '█'.repeat(Math.round(rowsProcessed / (totalPending || 1) * 20)).padEnd(20, '░');
      process.stdout.write(`\r[cleaner] ${CLEANER_VERSION} [${bar}] ${pct}% (${rowsProcessed.toLocaleString()}/${totalPending.toLocaleString()}) — atti: ${totalActs + transformed.length} — ${Math.round(rate)}/s — trascorso: ${formatEta(Math.round(elapsed))} — ETA: ${eta}`);

      if (!DRY_RUN && transformed.length > 0) {
        await client.query('BEGIN');
        try {
          const { acts, mentions } = await insertBatch(client, transformed);
          await client.query('COMMIT');
          totalActs += acts; totalMentions += mentions;
        } catch (err) {
          await client.query('ROLLBACK');
          console.error(`\n[cleaner] ERRORE batch: ${err.message}`);
          totalErrors++;
        }
      } else if (DRY_RUN) {
        totalActs     += transformed.length;
        totalMentions += transformed.reduce((s, t) => s + t.mentions.length, 0);
      }
    }

    process.stdout.write('\n');
    console.log(`[cleaner] Completato: ${totalActs} atti, ${totalMentions} menzioni, ${totalErrors} errori`);
    if (!DRY_RUN) await generateReport(client, RUN_START);

  } finally {
    client.release();
    await pool.end();
  }
}

if (process.env.NODE_ENV !== 'test') {
  run().catch((err) => { console.error('[cleaner] ERRORE FATALE:', err); process.exit(1); });
}
