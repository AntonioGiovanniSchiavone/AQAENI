-- =============================================================
-- V009__create_rs_schema.sql
-- Crea lo schema `rs` per il modulo Recommender System (Fase 4).
--
-- Lo schema rs è READ-ONLY rispetto a raw/clean/gold:
-- nessuna FK verso le tabelle esistenti — le relazioni sono
-- gestite via person_id copiato da gold.gold_person.id
--
-- Decisioni: D86 (schema separato), D87 (Louvain), D88 (metriche),
--            D108 (infrastruttura Docker Python RS)
-- =============================================================

CREATE SCHEMA IF NOT EXISTS rs;

-- ── 1. person_community — assegnazione community per ogni gold_person ────────
-- Popolata da louvain.py. Una riga per ogni gold_person con community_id.

CREATE TABLE IF NOT EXISTS rs.person_community (
  id              BIGSERIAL    PRIMARY KEY,
  person_id       BIGINT       NOT NULL,   -- gold.gold_person.id (no FK — read-only)
  community_id    INTEGER      NOT NULL,
  run_id          INTEGER      NOT NULL,   -- FK verso rs.run_log
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT uq_person_run UNIQUE (person_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_pc_person_id
  ON rs.person_community(person_id);

CREATE INDEX IF NOT EXISTS idx_pc_community_id
  ON rs.person_community(community_id);

CREATE INDEX IF NOT EXISTS idx_pc_run_id
  ON rs.person_community(run_id);

COMMENT ON TABLE rs.person_community IS
  'Assegnazione community Louvain per ogni gold_person. '
  'Una riga per persona per run. Popolata da src/rs/louvain.py (D87, D108).';

COMMENT ON COLUMN rs.person_community.person_id IS
  'Riferimento a gold.gold_person.id — non FK per mantenere rs read-only su gold.';

COMMENT ON COLUMN rs.person_community.community_id IS
  'ID community assegnato da Louvain. Locale al run — non confrontabile tra run diversi.';

-- ── 2. community_stats — statistiche aggregate per community ─────────────────
-- Una riga per community per run. Prodotta da louvain.py dopo il run.

CREATE TABLE IF NOT EXISTS rs.community_stats (
  id              BIGSERIAL    PRIMARY KEY,
  run_id          INTEGER      NOT NULL,
  community_id    INTEGER      NOT NULL,
  size            INTEGER      NOT NULL,   -- numero di gold_person nella community
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT uq_community_run UNIQUE (community_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_cs_run_id
  ON rs.community_stats(run_id);

COMMENT ON TABLE rs.community_stats IS
  'Statistiche aggregate per community Louvain: dimensione per run. '
  'Usata per produrre la distribuzione community nel report (D97).';

-- ── 3. run_log — traccia ogni esecuzione di louvain.py ──────────────────────
-- Permette di confrontare run con parametri diversi (resolution, archi inclusi).

CREATE TABLE IF NOT EXISTS rs.run_log (
  id                SERIAL       PRIMARY KEY,
  run_date          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  script_version    TEXT         NOT NULL DEFAULT 'v1',
  resolution        NUMERIC(4,2) NOT NULL DEFAULT 1.0,
  include_godparent BOOLEAN      NOT NULL DEFAULT FALSE,
  min_confidence    NUMERIC(4,3) NOT NULL DEFAULT 0.70,
  n_nodes           INTEGER,     -- gold_person caricati nel grafo
  n_edges           INTEGER,     -- gold_relation caricati nel grafo
  n_communities     INTEGER,     -- community rilevate da Louvain
  modularity        NUMERIC(6,4),-- modularity score del partizionamento
  singleton_count   INTEGER,     -- community di dimensione 1
  notes             TEXT,        -- note libere (es. "run base", "con godparent")
  CONSTRAINT uq_run_date UNIQUE (run_date)
);

COMMENT ON TABLE rs.run_log IS
  'Log di ogni esecuzione di louvain.py con parametri e risultati aggregati. '
  'Permette confronto tra run con resolution o archi diversi (D87).';

COMMENT ON COLUMN rs.run_log.resolution IS
  'Parametro resolution di Louvain: valori > 1.0 producono community più piccole, '
  '< 1.0 community più grandi. Default 1.0.';

COMMENT ON COLUMN rs.run_log.include_godparent IS
  'TRUE se gli archi godparent_of e witness_of sono inclusi nel grafo RS.';

COMMENT ON COLUMN rs.run_log.min_confidence IS
  'Soglia minima di confidence per includere un arco gold_relation nel grafo (D92).';

COMMENT ON COLUMN rs.run_log.modularity IS
  'Modularity Q del partizionamento Louvain. Range teorico [-0.5, 1.0]. '
  'Valori > 0.3 indicano struttura community significativa.';

-- ── 4. FK run_log → person_community e community_stats ──────────────────────
-- Aggiunte dopo la creazione delle tabelle per chiarezza.

ALTER TABLE rs.person_community
  ADD CONSTRAINT fk_pc_run_id
  FOREIGN KEY (run_id) REFERENCES rs.run_log(id)
  ON DELETE CASCADE;

ALTER TABLE rs.community_stats
  ADD CONSTRAINT fk_cs_run_id
  FOREIGN KEY (run_id) REFERENCES rs.run_log(id)
  ON DELETE CASCADE;
