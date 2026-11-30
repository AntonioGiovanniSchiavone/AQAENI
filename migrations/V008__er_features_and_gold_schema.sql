-- =============================================================
-- V008__er_features_and_gold_schema.sql
-- Ricostruisce il Gold layer da zero (incompatibile con V003)
-- e aggiunge feature ER al Clean layer.
--
-- V003 aveva uno schema Gold diverso da quello richiesto dal
-- resolver: gold_person_cluster con person_id/mention_id invece
-- di person_a_id/person_b_id, gold_person senza birth_year,
-- gold_relation con ENUM invece di TEXT, colonna GENERATED AS.
-- Soluzione: DROP e ricrea l'intero schema Gold.
-- Le tabelle Gold sono vuote — nessun dato da preservare.
--
-- Decisioni: D74 (blocking fonetico), D75 (birth_year_estimated),
--            D76-D79 (resolver + rollback), D80 (locality)
-- =============================================================

-- ── 1. Feature ER in clean_person_mention ──────────────────────────────────

ALTER TABLE clean.clean_person_mention
  ADD COLUMN IF NOT EXISTS name_last_soundex    TEXT,
  ADD COLUMN IF NOT EXISTS name_last_metaphone  TEXT,
  ADD COLUMN IF NOT EXISTS birth_year_estimated SMALLINT,
  ADD COLUMN IF NOT EXISTS birth_year_min       SMALLINT,
  ADD COLUMN IF NOT EXISTS birth_year_max       SMALLINT,
  ADD COLUMN IF NOT EXISTS gold_person_id       BIGINT;
  -- NOTA: gold_person_id non ha FK qui — viene aggiunta dopo la ricreazione
  -- della tabella gold_person (ordine DROP richiede assenza di FK attive)

COMMENT ON COLUMN clean.clean_person_mention.name_last_soundex IS
  'Chiave Soundex del cognome — blocking entity resolution (D74).';
COMMENT ON COLUMN clean.clean_person_mention.name_last_metaphone IS
  'Chiave Metaphone del cognome — secondo livello fonetico (D74).';
COMMENT ON COLUMN clean.clean_person_mention.birth_year_estimated IS
  'Anno nascita stimato dal ruolo e da date_year (D75).';
COMMENT ON COLUMN clean.clean_person_mention.gold_person_id IS
  'FK verso gold.gold_person — popolata dal resolver (D75).';

CREATE INDEX IF NOT EXISTS idx_pm_soundex
  ON clean.clean_person_mention(name_last_soundex)
  WHERE name_last_soundex IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pm_birth_year_est
  ON clean.clean_person_mention(birth_year_estimated)
  WHERE birth_year_estimated IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pm_gold_person_id
  ON clean.clean_person_mention(gold_person_id)
  WHERE gold_person_id IS NOT NULL;

-- ── 2. Drop schema Gold (incompatibile con V003) ───────────────────────────
-- Le tabelle Gold sono vuote — nessun dato genealogico da preservare.
-- clean_person_mention.gold_person_id è ancora NULL — nessuna FK attiva.

-- Rimuovi trigger V003
DROP TRIGGER IF EXISTS trg_gold_person_updated_at  ON gold.gold_person;
DROP TRIGGER IF EXISTS trg_gold_relation_updated_at ON gold.gold_relation;
DROP FUNCTION IF EXISTS gold.set_updated_at();

-- Rimuovi ENUM V003
DROP TYPE IF EXISTS gold.merge_method_enum  CASCADE;
DROP TYPE IF EXISTS gold.relation_type_enum CASCADE;

-- Rimuovi tabelle V003 in ordine (dipendenze prima)
DROP TABLE IF EXISTS gold.gold_person_cluster CASCADE;
DROP TABLE IF EXISTS gold.gold_relation        CASCADE;
DROP TABLE IF EXISTS gold.gold_person          CASCADE;

-- ── 3. Ricrea schema Gold con struttura resolver-compatible ────────────────

-- gold_person — entità persona risultante dall'entity resolution
CREATE TABLE gold.gold_person (
  id                  BIGSERIAL   PRIMARY KEY,

  -- Nome canonico (majority vote sulle varianti del cluster)
  name_last           TEXT,
  name_first          TEXT,
  name_variants       JSONB,        -- array di tutte le varianti distinte

  -- Date stimate
  birth_year          SMALLINT,
  birth_year_min      SMALLINT,
  birth_year_max      SMALLINT,
  death_year          SMALLINT,

  -- Genitori canonici (majority vote fonetico)
  father_name_last    TEXT,
  father_name_first   TEXT,
  father_variants     JSONB,
  mother_name_last    TEXT,
  mother_name_first   TEXT,
  mother_variants     JSONB,

  -- Localizzazione prevalente (NON parrocchia — mobilità inter-comunale, D80)
  locality_primary    TEXT,

  -- Metadati cluster
  cluster_size        INTEGER NOT NULL DEFAULT 1,
  confidence_score    NUMERIC(4,3),
  needs_review        BOOLEAN NOT NULL DEFAULT FALSE,
  cluster_invalid     BOOLEAN NOT NULL DEFAULT FALSE,
  review_reasons      JSONB,

  -- Lifecycle (eventi ordinati cronologicamente)
  lifecycle           JSONB,

  -- Tracciabilità resolver
  resolver_version    TEXT NOT NULL DEFAULT 'v1',
  resolver_config     JSONB,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_gold_person_name_last    ON gold.gold_person(name_last);
CREATE INDEX idx_gold_person_birth_year   ON gold.gold_person(birth_year);
CREATE INDEX idx_gold_person_needs_review ON gold.gold_person(needs_review)
  WHERE needs_review = TRUE;
CREATE INDEX idx_gold_person_name_trgm    ON gold.gold_person
  USING GIN (name_last gin_trgm_ops);

-- gold_person_cluster — link probabilistici (score 0.60–0.84)
CREATE TABLE gold.gold_person_cluster (
  id               BIGSERIAL PRIMARY KEY,
  person_a_id      BIGINT NOT NULL REFERENCES gold.gold_person(id),
  person_b_id      BIGINT NOT NULL REFERENCES gold.gold_person(id),
  cluster_type     TEXT NOT NULL DEFAULT 'probable_same',
  confidence       NUMERIC(4,3) NOT NULL,
  evidence         JSONB,
  resolver_version TEXT NOT NULL DEFAULT 'v1',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_gold_cluster UNIQUE (person_a_id, person_b_id)
);

CREATE INDEX idx_gold_cluster_a ON gold.gold_person_cluster(person_a_id);
CREATE INDEX idx_gold_cluster_b ON gold.gold_person_cluster(person_b_id);

-- gold_relation — relazioni genealogiche certe
CREATE TABLE gold.gold_relation (
  id               BIGSERIAL PRIMARY KEY,
  person_a_id      BIGINT NOT NULL REFERENCES gold.gold_person(id),
  person_b_id      BIGINT NOT NULL REFERENCES gold.gold_person(id),
  relation_type    TEXT NOT NULL,
  confidence       NUMERIC(4,3) NOT NULL,
  evidence         JSONB,
  resolver_version TEXT NOT NULL DEFAULT 'v1',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_gold_rel_a    ON gold.gold_relation(person_a_id);
CREATE INDEX idx_gold_rel_b    ON gold.gold_relation(person_b_id);
CREATE INDEX idx_gold_rel_type ON gold.gold_relation(relation_type);

-- gold_match_evidence — tracciabilità completa ogni decisione di matching
CREATE TABLE gold.gold_match_evidence (
  id                BIGSERIAL PRIMARY KEY,
  mention_id_a      BIGINT NOT NULL,
  mention_id_b      BIGINT NOT NULL,
  score             NUMERIC(4,3) NOT NULL,
  match_type        TEXT NOT NULL,
  hard_rejects      JSONB,
  score_breakdown   JSONB,
  post_merge_checks JSONB,
  resolver_version  TEXT NOT NULL DEFAULT 'v1',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_evidence_a ON gold.gold_match_evidence(mention_id_a);
CREATE INDEX idx_evidence_b ON gold.gold_match_evidence(mention_id_b);

-- ── 4. FK gold_person_id ora che gold_person esiste ───────────────────────
-- clean_person_mention.gold_person_id punta a gold.gold_person
-- La colonna esiste già (aggiunta al punto 1), qui aggiungiamo solo il vincolo
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_pm_gold_person_id'
  ) THEN
    ALTER TABLE clean.clean_person_mention
      ADD CONSTRAINT fk_pm_gold_person_id
      FOREIGN KEY (gold_person_id)
      REFERENCES gold.gold_person(id)
      ON DELETE SET NULL;
  END IF;
END $$;

COMMENT ON TABLE gold.gold_person IS
  'Persona unica dopo entity resolution (resolver v1). '
  'Sostituisce la struttura V003: schema incompatibile — V003 aveva GENERATED AS, '
  'ENUM su cluster/relation, gold_person_cluster pivot mention-based invece di person-based.';
