-- =============================================================
-- V003__create_gold_layer.sql
-- Gold Layer — entity resolution e knowledge graph genealogico
--
-- Ogni entità in questo layer è il risultato di un'inferenza
-- su più menzioni del Clean layer. Ogni merge deve essere
-- giustificabile e reversibile (Decisione D5).
-- Nessuna FK da Raw o Clean verso Gold (D3).
-- =============================================================

CREATE SCHEMA IF NOT EXISTS gold;

-- ──────────────────────────────────────────────────────────────
-- gold_person — persona unica risolta
--
-- Corrisponde a un individuo reale, identificato attraverso
-- una o più menzioni nel Clean layer.
-- ──────────────────────────────────────────────────────────────
CREATE TABLE gold.gold_person (
  id              BIGSERIAL   PRIMARY KEY,

  -- Identità canonica (migliore stima)
  name_last       TEXT,
  name_first      TEXT,
  name_full       TEXT GENERATED ALWAYS AS (
                    COALESCE(name_last || ', ' || name_first,
                             name_last,
                             name_first)
                  ) STORED,

  -- Range vitale stimato
  birth_year_min  SMALLINT,
  birth_year_max  SMALLINT,
  death_year_min  SMALLINT,
  death_year_max  SMALLINT,

  -- Luogo di riferimento
  locality_canonical TEXT,

  -- Flag biografici
  is_foundling    BOOLEAN     NOT NULL DEFAULT FALSE,
  is_illegitimate BOOLEAN     NOT NULL DEFAULT FALSE,
  gender_inferred TEXT,                                -- 'M' | 'F' | NULL (non sempre deducibile)

  -- Qualità del record
  confidence      NUMERIC(4,3) NOT NULL DEFAULT 0.0   -- 0.0–1.0: confidenza dell'identità risolta
                  CHECK (confidence BETWEEN 0.0 AND 1.0),
  mention_count   INTEGER     NOT NULL DEFAULT 1,      -- numero di menzioni che hanno contribuito
  is_reviewed     BOOLEAN     NOT NULL DEFAULT FALSE,  -- revisione manuale effettuata

  -- Tracciabilità (D5: ogni merge deve essere giustificabile)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE gold.gold_person IS
  'Persona unica dopo entity resolution. Una gold_person aggrega una o più clean_person_mention che si riferiscono allo stesso individuo reale.
   Contratto Fase 4: gold_relation ha sempre confidence e evidence (D5).';
COMMENT ON COLUMN gold.gold_person.confidence IS
  '0.0 = identità incerta (un solo documento, nome comune), 1.0 = certezza assoluta (documento con dati univoci).';

-- ──────────────────────────────────────────────────────────────
-- gold_person_cluster — raggruppa menzioni → persona
--
-- Tabella pivot: lega ogni clean_person_mention alla
-- gold_person corrispondente, con traccia dell'evidenza.
-- ──────────────────────────────────────────────────────────────
CREATE TYPE gold.merge_method_enum AS ENUM (
  'exact_name',          -- match esatto cognome + nome
  'phonetic',            -- Soundex/Metaphone match (D14)
  'trigram',             -- similarità trigrammi (pg_trgm, D14)
  'family_context',      -- stesso atto, stessa famiglia
  'cross_reference',     -- riferimento esplicito da altro atto (D13)
  'manual'               -- revisione manuale dell'utente
);

CREATE TABLE gold.gold_person_cluster (
  id              BIGSERIAL   PRIMARY KEY,
  person_id       BIGINT      NOT NULL REFERENCES gold.gold_person(id),
  mention_id      BIGINT      NOT NULL REFERENCES clean.clean_person_mention(id),

  -- Evidenza del merge (D5: reversibile e giustificabile)
  merge_method    gold.merge_method_enum NOT NULL,
  confidence      NUMERIC(4,3) NOT NULL
                  CHECK (confidence BETWEEN 0.0 AND 1.0),
  evidence        JSONB       NOT NULL,                -- oggetto strutturato con i dettagli del match
                                                       -- es: {"matched_fields": ["name_last","name_first"],
                                                       --       "soundex_score": 0.85,
                                                       --       "context": "same_act_id: 1234"}
  merged_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  merged_by       TEXT        NOT NULL DEFAULT 'auto', -- 'auto' | 'manual:<user>'

  CONSTRAINT uq_cluster_mention UNIQUE (mention_id)   -- una menzione → una sola persona
);

COMMENT ON TABLE gold.gold_person_cluster IS
  'Tabella pivot tra clean_person_mention e gold_person. Ogni riga documenta PERCHÉ una menzione è stata assegnata a una persona (D5).';
COMMENT ON COLUMN gold.gold_person_cluster.evidence IS
  'Oggetto JSON con dettagli del match. Obbligatorio. Esempio minimo: {"matched_fields": ["name_last"]}.';

-- ──────────────────────────────────────────────────────────────
-- gold_relation — relazioni tra persone
--
-- Contratto Fase 4: ogni riga ha confidence E evidence (D5).
-- ──────────────────────────────────────────────────────────────
CREATE TYPE gold.relation_type_enum AS ENUM (
  -- Relazioni biologiche
  'parent_of',           -- A è genitore di B
  'child_of',            -- A è figlio di B (ridondante ma utile per query dirette)
  'sibling_of',          -- A e B sono fratelli (stessi genitori)

  -- Relazioni matrimoniali
  'spouse_of',           -- A e B sono/erano coniugi

  -- Relazioni sacramentali
  'godparent_of',        -- A è padrino/madrina di B
  'witness_of',          -- A è testimone del matrimonio di B

  -- Relazioni patrimoniali (registro fondiario)
  'tenant_of',           -- A affitta da B (o dalla chiesa/stato)
  'transferred_to',      -- proprietà/affitto trasferito da A a B (§2.11)

  -- Relazioni familiari estese (catasto, processetti)
  'relative_of',         -- relazione generica con role_detail per il grado

  -- Ecclesiastiche
  'cleric_at'            -- A è chierico presso B (lista sinodo)
);

CREATE TABLE gold.gold_relation (
  id              BIGSERIAL   PRIMARY KEY,
  person_a_id     BIGINT      NOT NULL REFERENCES gold.gold_person(id),
  person_b_id     BIGINT      NOT NULL REFERENCES gold.gold_person(id),
  relation_type   gold.relation_type_enum NOT NULL,
  role_detail     TEXT,                                -- es. "avo", "cognato", "padrino di cresima"

  -- Atto sorgente
  act_id          BIGINT      REFERENCES clean.clean_act(id),

  -- Data stimata della relazione
  relation_year   SMALLINT,                            -- anno dell'atto che documenta la relazione
  relation_year_min SMALLINT,
  relation_year_max SMALLINT,

  -- Qualità (Contratto D5: obbligatori)
  confidence      NUMERIC(4,3) NOT NULL
                  CHECK (confidence BETWEEN 0.0 AND 1.0),
  evidence        JSONB       NOT NULL,                -- mai NULL — D5 richiede tracciabilità completa
                                                       -- es: {"source_act_id": 42,
                                                       --       "act_type": "marriage",
                                                       --       "raw_row_id": 1001,
                                                       --       "derived_from": "father column"}

  -- Revisione
  is_reviewed     BOOLEAN     NOT NULL DEFAULT FALSE,
  is_disputed     BOOLEAN     NOT NULL DEFAULT FALSE,  -- relazione contestata (varianti conflittuali)

  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT chk_no_self_relation CHECK (person_a_id <> person_b_id),
  CONSTRAINT chk_evidence_not_empty CHECK (evidence <> '{}'::JSONB)
);

COMMENT ON TABLE gold.gold_relation IS
  'Relazioni tra persone risolte. OGNI riga deve avere confidence e evidence non vuota (D5, contratto Fase 4).
   La relazione è reversibile: eliminare una riga non modifica raw o clean.';
COMMENT ON COLUMN gold.gold_relation.evidence IS
  'Obbligatorio e non vuoto. Deve contenere almeno source_act_id o raw_row_id per tracciabilità (D5).';

-- ──────────────────────────────────────────────────────────────
-- Trigger: aggiorna updated_at automaticamente
-- ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gold.set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_gold_person_updated_at
  BEFORE UPDATE ON gold.gold_person
  FOR EACH ROW EXECUTE FUNCTION gold.set_updated_at();

CREATE TRIGGER trg_gold_relation_updated_at
  BEFORE UPDATE ON gold.gold_relation
  FOR EACH ROW EXECUTE FUNCTION gold.set_updated_at();

-- ──────────────────────────────────────────────────────────────
-- Indici Gold layer
-- ──────────────────────────────────────────────────────────────

-- Ricerca persona per nome
CREATE INDEX idx_gold_person_name_last  ON gold.gold_person(name_last);
CREATE INDEX idx_gold_person_name_first ON gold.gold_person(name_first);
CREATE INDEX idx_gold_person_name_full  ON gold.gold_person(name_full);

-- Trigram per fuzzy search su nome canonico
CREATE INDEX idx_gold_person_name_full_trgm ON gold.gold_person
  USING GIN (name_full gin_trgm_ops);

-- Cluster: trovare tutte le menzioni di una persona
CREATE INDEX idx_cluster_person_id  ON gold.gold_person_cluster(person_id);
CREATE INDEX idx_cluster_mention_id ON gold.gold_person_cluster(mention_id);

-- Relazioni: navigazione grafo
CREATE INDEX idx_gold_rel_a        ON gold.gold_relation(person_a_id);
CREATE INDEX idx_gold_rel_b        ON gold.gold_relation(person_b_id);
CREATE INDEX idx_gold_rel_type     ON gold.gold_relation(relation_type);
CREATE INDEX idx_gold_rel_act_id   ON gold.gold_relation(act_id);

-- Relazioni da revisionare / disputate
CREATE INDEX idx_gold_rel_disputed ON gold.gold_relation(is_disputed) WHERE is_disputed = TRUE;
CREATE INDEX idx_gold_rel_unreviewed ON gold.gold_relation(is_reviewed) WHERE is_reviewed = FALSE;

-- Evidenza (ricerca JSONB per source_act_id, per audit trail)
CREATE INDEX idx_gold_rel_evidence ON gold.gold_relation USING GIN (evidence);
