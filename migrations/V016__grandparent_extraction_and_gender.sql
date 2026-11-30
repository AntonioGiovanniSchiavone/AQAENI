-- =============================================================
-- V016__grandparent_extraction_and_gender.sql
--
-- Aggiunge supporto per:
-- (1) D164 — formule genealogiche estese trinomie ("X fu Y e Z W")
--     che il parser attuale fraintendeva come marker singolo di "defunto",
--     corrompendo l'estrazione del cognome del padre.
--     Con questa migration, il cleaner v5 popola tre nuove colonne con
--     i nomi dei nonni dichiarati nel pattern. Il resolver v2g le usa
--     come segnale di scoring aggiuntivo (peso ±0.12).
--
-- (2) D165 — gender inferito a livello di gold_person, per validare
--     i ruoli nelle family_unit e correggere il bug ricorrente dei
--     genitori con gender invertito (es. "Lucrezia Cotroneo" classificata
--     come PADRE nel gold standard manuale di validazione).
--     Il resolver v2g popola gold_person.gender via majority vote sui
--     ruoli e sui nomi delle mention. build-family-units v2 valida la
--     coppia di gender e salta le coppie chiaramente invertite.
--
-- Decisioni: D164 (grandparent extraction), D165 (gender inference)
-- Prerequisiti: V008, V012, V015
--
-- Sequenza di esecuzione consigliata:
--   1. Applica V016 (questa migration) — istantaneo
--   2. Re-run cleaner v5 — popola grandparent_first/last + extended_formula
--   3. Re-run resolver v2g (iter1) — popola gender, usa nuovo segnale
--   4. Re-run build-family-units v2 — popola gender_consistent
--   5. Re-run resolver v2g (iter2) — sfrutta family_unit corrette
--   6. Re-annotazione gold standard sulle stesse 28 famiglie per A/B test
-- =============================================================

-- ── 1. Nuove colonne grandparent in clean_person_mention ──────────────────
ALTER TABLE clean.clean_person_mention
  ADD COLUMN IF NOT EXISTS grandfather_first      TEXT,
  ADD COLUMN IF NOT EXISTS grandmother_first      TEXT,
  ADD COLUMN IF NOT EXISTS grandmother_last       TEXT,
  ADD COLUMN IF NOT EXISTS extended_formula       BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN clean.clean_person_mention.grandfather_first IS
  'Nome del nonno (paterno se la mention è padre, materno se è madre) '
  'estratto dalla formula trinomia "X fu Y e Z W". Es: per "Domenico fu '
  'Stefano e Maria Puliti" il nonno è "Stefano". NULL se la formula non è '
  'trinomia. Popolato dal cleaner v5 in poi (D164).';

COMMENT ON COLUMN clean.clean_person_mention.grandmother_first IS
  'Nome della nonna estratto dalla formula trinomia. Es: "Maria" in '
  '"Domenico fu Stefano e Maria Puliti". Popolato dal cleaner v5 (D164).';

COMMENT ON COLUMN clean.clean_person_mention.grandmother_last IS
  'Cognome della nonna estratto dalla formula trinomia, quando presente. '
  'Es: "Puliti" in "Domenico fu Stefano e Maria Puliti". Spesso assente '
  'nei registri più antichi e nelle formule più brevi (D164).';

COMMENT ON COLUMN clean.clean_person_mention.extended_formula IS
  'TRUE se la formula trinomia "X fu Y e Z" è stata riconosciuta. '
  'Distinto dal flag is_deceased: extended_formula=TRUE significa che "fu" '
  'introduceva i nonni, non che la persona è defunta. Default FALSE per '
  'compatibilità con i dati pre-V016. Coverage stimata sul corpus calabrese: '
  '30-40% delle mention di padre/madre (D164).';

-- Indici per scoring efficiente nel resolver
CREATE INDEX IF NOT EXISTS idx_pm_grandfather_first
  ON clean.clean_person_mention(grandfather_first)
  WHERE grandfather_first IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pm_grandmother_first
  ON clean.clean_person_mention(grandmother_first)
  WHERE grandmother_first IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pm_extended_formula
  ON clean.clean_person_mention(extended_formula)
  WHERE extended_formula = TRUE;

-- ── 2. Colonna gender su gold_person ──────────────────────────────────────
ALTER TABLE gold.gold_person
  ADD COLUMN IF NOT EXISTS gender TEXT
    CHECK (gender IN ('male', 'female', 'unknown'));

COMMENT ON COLUMN gold.gold_person.gender IS
  'Genere inferito dal resolver v2g via majority vote sui ruoli delle '
  'mention nel cluster e sulla morfologia dei nomi (regola standard italiana '
  'con eccezioni per nomi maschili in -a tipo Andrea/Luca/Nicola). '
  'Valori: male, female, unknown. unknown se ratio < 0.85 (cluster misto, '
  'segnale diagnostico di over-merging). Usato da build-family-units v2 '
  'per validare i ruoli e segnalare cluster con gender invertito (D165).';

CREATE INDEX IF NOT EXISTS idx_gold_person_gender
  ON gold.gold_person(gender)
  WHERE gender IS NOT NULL;

-- ── 3. Colonna gender_consistent su family_unit ───────────────────────────
ALTER TABLE gold.family_unit
  ADD COLUMN IF NOT EXISTS gender_consistent BOOLEAN;

COMMENT ON COLUMN gold.family_unit.gender_consistent IS
  'TRUE se father_person_id ha gender=male AND mother_person_id ha gender=female. '
  'FALSE se la coppia è gender-invertita (caso scartato da build-family-units v2 '
  'prima della creazione, quindi raro nei nuovi run). NULL se almeno uno dei due '
  'gold_person ha gender unknown — caso comune sui cluster ambigui. '
  'Famiglie con gender_consistent=FALSE o NULL andrebbero escluse dalle '
  'metriche di validazione formali (D165).';

CREATE INDEX IF NOT EXISTS idx_family_unit_gender_consistent
  ON gold.family_unit(gender_consistent);

-- ── 4. Verifica ───────────────────────────────────────────────────────────
DO $$
BEGIN
  RAISE NOTICE 'V016: colonne grandparent + gender aggiunte.';
  RAISE NOTICE 'V016: prossimo step → re-run cleaner v5 per popolare grandparent_*,';
  RAISE NOTICE 'V016:                  poi resolver v2g per popolare gender,';
  RAISE NOTICE 'V016:                  poi build-family-units v2 per popolare gender_consistent.';
END $$;
