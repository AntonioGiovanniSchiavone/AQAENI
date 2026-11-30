-- =============================================================
-- V019__person_embedding.sql
-- Tabella per storage degli embedding Node2Vec (D180, Fase 6).
--
-- Decisioni: D86 (rs read-only su gold), D108 (infra Python), D180 (Node2Vec)
--
-- Note architetturali (D184 scoperta 1, scoperta 6):
-- - run_id si riferisce al run Louvain di base (rs.run_log) che ha generato
--   il grafo da cui sono stati estratti gli embedding. Node2Vec NON crea una
--   sua entry in rs.run_log (non è un community detector) — è un generatore
--   di feature legato a un grafo Louvain identificato da run_id.
-- - vec è un FLOAT8 ARRAY senza dimensione fissa per flessibilità
--   (oggi 128, domani forse 64 o 256). Constraint applicato lato Python.
-- =============================================================

CREATE TABLE IF NOT EXISTS rs.person_embedding (
  person_id     BIGINT       NOT NULL,        -- gold.gold_person.id (no FK — read-only)
  run_id        INTEGER      NOT NULL,        -- FK verso rs.run_log (Louvain run di riferimento)
  vec           FLOAT8[]     NOT NULL,
  embedding_dim INTEGER      NOT NULL,        -- dimensione esplicita per validazione
  algo_version  TEXT         NOT NULL DEFAULT 'node2vec-v1',
  hyperparams   JSONB,                        -- {p, q, walk_length, num_walks, window, epochs, seed}
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT pk_person_embedding PRIMARY KEY (person_id, run_id, algo_version),
  CONSTRAINT fk_pe_run FOREIGN KEY (run_id) REFERENCES rs.run_log(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pe_run_id
  ON rs.person_embedding(run_id);

CREATE INDEX IF NOT EXISTS idx_pe_algo
  ON rs.person_embedding(algo_version, run_id);

COMMENT ON TABLE rs.person_embedding IS
  'Embedding vettoriali per gold_person, generati da algoritmi di graph embedding '
  '(Node2Vec, future: DeepWalk, LINE). run_id riferisce il run Louvain di base '
  'che ha definito il grafo. D180, Fase 6.';

COMMENT ON COLUMN rs.person_embedding.run_id IS
  'FK verso rs.run_log — identifica il run Louvain (cioè il grafo) da cui '
  'l''embedding è stato estratto. NON è un run separato del Node2Vec.';

COMMENT ON COLUMN rs.person_embedding.algo_version IS
  'Identificatore dell''algoritmo + versione (es. node2vec-v1, deepwalk-v1). '
  'Permette di mantenere multipli embedding per la stessa coppia (person, run).';

COMMENT ON COLUMN rs.person_embedding.hyperparams IS
  'JSON con tutti gli iperparametri usati per riproducibilità: '
  '{p, q, walk_length, num_walks, window, epochs, negative, seed, '
  ' min_confidence, include_godparent}';
