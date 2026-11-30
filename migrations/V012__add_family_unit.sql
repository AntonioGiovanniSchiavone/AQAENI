-- =============================================================
-- V012__add_family_unit.sql
-- Introduce le unità familiari nel Gold layer (D123).
--
-- Motivazione:
--   Il resolver v2b usa padre e madre come segnali fonetici separati
--   (+0.12 padre, +0.08 madre). Non modella però la coppia come entità
--   unitaria. Dopo il run v2b i gold_person_id di padre e madre sono
--   disponibili in clean_person_mention.gold_person_id — possiamo
--   usarli direttamente nel resolver v2c come segnale di identità certa
--   (stesso ID = stessa persona risolta) invece di somiglianza fonetica.
--
--   In parallelo, la tabella family_unit materializza le famiglie
--   ricostruite per analisi post-ER: mobilità familiare, reti di
--   parentela, comunità genealogiche.
--
-- Componenti:
--   1. gold.family_unit — unità familiare (coppia genitori + periodo)
--   2. gold.person_family_link — collegamento persona → famiglia + ruolo
--   3. Indici per le query del resolver e di analisi
--
-- Decisione: D123
-- Prerequisito: V008 (gold_person), run v2b completato
-- =============================================================

-- ── 1. Tabella family_unit ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS gold.family_unit (
  id                BIGSERIAL   PRIMARY KEY,

  -- Genitori risolti (FK a gold_person)
  -- NULL se uno dei due non è stato risolto con certezza
  father_person_id  BIGINT      REFERENCES gold.gold_person(id) ON DELETE SET NULL,
  mother_person_id  BIGINT      REFERENCES gold.gold_person(id) ON DELETE SET NULL,

  -- Locality prevalente della famiglia — FK a geo_place (D120)
  -- Rappresenta la residenza familiare stabile, distinta dalla locality dell'atto
  locality_id       INTEGER     REFERENCES clean.geo_place(id) ON DELETE SET NULL,

  -- Periodo di attività della famiglia (da date_year degli atti)
  start_year        SMALLINT,
  end_year          SMALLINT,

  -- Numero di figli attestati nel corpus
  children_count    INTEGER     NOT NULL DEFAULT 0,

  -- Tracciabilità
  resolver_version  TEXT        NOT NULL DEFAULT 'v2c',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Unicità: stessa coppia di genitori = stessa famiglia
  -- NULL è ammesso (un genitore ignoto), ma non due NULL sulla stessa coppia
  CONSTRAINT uq_family_parents UNIQUE NULLS NOT DISTINCT (father_person_id, mother_person_id)
);

COMMENT ON TABLE gold.family_unit IS
  'Unità familiare ricostruita da entity resolution. '
  'Una riga per coppia di genitori attestata nel corpus. '
  'Popolata da build-family-units.js dopo il run del resolver. '
  'Usata per analisi di mobilità familiare e reti di parentela (D123).';

COMMENT ON COLUMN gold.family_unit.father_person_id IS
  'gold_person risolto come padre. NULL se non identificato con certezza.';
COMMENT ON COLUMN gold.family_unit.mother_person_id IS
  'gold_person risolto come madre. NULL se non identificata con certezza.';
COMMENT ON COLUMN gold.family_unit.locality_id IS
  'Residenza familiare stabile — FK a clean.geo_place. '
  'Distinta dalla locality del singolo atto: modella dove la famiglia viveva, '
  'non solo dove fu registrato un atto specifico. Popolata da build-family-units.js.';

CREATE INDEX IF NOT EXISTS idx_family_unit_father
  ON gold.family_unit(father_person_id)
  WHERE father_person_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_family_unit_mother
  ON gold.family_unit(mother_person_id)
  WHERE mother_person_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_family_unit_locality
  ON gold.family_unit(locality_id)
  WHERE locality_id IS NOT NULL;

-- ── 2. Tabella person_family_link ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS gold.person_family_link (
  id          BIGSERIAL   PRIMARY KEY,
  person_id   BIGINT      NOT NULL REFERENCES gold.gold_person(id) ON DELETE CASCADE,
  family_id   BIGINT      NOT NULL REFERENCES gold.family_unit(id) ON DELETE CASCADE,
  role        TEXT        NOT NULL CHECK (role IN ('father', 'mother', 'child')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT uq_person_family_role UNIQUE (person_id, family_id, role)
);

COMMENT ON TABLE gold.person_family_link IS
  'Collegamento tra gold_person e family_unit con ruolo. '
  'Una persona può essere child in una famiglia e father/mother in un''altra. '
  'Popolata da build-family-units.js (D123).';

CREATE INDEX IF NOT EXISTS idx_pfl_person_id
  ON gold.person_family_link(person_id);
CREATE INDEX IF NOT EXISTS idx_pfl_family_id
  ON gold.person_family_link(family_id);
CREATE INDEX IF NOT EXISTS idx_pfl_role
  ON gold.person_family_link(role);

-- ── 3. Verifica ──────────────────────────────────────────────────────────
DO $$
BEGIN
  RAISE NOTICE 'V012: gold.family_unit e gold.person_family_link create.';
  RAISE NOTICE 'V012: Popolare con build-family-units.js dopo il run del resolver v2c.';
END $$;
