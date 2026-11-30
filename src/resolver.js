/**
 * resolver.js — Fase Gold 1
 * Entity resolution: raggruppa clean_person_mention in gold_person.
 *
 * Algoritmo: Union-Find con blocking fonetico + scoring + vincoli duri.
 * Decisioni: D73-D76, D120, D121, D123, D154 + progettazione Gold (PROGETTO_STATO.md §Fase 3)
 *
 * Uso:
 *   node src/resolver.js                          # run completo
 *   node src/resolver.js --dry-run                # simula senza scrivere
 *   node src/resolver.js --locality armo          # subset per test
 *   node src/resolver.js --locality armo,arasì    # più parrocchie
 *   node src/resolver.js --limit-blocks 100       # primi N blocchi
 */

import 'dotenv/config';
import pg from 'pg';
import fs from 'fs';
import path from 'path';
// soundexIT definita localmente per evitare auto-esecuzione di populate-features.js
const _SOUNDEX_MAP = {'B':'1','F':'1','P':'1','V':'1','C':'2','G':'2','J':'2','K':'2','Q':'2','S':'2','X':'2','Z':'2','D':'3','T':'3','L':'4','M':'5','N':'5','R':'6'};
function soundexIT(s) {
  if (!s) return null;
  const n = s.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^A-Z]/g,'');
  if (!n) return null;
  let code = n[0], prev = _SOUNDEX_MAP[n[0]] ?? '0';
  for (let i = 1; i < n.length && code.length < 4; i++) {
    const ch = n[i]; if ('AEIOUYHW'.includes(ch)) { prev='0'; continue; }
    const d = _SOUNDEX_MAP[ch] ?? '0'; if (d!=='0' && d!==prev) code+=d; prev=d;
  }
  return code.padEnd(4,'0');
}

const { Pool } = pg;

export const RESOLVER_VERSION = 'v2g'; // D164+D165: grandparent_match signal + gender inference

export const RESOLVER_CONFIG = {
  MERGE_THRESHOLD:          0.85,
  LINK_THRESHOLD:           0.60,
  MAX_YEAR_DELTA:           80,
  FATHER_JARO_MIN:          0.70,
  MAX_CLUSTER_SIZE:         15,
  LARGE_CLUSTER_THRESHOLD:  0.92,  // soglia aumentata per cluster già grandi
  DECADE_BUCKET_SIZE:       10,    // anni per bucket temporale nel blocking
};

const pool = new Pool({
  connectionString: process.env.DATABASE_URL ||
    'postgresql://genealogia_user:changeme@localhost:5432/genealogia',
});

// ─── Evidence buffer (D154) ──────────────────────────────────────────────────
// Logging selettivo: solo merge definitivi e rollback (~1.75M righe invece di 78M).
// Fix bug D122: la versione precedente tentava di loggare TUTTE le coppie
// sopra LINK_THRESHOLD (78-81M righe) causando collasso Node.js per OOM.
const EVIDENCE_BATCH_SIZE = 500;
const evidenceBuffer = [];

async function flushEvidenceBuffer(client) {
  if (evidenceBuffer.length === 0) return;
  const vals = evidenceBuffer.map((e, i) => {
    const b = i * 7;
    return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5}::jsonb,$${b+6}::jsonb,$${b+7}::jsonb)`;
  }).join(',');
  const params = evidenceBuffer.flatMap(e => [
    e.idA, e.idB, e.score, e.matchType,
    JSON.stringify(e.hardRejects ?? {}),
    JSON.stringify(e.breakdown ?? {}),
    JSON.stringify(e.postMergeChecks ?? {}),
  ]);
  await client.query(`
    INSERT INTO gold.gold_match_evidence
      (mention_id_a, mention_id_b, score, match_type,
       hard_rejects, score_breakdown, post_merge_checks)
    VALUES ${vals}
    ON CONFLICT DO NOTHING
  `, params);
  evidenceBuffer.length = 0;
}

const args         = process.argv.slice(2);
const DRY_RUN      = args.includes('--dry-run');
const LOCALITY     = (() => { const i = args.indexOf('--locality'); return i >= 0 ? args[i+1].split(',') : null; })();
const LIMIT_BLOCKS = (() => { const i = args.indexOf('--limit-blocks'); return i >= 0 ? parseInt(args[i+1]) : null; })();
const RESUME_FROM  = (() => { const i = args.indexOf('--resume-from'); return i >= 0 ? args[i+1] : null; })();

// ─── D201: Feature flags per ablation T1 (Integrazione 3) ────────────────────
// Env var RESOLVER_FEATURE_FLAGS contiene CSV dei segnali abilitati.
// Default: tutti i 5 segnali attivi (comportamento storico v2g, paper consegnato).
// Valori riconosciuti: 'geo', 'family', 'sibling', 'godparent', 'grandparent'.
// Sentinel speciale: '__NONE__' = nessun segnale (T1.0 baseline ablation).
// Esempi:
//   (unset)                                          → tutti i 5 segnali attivi (baseline canonico v2g)
//   RESOLVER_FEATURE_FLAGS=__NONE__                  → NESSUN segnale aggiuntivo (T1.0 = nome+data+padre/madre fonetica)
//   RESOLVER_FEATURE_FLAGS=geo                       → T1.1 (geo soltanto)
//   RESOLVER_FEATURE_FLAGS=geo,family,sibling,godparent,grandparent → T1.5 = baseline canonico
//
// IMPORTANTE: il sentinel __NONE__ e' necessario per Windows cmd.exe, che non
// distingue "set VAR=" (rimuove la variabile) da "set VAR=''" (stringa vuota).
// Entrambi producono process.env.VAR === undefined, quindi la stringa vuota
// non puo' essere usata per indicare "zero segnali".
//
// NOTE: il segnale 'family' controlla sia il bonus score (righe 331-357) sia
// l'hard reject 'both_parents_different' (righe 175-182), perché entrambi
// usano father_gold_id/mother_gold_id. Disabilitando 'family' si disabilita
// anche l'hard reject corrispondente per coerenza ablation.
const FEATURE_FLAGS_RAW = process.env.RESOLVER_FEATURE_FLAGS;
const VALID_FLAGS = new Set(['geo', 'family', 'sibling', 'godparent', 'grandparent']);
const FEATURE_FLAGS = (() => {
  if (FEATURE_FLAGS_RAW === undefined) {
    // Default: tutti i segnali attivi (comportamento storico v2g)
    return new Set(VALID_FLAGS);
  }
  // D201: sentinel "__NONE__" per ablation T1.0 baseline.
  // Necessario perche' cmd.exe Windows non distingue "set VAR=" (rimuove) da
  // "set VAR=''" (stringa vuota) — entrambi producono process.env.VAR===undefined.
  // Quindi T1.0 baseline (zero segnali) si esprime con la stringa "__NONE__".
  if (FEATURE_FLAGS_RAW.trim() === '__NONE__') {
    return new Set();
  }
  // Parsing CSV, scarta whitespace e flag non riconosciuti
  const parsed = FEATURE_FLAGS_RAW
    .split(',')
    .map(f => f.trim().toLowerCase())
    .filter(f => f.length > 0);
  const invalidFlags = parsed.filter(f => !VALID_FLAGS.has(f));
  if (invalidFlags.length > 0) {
    console.error(`[resolver] ERRORE: flag non riconosciuti in RESOLVER_FEATURE_FLAGS: ${invalidFlags.join(', ')}`);
    console.error(`[resolver] Valori validi: ${[...VALID_FLAGS].join(', ')}`);
    process.exit(1);
  }
  return new Set(parsed);
})();
const isFeatureEnabled = (flag) => FEATURE_FLAGS.has(flag);

const REPORTS_DIR = path.resolve('./reports');
fs.mkdirSync(REPORTS_DIR, { recursive: true });

// ─── Jaro-Winkler semplificato ────────────────────────────────────────────

function jaroWinkler(s1, s2) {
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  const len1 = s1.length, len2 = s2.length;
  const matchDist = Math.max(Math.floor(Math.max(len1, len2) / 2) - 1, 0);
  const s1Matches = new Array(len1).fill(false);
  const s2Matches = new Array(len2).fill(false);
  let matches = 0, transpositions = 0;

  for (let i = 0; i < len1; i++) {
    const start = Math.max(0, i - matchDist);
    const end = Math.min(i + matchDist + 1, len2);
    for (let j = start; j < end; j++) {
      if (s2Matches[j] || s1[i] !== s2[j]) continue;
      s1Matches[i] = true; s2Matches[j] = true; matches++; break;
    }
  }
  if (matches === 0) return 0;
  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (!s1Matches[i]) continue;
    while (!s2Matches[k]) k++;
    if (s1[i] !== s2[k]) transpositions++;
    k++;
  }
  const jaro = (matches/len1 + matches/len2 + (matches - transpositions/2)/matches) / 3;
  let prefix = 0;
  for (let i = 0; i < Math.min(4, Math.min(len1, len2)); i++) {
    if (s1[i] === s2[i]) prefix++; else break;
  }
  return jaro + prefix * 0.1 * (1 - jaro);
}

// ─── Vincoli duri ─────────────────────────────────────────────────────────

function checkHardRejects(a, b) {
  const rejects = {
    both_baptized:          false,
    deceased_before_other:  false,
    year_delta_over_max:    false,
    fathers_incompatible:   false,
    both_parents_different: false,  // D139: genitori certi entrambi diversi
  };

  // Nessuno viene battezzato due volte
  if (a.role === 'baptized' && b.role === 'baptized') {
    const delta = Math.abs((a.date_year ?? 0) - (b.date_year ?? 0));
    if (delta > 2) rejects.both_baptized = true;
  }

  // Non puoi apparire dopo la tua morte
  if (a.role === 'deceased' && b.date_year && a.date_year) {
    if (b.date_year > a.date_year + 1) rejects.deceased_before_other = true;
  }
  if (b.role === 'deceased' && a.date_year && b.date_year) {
    if (a.date_year > b.date_year + 1) rejects.deceased_before_other = true;
  }

  // Delta temporale impossibile
  if (a.date_year && b.date_year) {
    if (Math.abs(a.date_year - b.date_year) > RESOLVER_CONFIG.MAX_YEAR_DELTA) {
      rejects.year_delta_over_max = true;
    }
  }

  // Padri foneticamente incompatibili (entrambi certi)
  if (a.father_name_last && b.father_name_last) {
    const jaro = jaroWinkler(
      a.father_name_last.toLowerCase(),
      b.father_name_last.toLowerCase()
    );
    if (jaro < RESOLVER_CONFIG.FATHER_JARO_MIN &&
        soundexIT(a.father_name_last) !== soundexIT(b.father_name_last)) {
      rejects.fathers_incompatible = true;
    }
  }

  // D139 — Genitori certi entrambi incompatibili.
  // Se father_gold_id E mother_gold_id sono entrambi disponibili e diversi,
  // la coppia non può essere la stessa persona (impossibile biologico).
  // Più forte di fathers_incompatible (fonetico) — usa identità certa (ID).
  // Attivo solo quando entrambi i genitori sono risolti su entrambe le menzioni.
  //
  // D201 ablation: questo hard reject usa le stesse variabili (father_gold_id /
  // mother_gold_id) del segnale 'family' nello scoring. Quando il flag 'family'
  // è disabilitato (ablation T1), anche questo reject è disabilitato per coerenza.
  if (isFeatureEnabled('family') &&
      a.father_gold_id && b.father_gold_id &&
      a.mother_gold_id && b.mother_gold_id) {
    const sameFather = a.father_gold_id === b.father_gold_id;
    const sameMother = a.mother_gold_id === b.mother_gold_id;
    if (!sameFather && !sameMother) {
      rejects.both_parents_different = true;
    }
  }

  const isRejected = Object.values(rejects).some(Boolean);
  return { isRejected, rejects };
}

// ─── Scoring ──────────────────────────────────────────────────────────────

function calculateScore(a, b, geoDistanceCache = new Map()) {
  let score = 0;
  const breakdown = {};

  // Cognome Soundex
  const soundexMatch = a.name_last_soundex && b.name_last_soundex &&
                       a.name_last_soundex === b.name_last_soundex;
  breakdown.name_last_soundex = { match: soundexMatch, contribution: soundexMatch ? 0.40 : 0 };
  score += breakdown.name_last_soundex.contribution;

  // Cognome Metaphone (bonus aggiuntivo)
  const metaphoneMatch = a.name_last_metaphone && b.name_last_metaphone &&
                         a.name_last_metaphone === b.name_last_metaphone;
  breakdown.name_last_metaphone = { match: metaphoneMatch, contribution: metaphoneMatch ? 0.10 : 0 };
  score += breakdown.name_last_metaphone.contribution;

  // Nome: esatto
  const firstExact = a.name_first && b.name_first &&
                     a.name_first.toLowerCase() === b.name_first.toLowerCase();
  // Nome: iniziale
  const firstInitial = !firstExact && a.name_first && b.name_first &&
                       a.name_first[0].toLowerCase() === b.name_first[0].toLowerCase();
  // Nome: Jaro-Winkler
  const firstJaro = !firstExact && a.name_first && b.name_first ?
                    jaroWinkler(a.name_first.toLowerCase(), b.name_first.toLowerCase()) : 0;

  if (firstExact) {
    breakdown.name_first = { match: 'exact', contribution: 0.20 };
    score += 0.20;
  } else if (firstJaro >= 0.85) {
    breakdown.name_first = { match: 'jaro', jaro: firstJaro, contribution: 0.15 };
    score += 0.15;
  } else if (firstInitial) {
    breakdown.name_first = { match: 'initial', contribution: 0.08 };
    score += 0.08;
  } else {
    breakdown.name_first = { match: false, contribution: 0 };
  }

  // Finestra temporale (birth_year_estimated)
  if (a.birth_year_estimated && b.birth_year_estimated) {
    const delta = Math.abs(a.birth_year_estimated - b.birth_year_estimated);
    if (delta <= 5) {
      breakdown.birth_year = { delta, contribution: 0.15 };
      score += 0.15;
    } else if (delta <= 15) {
      breakdown.birth_year = { delta, contribution: 0.08 };
      score += 0.08;
    } else if (delta <= 30) {
      breakdown.birth_year = { delta, contribution: -0.10 };
      score -= 0.10;
    } else {
      breakdown.birth_year = { delta, contribution: -0.20 };
      score -= 0.20;
    }
  }

  // Padre (fonetico)
  if (a.father_name_last && b.father_name_last) {
    const fatherMatch = soundexIT(a.father_name_last) === soundexIT(b.father_name_last);
    breakdown.father = { match: fatherMatch, contribution: fatherMatch ? 0.12 : -0.05 };
    score += breakdown.father.contribution;
  }

  // Madre (fonetica)
  if (a.mother_name_last && b.mother_name_last) {
    const motherMatch = soundexIT(a.mother_name_last) === soundexIT(b.mother_name_last);
    breakdown.mother = { match: motherMatch, contribution: motherMatch ? 0.08 : -0.03 };
    score += breakdown.mother.contribution;
  }

  // ── Segnale grandparent (D164) ──────────────────────────────────────────
  // Premia coppie dove almeno un nonno è dichiarato esplicitamente nelle
  // formule trinomie ("X fu Y e Z W") e coincide foneticamente.
  //
  // Questo segnale è ortogonale al segnale parents: i parents matchano sui
  // genitori (livello +1), grandparents sui nonni (livello +2). Insieme
  // disambiguano padri-figli omonimi inter-generazionali — il caso
  // dominante di failure su Q2_media nel gold standard manuale (precision
  // padre=0% senza grandparent vs ~50% atteso con).
  //
  // Pesi più conservativi del segnale parents (max +0.12 vs +0.15) perché:
  // - i nomi dei nonni sono più rumorosi (varianti più frequenti)
  // - l'estrazione automatica può fallire su formule non-trinomie
  // - coverage stimata: ~30-40% delle mention con extended_formula=TRUE
  //
  // Mai bloccante (no rejection), solo bonus/penalità sullo score.
  //
  // D201 ablation T1: wrap completo del segnale in isFeatureEnabled('grandparent').
  // Quando disabilitato, nessuna contribuzione al score (né positiva né negativa).
  if (isFeatureEnabled('grandparent')) {
    if (a.grandfather_first && b.grandfather_first) {
      const sameGrandfather = soundexIT(a.grandfather_first) === soundexIT(b.grandfather_first);

      if (a.grandmother_first && b.grandmother_first) {
        // Entrambi i nonni dichiarati su entrambe le mention: segnale forte
        const sameGrandmother = soundexIT(a.grandmother_first) === soundexIT(b.grandmother_first);
        const sameGrandmotherLast = (a.grandmother_last && b.grandmother_last)
          ? soundexIT(a.grandmother_last) === soundexIT(b.grandmother_last)
          : null;

        if (sameGrandfather && sameGrandmother) {
          // Match completo nonno+nonna — bonus pieno se anche cognome nonna coincide
          const bonus = sameGrandmotherLast === true ? 0.12 : 0.10;
          score += bonus;
          breakdown.grandparent = {
            match: 'both_grandparents',
            contribution: bonus,
            gm_last_match: sameGrandmotherLast,
          };
        } else if (!sameGrandfather && !sameGrandmother) {
          // Mismatch su entrambi: penalità (probabili famiglie diverse)
          score -= 0.06;
          breakdown.grandparent = { match: 'both_different', contribution: -0.06 };
        } else {
          // Match parziale (uno sì uno no): segnale debole, neutrale
          breakdown.grandparent = { match: 'partial', contribution: 0 };
        }
      } else {
        // Solo nonno dichiarato su entrambe
        if (sameGrandfather) {
          score += 0.05;
          breakdown.grandparent = { match: 'grandfather_only', contribution: 0.05 };
        } else {
          score -= 0.03;
          breakdown.grandparent = { match: 'grandfather_diff', contribution: -0.03 };
        }
      }
    } else if (a.grandmother_first && b.grandmother_first) {
      // Solo nonna dichiarata su entrambe
      const sameGrandmother = soundexIT(a.grandmother_first) === soundexIT(b.grandmother_first);
      if (sameGrandmother) {
        score += 0.05;
        breakdown.grandparent = { match: 'grandmother_only', contribution: 0.05 };
      } else {
        score -= 0.03;
        breakdown.grandparent = { match: 'grandmother_diff', contribution: -0.03 };
      }
    }
    // Se nessuno dei due ha grandparent dichiarati, il segnale è muto (no contribution)
  } // end isFeatureEnabled('grandparent')

  // Segnale family unit (D123) — usa gold_person_id risolti di padre e madre.
  // Disponibile solo dal secondo run in poi (al primo run father_gold_id/mother_gold_id = NULL).
  // Non si sovrappone al segnale fonetico padre/madre — misura identità certa (stesso ID),
  // non somiglianza fonetica. Mai bloccante — solo bonus.
  //
  // D201 ablation T1: wrap completo del segnale in isFeatureEnabled('family').
  // Vedi anche checkHardRejects per il corrispondente reject 'both_parents_different'.
  if (isFeatureEnabled('family')) {
    if (a.father_gold_id && b.father_gold_id && a.mother_gold_id && b.mother_gold_id) {
      const sameFather = a.father_gold_id === b.father_gold_id;
      const sameMother = a.mother_gold_id === b.mother_gold_id;
      if (sameFather && sameMother) {
        breakdown.family = { match: 'same_both_parents', contribution: 0.15 };
        score += 0.15;
      } else if (sameFather) {
        breakdown.family = { match: 'same_father_only', contribution: 0.08 };
        score += 0.08;
      } else if (sameMother) {
        breakdown.family = { match: 'same_mother_only', contribution: 0.08 };
        score += 0.08;
      } else {
        breakdown.family = { match: 'different_parents', contribution: -0.05 };
        score -= 0.05;
      }
    } else if (a.father_gold_id && b.father_gold_id) {
      // Solo padre risolto su entrambe
      const sameFather = a.father_gold_id === b.father_gold_id;
      breakdown.family = { match: sameFather ? 'same_father_only' : 'different_father', contribution: sameFather ? 0.08 : -0.03 };
      score += breakdown.family.contribution;
    } else if (a.mother_gold_id && b.mother_gold_id) {
      // Solo madre risolta su entrambe
      const sameMother = a.mother_gold_id === b.mother_gold_id;
      breakdown.family = { match: sameMother ? 'same_mother_only' : 'different_mother', contribution: sameMother ? 0.08 : -0.03 };
      score += breakdown.family.contribution;
    }
  } // end isFeatureEnabled('family')

  // Sibling signal (D123) — stessa family_unit = stessa coppia di genitori risolta.
  // Se due menzioni hanno lo stesso family_id (padre E madre coincidono come gold_person)
  // e anni di nascita compatibili (delta ≤ 35 anni tra fratelli), il segnale è molto forte.
  // Non si sovrappone al segnale family sopra: quello compara i gold_id direttamente,
  // questo usa la family_unit materializzata da build-family-units.js.
  // Attivo solo dopo il run di build-family-units.js.
  // D137: sibling signal a tre fasce temporali (era binario in D123).
  // delta ≤ 3 anni  → fratelli quasi certi (intervallo tipico nascite 1-3 anni) → +0.12
  // delta ≤ 10 anni → fratelli probabili                                        → +0.08
  // delta ≤ 35 anni → compatibile con stessa coppia genitoriale                 → +0.04
  // delta > 35 anni → improbabile come fratelli                                 → +0.02
  //
  // D201 ablation T1: wrap completo del segnale in isFeatureEnabled('sibling').
  if (isFeatureEnabled('sibling') && a.family_id && b.family_id && a.family_id === b.family_id) {
    const yearDelta = a.birth_year_estimated && b.birth_year_estimated
      ? Math.abs(a.birth_year_estimated - b.birth_year_estimated)
      : null;
    let sibContrib, sibMatch;
    if (yearDelta === null || yearDelta <= 3) {
      sibContrib = 0.12; sibMatch = 'same_family_close';       // delta ≤ 3 anni
    } else if (yearDelta <= 10) {
      sibContrib = 0.08; sibMatch = 'same_family_near';        // delta 4-10 anni
    } else if (yearDelta <= 35) {
      sibContrib = 0.04; sibMatch = 'same_family_wide';        // delta 11-35 anni
    } else {
      sibContrib = 0.02; sibMatch = 'same_family_over35';      // delta > 35 anni
    }
    breakdown.sibling = { match: sibMatch, year_delta: yearDelta, contribution: sibContrib };
    score += sibContrib;
  }

  // D136 — Segnale padrino condiviso.
  // Due battezzati con lo stesso padrino risolto hanno alta probabilità
  // di essere fratelli o cugini (il padrino calabrese è quasi sempre parente).
  // Segnale debole (+0.05) — mai bloccante. NULL al primo run.
  //
  // D201 ablation T1: wrap completo del segnale in isFeatureEnabled('godparent').
  if (isFeatureEnabled('godparent')) {
    if (a.godfather_gold_id && b.godfather_gold_id &&
        a.godfather_gold_id === b.godfather_gold_id) {
      breakdown.godparent = { match: 'same_godfather', contribution: 0.05 };
      score += 0.05;
    } else if (a.godmother_gold_id && b.godmother_gold_id &&
               a.godmother_gold_id === b.godmother_gold_id) {
      breakdown.godparent = { match: 'same_godmother', contribution: 0.05 };
      score += 0.05;
    }
  }

  // Area geografica a tre livelli (D121+D116 — D80, D103, D113)
  // Livello 1: stessa locality_normalized → +0.05
  // Livello 2: stesso comune moderno (es. Arasì ↔ Reggio) → +0.05
  // Livello 3: distanza Haversine precomputata (D116) — usa place_id se disponibile
  //   distance < 5 km  → +0.05  (stesso territorio)
  //   distance < 20 km → +0.02  (area limitrofa)
  //   distance > 80 km → -0.05  (comune distante)
  // Se place_id non disponibile → fallback su municipality_modern (livello 2)
  //
  // D201 ablation T1: wrap completo del segnale in isFeatureEnabled('geo').
  if (isFeatureEnabled('geo') && a.locality && b.locality) {
    const sameLocality = a.locality.toLowerCase() === b.locality.toLowerCase();
    const munA = a.municipality_modern ? a.municipality_modern.toLowerCase() : a.locality.toLowerCase();
    const munB = b.municipality_modern ? b.municipality_modern.toLowerCase() : b.locality.toLowerCase();
    const sameMunicipality = !sameLocality && munA === munB;
    const differentMunicipality = !sameLocality && !sameMunicipality &&
                                   a.municipality_modern && b.municipality_modern;

    if (sameLocality) {
      breakdown.locality = { match: 'same_locality', contribution: 0.05 };
      score += 0.05;
    } else if (sameMunicipality) {
      breakdown.locality = { match: 'same_municipality', contribution: 0.05 };
      score += 0.05;
    } else if (a.place_id && b.place_id && a.place_id !== b.place_id) {
      // D116: usa distanza Haversine precomputata
      const distKm = geoDistanceCache.get(`${Math.min(a.place_id,b.place_id)}_${Math.max(a.place_id,b.place_id)}`);
      if (distKm !== undefined) {
        if (distKm < 5) {
          breakdown.locality = { match: 'haversine_near', distance_km: distKm, contribution: 0.05 };
          score += 0.05;
        } else if (distKm < 20) {
          breakdown.locality = { match: 'haversine_close', distance_km: distKm, contribution: 0.02 };
          score += 0.02;
        } else if (distKm > 80) {
          breakdown.locality = { match: 'haversine_far', distance_km: distKm, contribution: -0.05 };
          score -= 0.05;
        } else {
          breakdown.locality = { match: 'haversine_medium', distance_km: distKm, contribution: 0 };
        }
      } else if (differentMunicipality) {
        breakdown.locality = { match: 'different_municipality', contribution: -0.05 };
        score -= 0.05;
      } else {
        breakdown.locality = { match: false, contribution: 0 };
      }
    } else if (differentMunicipality) {
      breakdown.locality = { match: 'different_municipality', contribution: -0.05 };
      score -= 0.05;
    } else {
      breakdown.locality = { match: false, contribution: 0 };
    }
  } // end isFeatureEnabled('geo')

  breakdown.total = Math.max(0, Math.min(1, score));
  return { score: breakdown.total, breakdown };
}

// ─── Union-Find ───────────────────────────────────────────────────────────

class UnionFind {
  constructor() {
    this.parent = new Map();
    this.rank   = new Map();
    this.size   = new Map();
    this.members = new Map(); // root → Set di mention_ids
  }

  find(x) {
    if (!this.parent.has(x)) {
      this.parent.set(x, x);
      this.rank.set(x, 0);
      this.size.set(x, 1);
      this.members.set(x, new Set([x]));
    }
    if (this.parent.get(x) !== x) {
      this.parent.set(x, this.find(this.parent.get(x))); // path compression
    }
    return this.parent.get(x);
  }

  getMembers(x) {
    const root = this.find(x);
    return this.members.get(root) ?? new Set([x]);
  }

  getSize(x) {
    return this.size.get(this.find(x)) ?? 1;
  }

  union(x, y) {
    const rx = this.find(x), ry = this.find(y);
    if (rx === ry) return false;

    // Union by rank
    if ((this.rank.get(rx) ?? 0) < (this.rank.get(ry) ?? 0)) {
      this.parent.set(rx, ry);
      this.size.set(ry, (this.size.get(ry) ?? 1) + (this.size.get(rx) ?? 1));
      const mry = this.members.get(ry) ?? new Set();
      for (const m of (this.members.get(rx) ?? new Set())) mry.add(m);
      this.members.set(ry, mry);
      this.members.delete(rx);
    } else {
      this.parent.set(ry, rx);
      this.size.set(rx, (this.size.get(rx) ?? 1) + (this.size.get(ry) ?? 1));
      const mrx = this.members.get(rx) ?? new Set();
      for (const m of (this.members.get(ry) ?? new Set())) mrx.add(m);
      this.members.set(rx, mrx);
      this.members.delete(ry);
      if ((this.rank.get(rx) ?? 0) === (this.rank.get(ry) ?? 0)) {
        this.rank.set(rx, (this.rank.get(rx) ?? 0) + 1);
      }
    }
    return true;
  }

  // Snapshot/restore per rollback vero post-merge.
  //
  // Invariante critica: snapshot() NON chiama find() per evitare
  // path compression prima dello snapshot stesso. Usa i root già
  // noti (passati dall'esterno dopo find() nel loop principale).
  //
  // Costo: O(|membersA| + |membersB|) ≤ O(30) con size cap = 15.
  //
  // Strutture ripristinate: parent (tutti i nodi), rank (root only),
  // size (root only), members (entrambi i root).
  // rank/size sui nodi non-root non sono usati dalla logica — solo
  // i root hanno rank/size significativi in union-by-rank.

  snapshot(rx, ry) {
    // rx e ry sono già i root — passati dall'esterno DOPO find()
    // nel loop principale. Non chiamiamo find() qui per non
    // introdurre ulteriore path compression prima dello snapshot.
    const membersRx = this.members.get(rx) ?? new Set([rx]);
    const membersRy = this.members.get(ry) ?? new Set([ry]);

    // Salva parent di tutti i nodi di entrambi i cluster.
    // Necessario perché find() con path compression può aver già
    // modificato parent di nodi intermedi durante le operazioni
    // precedenti sullo stesso cluster.
    const savedParents = new Map();
    for (const m of membersRx) savedParents.set(m, this.parent.get(m) ?? m);
    for (const m of membersRy) savedParents.set(m, this.parent.get(m) ?? m);

    return {
      rx, ry,
      rankRx:    this.rank.get(rx) ?? 0,
      rankRy:    this.rank.get(ry) ?? 0,
      sizeRx:    this.size.get(rx) ?? 1,
      sizeRy:    this.size.get(ry) ?? 1,
      membersRx: new Set(membersRx),  // copia — non riferimento
      membersRy: new Set(membersRy),
      savedParents,
    };
  }

  restore(snap) {
    // 1. Ripristina parent di TUTTI i nodi coinvolti.
    //    Questo copre anche i nodi che hanno subito path compression
    //    durante find() chiamate dentro union() o validateCluster().
    for (const [node, par] of snap.savedParents) {
      this.parent.set(node, par);
    }

    // 2. Ripristina rank e size dei due root.
    //    I nodi non-root non hanno rank/size significativi.
    this.rank.set(snap.rx, snap.rankRx);
    this.rank.set(snap.ry, snap.rankRy);
    this.size.set(snap.rx, snap.sizeRx);
    this.size.set(snap.ry, snap.sizeRy);

    // 3. Ripristina members map per entrambi i root.
    //    Dopo union() uno dei due root era stato rimosso — lo reinseriamo.
    this.members.set(snap.rx, snap.membersRx);
    this.members.set(snap.ry, snap.membersRy);
  }
}

// ─── Cluster coherence check ──────────────────────────────────────────────
// Prima di ogni union, verifica che ogni membro di clusterA abbia almeno
// un link (score ≥ LINK_THRESHOLD) con almeno un membro di clusterB.

function clusterCoherenceOk(membersA, membersB, scoreMap) {
  for (const ma of membersA) {
    let hasLink = false;
    for (const mb of membersB) {
      const key = `${Math.min(ma,mb)}-${Math.max(ma,mb)}`;
      if ((scoreMap.get(key) ?? 0) >= RESOLVER_CONFIG.LINK_THRESHOLD) {
        hasLink = true;
        break;
      }
    }
    if (!hasLink) return false;
  }
  return true;
}

// ─── Post-merge validation ────────────────────────────────────────────────

function validateCluster(members, mentionMap) {
  const issues = [];

  // Check 1: non più di un battesimo distante > 2 anni
  const baptisms = members
    .map(id => mentionMap.get(id))
    .filter(m => m && m.role === 'baptized' && m.date_year);
  if (baptisms.length > 1) {
    const years = baptisms.map(b => b.date_year);
    const span = Math.max(...years) - Math.min(...years);
    if (span > 2) issues.push({ type: 'multiple_baptisms', span, severity: 'critical' });
  }

  // Check 2: eventi dopo la morte
  const deaths = members
    .map(id => mentionMap.get(id))
    .filter(m => m && m.role === 'deceased' && m.date_year);
  if (deaths.length > 0) {
    const deathYear = Math.min(...deaths.map(d => d.date_year));
    const afterDeath = members
      .map(id => mentionMap.get(id))
      .filter(m => m && m.role !== 'deceased' && m.date_year && m.date_year > deathYear + 1);
    if (afterDeath.length > 0) {
      issues.push({ type: 'events_after_death', deathYear, count: afterDeath.length, severity: 'critical' });
    }
  }

  // Check 3: span temporale eccessivo
  const years = members
    .map(id => mentionMap.get(id))
    .filter(m => m && m.date_year)
    .map(m => m.date_year);
  if (years.length > 1) {
    const span = Math.max(...years) - Math.min(...years);
    if (span > RESOLVER_CONFIG.MAX_YEAR_DELTA) {
      issues.push({ type: 'excessive_timespan', span, severity: 'warning' });
    }
  }

  return issues;
}

// ─── Gender inference (D165) ──────────────────────────────────────────────
//
// Inferisce il gender del cluster dalla majority dei ruoli e dei nomi.
// Usato da build-family-units.js per validare i ruoli nelle family_unit:
// se father_person_id ha gender=female o mother_person_id ha gender=male,
// è un over-merge del resolver (es. caso ricorrente Lucrezia Cotroneo
// etichettata come padre nel gold standard manuale).
//
// Soglia di certezza: 0.85. Sotto questa soglia il gender è 'unknown',
// che è già di per sé un segnale diagnostico utile (cluster misto =
// over-merging sospetto).

const MALE_NAME_EXCEPTIONS = new Set([
  'andrea', 'luca', 'mattia', 'elia', 'nicola', 'attila',
  'tobia', 'gioacchino', 'battista', 'enea', 'isaia', 'geremia',
  'baldassarre', 'ezechia', 'giona', 'amedeo',
]);

const FEMALE_NAME_EXCEPTIONS = new Set([
  // Rari nel corpus calabrese ma li gestiamo per completezza
  'carmen', 'doris', 'iris', 'judith', 'ester',
]);

const MALE_NAMES_E = new Set([
  'giuseppe', 'gabriele', 'salvatore', 'natale', 'pasquale',
  'achille', 'enrico', 'felice', 'simone', 'cesare', 'ettore',
  'oreste', 'emanuele', 'raffaele', 'michele', 'daniele',
  'samuele', 'gaspare', 'baldassarre',
]);

const FEMALE_NAMES_E = new Set([
  'beatrice', 'agnese', 'irene', 'adelaide', 'matilde',
  'clotilde', 'edvige', 'cunegonde', 'isabbe',
]);

function guessGenderFromName(name) {
  if (!name) return null;
  // Prendi solo il primo nome di un nome composto
  const n = name.trim().toLowerCase().split(/\s+/)[0]
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (!n) return null;

  if (MALE_NAME_EXCEPTIONS.has(n)) return 'male';
  if (FEMALE_NAME_EXCEPTIONS.has(n)) return 'female';

  // Regola morfologica standard
  if (n.endsWith('a')) return 'female';
  if (n.endsWith('o') || n.endsWith('i')) return 'male';
  if (n.endsWith('e')) {
    if (MALE_NAMES_E.has(n)) return 'male';
    if (FEMALE_NAMES_E.has(n)) return 'female';
  }
  return null;
}

function inferGender(mentions) {
  let male = 0, female = 0;

  for (const m of mentions) {
    // Segnali da role (forti)
    if (m.role === 'father' || m.role === 'groom' || m.role === 'godfather') {
      male++;
    } else if (m.role === 'mother' || m.role === 'bride' || m.role === 'godmother') {
      female++;
    } else if (m.name_first) {
      // Per ruoli neutri (baptized, deceased, subject, confirmed),
      // il gender va dedotto dal nome
      const g = guessGenderFromName(m.name_first);
      if (g === 'male') male++;
      else if (g === 'female') female++;
    }
  }

  const total = male + female;
  if (total === 0) return 'unknown';

  const maleRatio = male / total;
  if (maleRatio >= 0.85) return 'male';
  if (maleRatio <= 0.15) return 'female';
  return 'unknown';  // cluster misto sopra soglia → over-merging sospetto
}

// ─── Costruzione gold_person da cluster ───────────────────────────────────

function buildGoldPerson(members, mentionMap, clusterScores) {
  const mentions = members.map(id => mentionMap.get(id)).filter(Boolean);

  // name_last: majority vote
  const lastCounts = {};
  for (const m of mentions) if (m.name_last) lastCounts[m.name_last] = (lastCounts[m.name_last]??0)+1;
  const nameLast = Object.entries(lastCounts).sort((a,b) => b[1]-a[1])[0]?.[0] ?? null;
  const nameVariants = Object.keys(lastCounts);

  // name_first: majority vote
  const firstCounts = {};
  for (const m of mentions) if (m.name_first) firstCounts[m.name_first] = (firstCounts[m.name_first]??0)+1;
  const nameFirst = Object.entries(firstCounts).sort((a,b) => b[1]-a[1])[0]?.[0] ?? null;

  // birth_year: da battesimo o mediana stime
  const baptism = mentions.find(m => m.role === 'baptized' && m.date_year);
  let birthYear = baptism?.date_year ?? null;
  if (!birthYear) {
    const ests = mentions.map(m => m.birth_year_estimated).filter(Boolean).sort((a,b)=>a-b);
    if (ests.length > 0) birthYear = ests[Math.floor(ests.length/2)]; // mediana
  }
  const birthYearMin = mentions.map(m => m.birth_year_min).filter(Boolean).reduce((a,b)=>Math.min(a,b), null);
  const birthYearMax = mentions.map(m => m.birth_year_max).filter(Boolean).reduce((a,b)=>Math.max(a,b), null);

  // death_year
  const death = mentions.find(m => m.role === 'deceased' && m.date_year);
  const deathYear = death?.date_year ?? null;

  // padre: majority vote fonetico
  const fatherCounts = {};
  for (const m of mentions) {
    if (m.father_name_last) {
      const key = soundexIT(m.father_name_last) ?? m.father_name_last;
      if (!fatherCounts[key]) fatherCounts[key] = { count: 0, name: m.father_name_last, first: m.father_name_first };
      fatherCounts[key].count++;
    }
  }
  const topFather = Object.values(fatherCounts).sort((a,b)=>b.count-a.count)[0];

  // locality primaria
  const localityCounts = {};
  for (const m of mentions) if (m.locality) localityCounts[m.locality] = (localityCounts[m.locality]??0)+1;
  const localityPrimary = Object.entries(localityCounts).sort((a,b)=>b[1]-a[1])[0]?.[0] ?? null;

  // confidence: media degli score che hanno formato il cluster
  const scores = clusterScores.filter(s => s > 0);
  const confidenceScore = scores.length > 0
    ? scores.reduce((a,b)=>a+b,0) / scores.length
    : 0.85;

  // lifecycle
  const lifecycle = mentions
    .filter(m => m.date_year)
    .sort((a,b) => a.date_year - b.date_year)
    .map(m => ({ year: m.date_year, role: m.role, mention_id: m.id }));

  // Validazione
  const issues = validateCluster(members, mentionMap);
  const hasCritical = issues.some(i => i.severity === 'critical');
  const hasWarning  = issues.some(i => i.severity === 'warning');

  return {
    name_last:        nameLast,
    name_first:       nameFirst,
    name_variants:    JSON.stringify(nameVariants),
    birth_year:       birthYear,
    birth_year_min:   birthYearMin,
    birth_year_max:   birthYearMax,
    death_year:       deathYear,
    father_name_last:  topFather?.name ?? null,
    father_name_first: topFather?.first ?? null,
    father_variants:   JSON.stringify(Object.values(fatherCounts).map(f=>f.name)),
    locality_primary:  localityPrimary,
    cluster_size:      members.length,
    confidence_score:  Math.round(confidenceScore * 1000) / 1000,
    gender:            inferGender(mentions),    // D165
    needs_review:      hasCritical || hasWarning,
    cluster_invalid:   false,
    review_reasons:    issues.length > 0 ? JSON.stringify(issues) : null,
    lifecycle:         JSON.stringify(lifecycle),
    resolver_version:  RESOLVER_VERSION,
    resolver_config:   JSON.stringify(RESOLVER_CONFIG),
  };
}

// ─── Formattazione ETA ────────────────────────────────────────────────────

function formatEta(seconds) {
  if (!seconds || seconds < 0) return '?';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds/60)}m${seconds%60}s`;
  return `${Math.floor(seconds/3600)}h${Math.floor((seconds%3600)/60)}m`;
}

// ─── Run principale ───────────────────────────────────────────────────────

function formatTs(d) {
  return d.toISOString().replace('T',' ').slice(0,19);
}

async function run() {
  const RUN_START = new Date();
  console.log(`\n[resolver] ${RESOLVER_VERSION} — Entity Resolution Gold layer`);
  console.log(`[resolver] Avvio: ${formatTs(RUN_START)}`);
  console.log(`[resolver] Config: merge≥${RESOLVER_CONFIG.MERGE_THRESHOLD} link≥${RESOLVER_CONFIG.LINK_THRESHOLD} maxDelta=${RESOLVER_CONFIG.MAX_YEAR_DELTA}y`);
  // D201: log dei feature flags attivi (ablation T1)
  const enabledFlags = [...FEATURE_FLAGS].sort();
  const disabledFlags = [...VALID_FLAGS].filter(f => !FEATURE_FLAGS.has(f)).sort();
  if (FEATURE_FLAGS_RAW !== undefined) {
    console.log(`[resolver] Feature flags ABLATION (D201): enabled=[${enabledFlags.join(',') || 'none'}] disabled=[${disabledFlags.join(',') || 'none'}]`);
  } else {
    console.log(`[resolver] Feature flags: ALL ENABLED (baseline canonico v2g)`);
  }
  if (DRY_RUN)      console.log('[resolver] DRY-RUN: nessuna scrittura');
  if (LOCALITY)     console.log(`[resolver] Subset locality: ${LOCALITY.join(', ')}`);
  if (LIMIT_BLOCKS) console.log(`[resolver] Limite blocchi: ${LIMIT_BLOCKS}`);

  const client = await pool.connect();

  // Totali per il run summary
  const runStats = {
    resolver_version: RESOLVER_VERSION,
    config: RESOLVER_CONFIG,
    feature_flags: {                     // D201: tracciato nel report
      enabled:  enabledFlags,
      disabled: disabledFlags,
      raw_env:  FEATURE_FLAGS_RAW ?? null,
    },
    started_at: new Date().toISOString(),
    locality_filter: LOCALITY ?? 'all',
    totals: {
      mentions_processed: 0,
      blocks_generated: 0,
      pairs_generated: 0,
      pairs_hard_rejected: 0,
      pairs_above_link: 0,
      pairs_above_merge: 0,
      merges_executed: 0,
      merges_rollback: 0,
      links_saved: 0,
      gold_persons_created: 0,
      needs_review_count: 0,
    },
    cluster_size_distribution: { '1': 0, '2': 0, '3-5': 0, '6-10': 0, '11-15': 0, '>15': 0 },
  };

  try {
    // ── FASE 1: Carica menzioni dal Clean ──────────────────────────────────
    // Checkpoint: --resume-from=FASE6 → salta tutto fino alla fase 6
    if (RESUME_FROM === 'FASE6') {
      console.log('[resolver] RESUME da FASE 6 — rigenerazione relazioni genealogiche');
      const startF6r = new Date();
      console.log(`[resolver] FASE 6 — Costruzione relazioni genealogiche... [${formatTs(startF6r)}]`);
      await buildRelations(client, startF6r);
      console.log(`[resolver] FASE 6 completata in ${((Date.now()-startF6r)/1000).toFixed(0)}s [${formatTs(new Date())}]`);
      return;
    }

    const startF1 = new Date();
    console.log(`\n[resolver] FASE 1 — Caricamento menzioni... [${formatTs(startF1)}]`);

    const localityFilter = LOCALITY
      ? `AND rs.locality_raw ILIKE ANY(ARRAY[${LOCALITY.map((_,i)=>`$${i+1}`).join(',')}])`
      : '';

    const { rows: mentions } = await client.query(`
      SELECT
        pm.id,
        pm.name_last,
        pm.name_first,
        pm.name_last_soundex,
        pm.name_last_metaphone,
        pm.birth_year_estimated,
        pm.birth_year_min,
        pm.birth_year_max,
        pm.role,
        pm.is_deceased,
        pm.unknown_parent,
        pm.act_id,
        -- D164: nonni estratti dalle formule trinomie "X fu Y e Z W"
        -- NULL per mention senza formula estesa (~60-70% del corpus)
        pm.grandfather_first,
        pm.grandmother_first,
        pm.grandmother_last,
        pm.extended_formula,
        ca.date_year,
        ca.act_type,
        -- D121: usa locality_normalized (da V010 via cleaner v3) invece di locality_raw
        -- Permette di confrontare 'Arasì' con 'Arasì' invece di 'arasi' con 'reggiosfilippoegiacomo'
        COALESCE(ca.locality_normalized, rs.locality_raw) AS locality,
        rs.municipality_modern AS municipality_modern,
        -- D116: place_id per distanza Haversine precomputata in geo_place_distance
        gpa.place_id AS place_id,
        -- Padre: cerca menzione father nello stesso atto
        (SELECT pm2.name_last FROM clean.clean_person_mention pm2
         WHERE pm2.act_id = pm.act_id AND pm2.role = 'father' LIMIT 1) AS father_name_last,
        (SELECT pm2.name_first FROM clean.clean_person_mention pm2
         WHERE pm2.act_id = pm.act_id AND pm2.role = 'father' LIMIT 1) AS father_name_first,
        -- Madre
        (SELECT pm2.name_last FROM clean.clean_person_mention pm2
         WHERE pm2.act_id = pm.act_id AND pm2.role = 'mother' LIMIT 1) AS mother_name_last,
        -- D123: gold_person_id del padre e della madre (segnale family)
        -- Disponibile solo dopo il primo run ER — NULL al primo run, popolato dai run successivi
        (SELECT pm2.gold_person_id FROM clean.clean_person_mention pm2
         WHERE pm2.act_id = pm.act_id AND pm2.role = 'father'
           AND pm2.gold_person_id IS NOT NULL LIMIT 1) AS father_gold_id,
        (SELECT pm2.gold_person_id FROM clean.clean_person_mention pm2
         WHERE pm2.act_id = pm.act_id AND pm2.role = 'mother'
           AND pm2.gold_person_id IS NOT NULL LIMIT 1) AS mother_gold_id,
        -- D123 sibling: family_id dalla tabella family_unit (via padre o madre)
        -- Permette di rilevare fratelli: stessa family_unit + anni compatibili
        (SELECT pfl.family_id FROM gold.person_family_link pfl
         JOIN clean.clean_person_mention pm3
           ON pm3.act_id = pm.act_id AND pm3.role = 'father'
           AND pm3.gold_person_id IS NOT NULL
         WHERE pfl.person_id = pm3.gold_person_id AND pfl.role = 'father'
         LIMIT 1) AS family_id,
        -- D136: padrino/madrina risolti — NULL al primo run, attivi dal secondo
        (SELECT pm4.gold_person_id FROM clean.clean_person_mention pm4
         WHERE pm4.act_id = pm.act_id AND pm4.role = 'godfather'
           AND pm4.gold_person_id IS NOT NULL LIMIT 1) AS godfather_gold_id,
        (SELECT pm5.gold_person_id FROM clean.clean_person_mention pm5
         WHERE pm5.act_id = pm.act_id AND pm5.role = 'godmother'
           AND pm5.gold_person_id IS NOT NULL LIMIT 1) AS godmother_gold_id
      FROM clean.clean_person_mention pm
      JOIN clean.clean_act ca ON ca.id = pm.act_id
      JOIN raw.raw_source rs ON rs.id = ca.raw_source_id
      -- D116: join per ottenere place_id dalla gerarchia geografica
      LEFT JOIN clean.geo_place_alias gpa
        ON gpa.alias = lower(COALESCE(ca.locality_normalized, rs.locality_raw))
      WHERE pm.name_last_soundex IS NOT NULL
        AND pm.role IN ('baptized','confirmed','groom','bride','subject',
                        'deceased','father','mother')
        AND pm.name_illegible = FALSE
        AND pm.unknown_parent = FALSE
        ${localityFilter}
    `, LOCALITY ?? []);

    console.log(`[resolver] ${mentions.length.toLocaleString()} menzioni caricate`);
    runStats.totals.mentions_processed = mentions.length;

    // Mappa id → menzione per accesso rapido
    const mentionMap = new Map(mentions.map(m => [m.id, m]));
    console.log(`[resolver] FASE 1 completata in ${((Date.now()-startF1)/1000).toFixed(1)}s [${formatTs(new Date())}]`);

    // ── Cache distanze Haversine (D116) ────────────────────────────────────
    // Carica tutte le distanze precomputate in memoria per lookup O(1) nello scoring.
    // Chiave: "min_id_max_id", valore: distance_km
    const geoDistanceCache = new Map();
    try {
      const { rows: dists } = await client.query(
        'SELECT place_a_id, place_b_id, distance_km FROM clean.geo_place_distance'
      );
      for (const d of dists) {
        geoDistanceCache.set(`${d.place_a_id}_${d.place_b_id}`, parseFloat(d.distance_km));
      }
      console.log(`[resolver] Cache distanze Haversine: ${geoDistanceCache.size} coppie caricate`);
    } catch (e) {
      console.warn('[resolver] geo_place_distance non disponibile — segnale Haversine disabilitato');
    }

    // ── FASE 2: Blocking fonetico + temporale ──────────────────────────────
    const startF2 = new Date();
    console.log(`[resolver] FASE 2 — Generazione blocchi... [${formatTs(startF2)}]`);

    // Blocco = (soundex, decade_bucket)
    const blocks = new Map();
    for (const m of mentions) {
      const soundex = m.name_last_soundex;
      const decade  = m.birth_year_estimated
        ? Math.floor(m.birth_year_estimated / RESOLVER_CONFIG.DECADE_BUCKET_SIZE) * RESOLVER_CONFIG.DECADE_BUCKET_SIZE
        : 'unknown';
      const key = `${soundex}_${decade}`;
      if (!blocks.has(key)) blocks.set(key, []);
      blocks.get(key).push(m);
    }

    console.log(`[resolver] ${blocks.size.toLocaleString()} blocchi generati`);
    runStats.totals.blocks_generated = blocks.size;
    console.log(`[resolver] FASE 2 completata in ${((Date.now()-startF2)/1000).toFixed(1)}s [${formatTs(new Date())}]`);

    // ── FASE 3+4: Scoring coppie e clustering ──────────────────────────────
    const startF3 = new Date();
    console.log(`[resolver] FASE 3 — Scoring coppie... [${formatTs(startF3)}]`);

    // candidatePairs globale rimossa (OOM) — elaborazione per blocco

    // Strutture Union-Find — inizializzate prima del loop blocchi
    const uf = new UnionFind();
    let linksCount = 0; // conta link probabilistici senza accumularli in memoria
    // I link vengono materializzati in fase 5 con query su gold_person_id
    const mergeScores = new Map();
    let mergesExecuted = 0, mergesRollback = 0;
    const rollbackReasons = {};

    const pairScoreIndex = new Map(); // coppie ≥ link threshold per coherence check
    const blockEntries = [...blocks.entries()];
    const totalBlocks = LIMIT_BLOCKS ? Math.min(blockEntries.length, LIMIT_BLOCKS) : blockEntries.length;
    const startPhase3 = Date.now();

    for (let bi = 0; bi < totalBlocks; bi++) {
      const [blockKey, blockMembers] = blockEntries[bi];

      const blockLog = {
        block: blockKey,
        size: blockMembers.length,
        pairs: 0, hard_rejected: 0, above_link: 0, above_merge: 0,
      };
      const blockPairs = []; // coppie di questo blocco — svuotato dopo elaborazione

      // Genera tutte le coppie nel blocco
      for (let i = 0; i < blockMembers.length; i++) {
        for (let j = i + 1; j < blockMembers.length; j++) {
          const a = blockMembers[i], b = blockMembers[j];
          blockLog.pairs++;
          runStats.totals.pairs_generated++;

          // Vincoli duri
          const { isRejected, rejects } = checkHardRejects(a, b);
          if (isRejected) {
            blockLog.hard_rejected++;
            runStats.totals.pairs_hard_rejected++;
            // Salva in evidence solo i rejected significativi (padre incompatibile)
            if (rejects.fathers_incompatible) {
              blockPairs.push({
                idA: a.id, idB: b.id, score: 0,
                breakdown: {}, hardRejects: rejects,
                matchType: 'rejected_hard',
              });
            }
            continue;
          }

          // Scoring
          const { score, breakdown } = calculateScore(a, b, geoDistanceCache);

          if (score >= RESOLVER_CONFIG.LINK_THRESHOLD) {
            // Salva in pairScoreIndex solo coppie rilevanti per coherence check
            const pairKey = `${Math.min(a.id,b.id)}-${Math.max(a.id,b.id)}`;
            pairScoreIndex.set(pairKey, score);
            blockLog.above_link++;
            runStats.totals.pairs_above_link++;
            if (score >= RESOLVER_CONFIG.MERGE_THRESHOLD) {
              blockLog.above_merge++;
              runStats.totals.pairs_above_merge++;
            }
            blockPairs.push({
              idA: a.id, idB: b.id, score,
              breakdown, hardRejects: rejects,
              matchType: score >= RESOLVER_CONFIG.MERGE_THRESHOLD ? 'merge' : 'link',
            });
          }
        }
      }

      // Elabora immediatamente le coppie di questo blocco (evita OOM)
      blockPairs.sort((a, b) => b.score - a.score || a.idA - b.idA || a.idB - b.idB);
      for (const pair of blockPairs) {
        if (pair.matchType === 'rejected_hard') continue;
        const { idA, idB, score } = pair;
        if (score < RESOLVER_CONFIG.MERGE_THRESHOLD) { linksCount++; continue; } // link: score < merge threshold
        const sizeA = uf.getSize(idA), sizeB = uf.getSize(idB);
        const newSize = sizeA + sizeB;
        const dynThreshold = newSize > RESOLVER_CONFIG.MAX_CLUSTER_SIZE
          ? RESOLVER_CONFIG.LARGE_CLUSTER_THRESHOLD : RESOLVER_CONFIG.MERGE_THRESHOLD;
        if (score < dynThreshold) { linksCount++; continue; } // link: cluster troppo grande
        const rx = uf.find(idA), ry = uf.find(idB);
        if (rx === ry) continue;
        const membersA = uf.members.get(rx) ?? new Set([idA]);
        const membersB = uf.members.get(ry) ?? new Set([idB]);
        if (membersA.size > 1 && membersB.size > 1 && !clusterCoherenceOk(membersA, membersB, pairScoreIndex)) {
          linksCount++; continue; // link: coherence fallita
        }
        const snap = uf.snapshot(rx, ry);
        const merged = uf.union(idA, idB);
        if (!merged) continue;
        const newRoot = uf.find(idA);
        const newMembers = [...uf.getMembers(newRoot)];
        const issues = validateCluster(newMembers, mentionMap);
        const hasCritical = issues.some(i => i.severity === 'critical');
        if (hasCritical) {
          uf.restore(snap);
          const checkRx = uf.find(idA), checkRy = uf.find(idB);
          if (checkRx !== snap.rx || checkRy !== snap.ry) {
            throw new Error(`[resolver] FATAL: restore() inconsistente. idA=${idA}→${snap.rx} got ${checkRx}. idB=${idB}→${snap.ry} got ${checkRy}. score=${score.toFixed(3)} sizeA=${snap.membersRx.size} sizeB=${snap.membersRy.size} issues=${JSON.stringify(issues.map(i=>i.type))}`);
          }
          mergesRollback++; runStats.totals.merges_rollback++;
          for (const issue of issues) rollbackReasons[issue.type] = (rollbackReasons[issue.type] ?? 0) + 1;
          linksCount++; // link: rollback post-merge
          // D154: logga coppia rollback in evidence buffer
          if (!DRY_RUN) {
            evidenceBuffer.push({
              idA, idB, score,
              matchType: 'rollback',
              hardRejects: issues.reduce((acc, i) => { acc[i.type] = true; return acc; }, {}),
              breakdown: blockPairs.find(p => p.idA === idA && p.idB === idB)?.breakdown ?? {},
              postMergeChecks: { failed_checks: issues.map(i => i.type) },
            });
          }
          continue;
        }
        mergesExecuted++;
        if (!mergeScores.has(newRoot)) mergeScores.set(newRoot, []);
        mergeScores.get(newRoot).push(score);
        // D154: logga coppia merge in evidence buffer
        if (!DRY_RUN) {
          const pairBD = blockPairs.find(p => p.idA === idA && p.idB === idB);
          evidenceBuffer.push({
            idA, idB, score,
            matchType: 'merge',
            hardRejects: {},
            breakdown: pairBD?.breakdown ?? {},
            postMergeChecks: {},
          });
        }
      }
      blockPairs.length = 0; // libera memoria blocco
      pairScoreIndex.clear();  // svuota dopo ogni blocco — coppie di blocchi diversi non interagiscono
      // D154: flush evidence buffer ogni EVIDENCE_BATCH_SIZE o ogni blocco
      if (!DRY_RUN && evidenceBuffer.length >= EVIDENCE_BATCH_SIZE) {
        await flushEvidenceBuffer(client);
      }

      // Progress bar con ETA
      const elapsed = (Date.now() - startPhase3) / 1000;
      const rate = (bi + 1) / elapsed;
      const remaining = totalBlocks - bi - 1;
      const eta = formatEta(Math.round(remaining / rate));
      const pct = (((bi+1) / totalBlocks) * 100).toFixed(1);
      const bar = '█'.repeat(Math.round((bi+1)/totalBlocks*20)).padEnd(20,'░');
      const elapsedF3 = (Date.now() - startF3) / 1000;
      process.stdout.write(
        `\r[resolver] FASE 3 [${bar}] ${pct}% (${bi+1}/${totalBlocks} blocchi) ` +
        `— ${runStats.totals.pairs_above_link.toLocaleString()} coppie ≥link` +
        ` — trascorso: ${formatEta(Math.round(elapsedF3))} — ETA: ${eta}`
      );
    }
    process.stdout.write('\n');



    // D154: flush finale evidence buffer residuo
    if (!DRY_RUN && evidenceBuffer.length > 0) {
      await flushEvidenceBuffer(client);
    }

    runStats.totals.merges_executed = mergesExecuted;
    runStats.totals.links_saved = linksCount;
    console.log(`[resolver] FASE 3 completata in ${((Date.now()-startF3)/1000).toFixed(0)}s [${formatTs(new Date())}]`);
    console.log(`[resolver] ${mergesExecuted} merge definitivi, ${linksCount} link probabilistici, ${mergesRollback} rollback (→ link)`);
    if (mergesRollback > 0) {
      console.log('[resolver] Motivi rollback:');
      for (const [reason, cnt] of Object.entries(rollbackReasons).sort((a,b) => b[1]-a[1])) {
        console.log(`  ${reason}: ${cnt.toLocaleString()}`);
      }
    }
    // Stima distribuzione cluster in memoria
    const clusterSizeEst = { '1': 0, '2': 0, '3-5': 0, '6-10': 0, '11-15': 0, '>15': 0 };
    const clusterRootsEst = new Map();
    for (const m of mentions) {
      const root = uf.find(m.id);
      clusterRootsEst.set(root, (clusterRootsEst.get(root) ?? 0) + 1);
    }
    for (const sz of clusterRootsEst.values()) {
      if (sz === 1)       clusterSizeEst['1']++;
      else if (sz === 2)  clusterSizeEst['2']++;
      else if (sz <= 5)   clusterSizeEst['3-5']++;
      else if (sz <= 10)  clusterSizeEst['6-10']++;
      else if (sz <= 15)  clusterSizeEst['11-15']++;
      else                clusterSizeEst['>15']++;
    }
    console.log('[resolver] Distribuzione cluster stimata:');
    for (const [k, v] of Object.entries(clusterSizeEst)) {
      if (v > 0) console.log(`  size ${k}: ${v.toLocaleString()}`);
    }
    if (clusterSizeEst['>15'] > 0) console.log(`  ⚠️  ${clusterSizeEst['>15']} cluster >15`);

    // ── FASE 5: Materializzazione nel DB ───────────────────────────────────
    // Checkpoint: --resume-from=FASE5 → non è supportato facilmente
    // perché uf (Union-Find) non è persistito su disco.
    // Per ora, FASE5 richiede il rifacimento delle fasi 1-3 in memoria.
    // TODO: serializzare uf su file per checkpoint completo.

    if (DRY_RUN) {
      console.log('[resolver] DRY-RUN: skip materializzazione DB');
    } else {
      const startF5 = new Date();
      console.log(`[resolver] FASE 5 — Materializzazione Gold layer... [${formatTs(startF5)}]`);

      // Raccogli cluster unici
      const clusterRoots = new Map(); // root → [member_ids]
      for (const m of mentions) {
        const root = uf.find(m.id);
        if (!clusterRoots.has(root)) clusterRoots.set(root, []);
        clusterRoots.get(root).push(m.id);
      }

      const totalClusters = clusterRoots.size;
      let clustersProcessed = 0;
      const startPhase5 = Date.now();

      for (const [root, members] of clusterRoots) {
        const scores = mergeScores.get(root) ?? [];
        const goldPerson = buildGoldPerson(members, mentionMap, scores);

        // INSERT gold_person
        const { rows: gpRows } = await client.query(`
          INSERT INTO gold.gold_person (
            name_last, name_first, name_variants,
            birth_year, birth_year_min, birth_year_max, death_year,
            father_name_last, father_name_first, father_variants,
            locality_primary, cluster_size, confidence_score, gender,
            needs_review, cluster_invalid, review_reasons, lifecycle,
            resolver_version, resolver_config
          ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20
          ) RETURNING id
        `, [
          goldPerson.name_last, goldPerson.name_first, goldPerson.name_variants,
          goldPerson.birth_year, goldPerson.birth_year_min, goldPerson.birth_year_max, goldPerson.death_year,
          goldPerson.father_name_last, goldPerson.father_name_first, goldPerson.father_variants,
          goldPerson.locality_primary, goldPerson.cluster_size, goldPerson.confidence_score, goldPerson.gender,
          goldPerson.needs_review, goldPerson.cluster_invalid, goldPerson.review_reasons, goldPerson.lifecycle,
          goldPerson.resolver_version, goldPerson.resolver_config,
        ]);

        const goldPersonId = gpRows[0].id;
        runStats.totals.gold_persons_created++;
        if (goldPerson.needs_review) runStats.totals.needs_review_count++;

        // UPDATE clean_person_mention con gold_person_id
        await client.query(`
          UPDATE clean.clean_person_mention
          SET gold_person_id = $1
          WHERE id = ANY($2::BIGINT[])
        `, [goldPersonId, members]);

        // Distribuzione cluster size
        const sz = members.length;
        if (sz === 1)       runStats.cluster_size_distribution['1']++;
        else if (sz === 2)  runStats.cluster_size_distribution['2']++;
        else if (sz <= 5)   runStats.cluster_size_distribution['3-5']++;
        else if (sz <= 10)  runStats.cluster_size_distribution['6-10']++;
        else if (sz <= 15)  runStats.cluster_size_distribution['11-15']++;
        else                runStats.cluster_size_distribution['>15']++;

        clustersProcessed++;

        // Progress bar con ETA
        const elapsed = (Date.now() - startPhase5) / 1000;
        const rate = clustersProcessed / elapsed;
        const remaining = totalClusters - clustersProcessed;
        const eta = formatEta(Math.round(remaining / rate));
        const pct = ((clustersProcessed / totalClusters) * 100).toFixed(1);
        const bar = '█'.repeat(Math.round(clustersProcessed/totalClusters*20)).padEnd(20,'░');
        const elapsedF5 = (Date.now() - startF5) / 1000;
        process.stdout.write(
          `\r[resolver] FASE 5 [${bar}] ${pct}% (${clustersProcessed.toLocaleString()}/${totalClusters.toLocaleString()}) ` +
          `— trascorso: ${formatEta(Math.round(elapsedF5))} — ETA: ${eta}`
        );
      }
      process.stdout.write('\n');

      // Link probabilistici: non salvati in memoria (OOM prevention)
      // Vengono ricreati con query post-run se necessario
      console.log(`[resolver] FASE 5 completata in ${((Date.now()-startF5)/1000).toFixed(0)}s [${formatTs(new Date())}]`);
      console.log(`[resolver] ${linksCount.toLocaleString()} link probabilistici (non materializzati per limiti memoria)`);
      console.log(`[resolver] D154: evidence logged ${(mergesExecuted + mergesRollback).toLocaleString()} coppie (merge+rollback)`);

      // ── FASE 6: Costruzione relazioni genealogiche ─────────────────────
      const startF6 = new Date();
      console.log(`[resolver] FASE 6 — Costruzione relazioni genealogiche... [${formatTs(startF6)}]`);
      await buildRelations(client, startF6);
      console.log(`[resolver] FASE 6 completata in ${((Date.now()-startF6)/1000).toFixed(0)}s [${formatTs(new Date())}]`);
    }

    // ── Report finale ──────────────────────────────────────────────────────
    runStats.completed_at = new Date().toISOString();
    const reportPath = path.join(REPORTS_DIR, 'resolver_run.json');
    fs.writeFileSync(reportPath, JSON.stringify(runStats, null, 2));

    console.log('\n' + '═'.repeat(70));
    console.log(`  RESOLVER REPORT — ${RESOLVER_VERSION}`);
    console.log('═'.repeat(70));
    console.log(`  Menzioni processate:   ${runStats.totals.mentions_processed.toLocaleString()}`);
    console.log(`  Blocchi generati:      ${runStats.totals.blocks_generated.toLocaleString()}`);
    console.log(`  Coppie generate:       ${runStats.totals.pairs_generated.toLocaleString()}`);
    console.log(`  Hard rejected:         ${runStats.totals.pairs_hard_rejected.toLocaleString()}`);
    console.log(`  Sopra link threshold:  ${runStats.totals.pairs_above_link.toLocaleString()}`);
    console.log(`  Sopra merge threshold: ${runStats.totals.pairs_above_merge.toLocaleString()}`);
    console.log(`  Merge eseguiti:        ${runStats.totals.merges_executed.toLocaleString()}`);
    console.log(`  Needs review:          ${runStats.totals.needs_review_count.toLocaleString()}`);
    console.log(`  Gold persons creati:   ${runStats.totals.gold_persons_created.toLocaleString()}`);
    console.log('\n  Distribuzione cluster:');
    for (const [k,v] of Object.entries(runStats.cluster_size_distribution)) {
      console.log(`    size ${k}: ${v.toLocaleString()}`);
    }
    console.log('═'.repeat(70));
    const runDuration = ((Date.now() - RUN_START) / 1000 / 60).toFixed(1);
    console.log(`  Avvio:    ${formatTs(RUN_START)}`);
    console.log(`  Fine:     ${formatTs(new Date())}`);
    console.log(`  Durata:   ${runDuration} minuti`);
    console.log('═'.repeat(70) + '\n');

  } finally {
    client.release();
    await pool.end();
  }
}

// ─── Costruzione relazioni genealogiche ───────────────────────────────────

async function buildRelations(client, startTime) {
  // Per ogni atto, crea relazioni padre/madre → figlio, coniuge, padrino
  const { rows: acts } = await client.query(`
    SELECT DISTINCT ca.id AS act_id, ca.act_type
    FROM clean.clean_act ca
    JOIN clean.clean_person_mention pm ON pm.act_id = ca.id
    WHERE pm.gold_person_id IS NOT NULL
  `);

  const totalActs = acts.length;
  let relCount = 0;
  let actsDone = 0;
  const start = startTime ?? new Date();
  console.log(`[resolver] FASE 6 — ${totalActs.toLocaleString()} atti da processare`);

  for (const act of acts) {
    const { rows: actMentions } = await client.query(`
      SELECT pm.role, pm.gold_person_id, ca.date_year
      FROM clean.clean_person_mention pm
      JOIN clean.clean_act ca ON ca.id = pm.act_id
      WHERE pm.act_id = $1 AND pm.gold_person_id IS NOT NULL
    `, [act.act_id]);

    const byRole = {};
    for (const m of actMentions) {
      if (!byRole[m.role]) byRole[m.role] = [];
      byRole[m.role].push(m.gold_person_id);
    }

    const dateYear = actMentions[0]?.date_year;
    const evidence = JSON.stringify({ act_id: act.act_id, act_type: act.act_type, date_year: dateYear });

    // Relazioni padre/madre → soggetto
    const subjects = [
      ...(byRole['baptized'] ?? []),
      ...(byRole['confirmed'] ?? []),
      ...(byRole['subject'] ?? []),
      ...(byRole['deceased'] ?? []),
    ];
    for (const subjectId of subjects) {
      for (const fatherId of (byRole['father'] ?? [])) {
        if (fatherId !== subjectId) {
          await upsertRelation(client, fatherId, subjectId, 'father_of', 0.90, evidence);
          relCount++;
        }
      }
      for (const motherId of (byRole['mother'] ?? [])) {
        if (motherId !== subjectId) {
          await upsertRelation(client, motherId, subjectId, 'mother_of', 0.90, evidence);
          relCount++;
        }
      }
    }

    // Relazione coniuge (matrimoni)
    if (act.act_type === 'marriage') {
      const grooms = byRole['groom'] ?? [];
      const brides  = byRole['bride']  ?? [];
      for (const g of grooms) for (const b of brides) {
        await upsertRelation(client, g, b, 'spouse_of', 0.95, evidence);
        relCount++;
      }
    }

    // D136 — Relazione godparent_of (padrino/madrina → battezzato/cresimato)
    const godchildren = [
      ...(byRole['baptized']  ?? []),
      ...(byRole['confirmed'] ?? []),
    ];
    for (const childId of godchildren) {
      for (const gdfId of (byRole['godfather'] ?? [])) {
        if (gdfId !== childId) {
          await upsertRelation(client, gdfId, childId, 'godparent_of', 0.85, evidence);
          relCount++;
        }
      }
      for (const gdmId of (byRole['godmother'] ?? [])) {
        if (gdmId !== childId) {
          await upsertRelation(client, gdmId, childId, 'godparent_of', 0.85, evidence);
          relCount++;
        }
      }
    }

    actsDone++;
    if (actsDone % 5000 === 0 || actsDone === totalActs) {
      const elapsed = (Date.now() - start) / 1000;
      const rate = actsDone / elapsed;
      const remaining = totalActs - actsDone;
      const eta = rate > 0 ? formatEta(Math.round(remaining / rate)) : '?';
      const pct = ((actsDone / totalActs) * 100).toFixed(1);
      const bar = '█'.repeat(Math.round(actsDone / totalActs * 20)).padEnd(20, '░');
      process.stdout.write(
        `\r[resolver] FASE 6 [${bar}] ${pct}% (${actsDone.toLocaleString()}/${totalActs.toLocaleString()}) ` +
        `— ${relCount.toLocaleString()} rel — trascorso: ${formatEta(Math.round(elapsed))} — ETA: ${eta}`
      );
    }
  }
  process.stdout.write('\n');
  console.log(`[resolver] ${relCount.toLocaleString()} relazioni create`);
}

async function upsertRelation(client, personA, personB, type, confidence, evidence) {
  await client.query(`
    INSERT INTO gold.gold_relation
      (person_a_id, person_b_id, relation_type, confidence, evidence, resolver_version)
    VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT DO NOTHING
  `, [personA, personB, type, confidence, evidence, RESOLVER_VERSION]);
}

run().catch(err => {
  console.error('[resolver] ERRORE FATALE:', err);
  process.exit(1);
});
