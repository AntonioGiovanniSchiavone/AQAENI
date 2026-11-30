-- =============================================================
-- V020__ablation_results.sql
-- Tabella per i risultati dell'ablation study (D182, Fase 6).
--
-- Una riga per ogni configurazione del resolver testata, con:
-- - parametri di configurazione (features_enabled)
-- - metriche del Gold layer prodotto (n_persons, n_relations, modularity, ...)
-- - metriche RS (S@5, S@10, nDCG@10) con CI95% bootstrap (D183 / B3)
--
-- Decisioni: D86, D182 (ablation), D183 (bootstrap CI), D184 (5 segnali)
-- =============================================================

CREATE TABLE IF NOT EXISTS rs.ablation_results (
  id                     SERIAL       PRIMARY KEY,
  run_id_resolver        INTEGER,                      -- run del resolver (per traceability)
  run_id_louvain         INTEGER,                      -- FK verso rs.run_log
  config_name            TEXT         NOT NULL,        -- 'baseline', '+geo', '+family', '+sibling', '+godparent', '+grandparent'
  config_order           SMALLINT     NOT NULL,        -- 1..6 per ordinamento
  features_enabled       TEXT[]       NOT NULL,        -- ARRAY['geo', 'family', ...] — segnali abilitati

  -- Output Gold layer
  n_persons              INTEGER,
  n_relations            INTEGER,
  n_family_units         INTEGER,
  rollback_pct           NUMERIC(5,2),
  cluster_size_max       INTEGER,
  anomaly_pct            NUMERIC(5,2),

  -- Output Louvain
  louvain_n_communities  INTEGER,
  louvain_modularity     NUMERIC(6,4),

  -- Output RS (eval-sample 2000)
  s_at_5                 NUMERIC(6,4),
  s_at_10                NUMERIC(6,4),
  ndcg_at_10             NUMERIC(6,4),
  s_at_5_ci_lo           NUMERIC(6,4),
  s_at_5_ci_hi           NUMERIC(6,4),
  s_at_10_ci_lo          NUMERIC(6,4),
  s_at_10_ci_hi          NUMERIC(6,4),
  ndcg_at_10_ci_lo       NUMERIC(6,4),
  ndcg_at_10_ci_hi       NUMERIC(6,4),

  -- Metadata
  notes                  JSONB,                        -- pip freeze, git commit, hostname, seed, ...
  duration_seconds       INTEGER,
  created_at             TIMESTAMPTZ  NOT NULL DEFAULT now(),

  CONSTRAINT uq_config_name UNIQUE (config_name),
  CONSTRAINT fk_ar_louvain FOREIGN KEY (run_id_louvain) REFERENCES rs.run_log(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_ar_config_order
  ON rs.ablation_results(config_order);

COMMENT ON TABLE rs.ablation_results IS
  'Risultati dell''ablation study sui segnali del resolver (D182). '
  'Una riga per configurazione cumulativa. config_order=1 è baseline, '
  'config_order=6 è full v2g. D184 fissa 5 segnali ablation: '
  'geo, family, sibling, godparent, grandparent (NON gender).';

COMMENT ON COLUMN rs.ablation_results.features_enabled IS
  'Lista dei segnali abilitati nel resolver per questo run. '
  'baseline = ARRAY[]::TEXT[], full v2g = ARRAY[''geo'',''family'',''sibling'',''godparent'',''grandparent''].';

COMMENT ON COLUMN rs.ablation_results.notes IS
  'Reproducibility metadata: numpy_seed, python_random_seed, gensim_seed, '
  'pip_freeze, git_commit, hostname, cpu_info, RESOLVER_FEATURE_FLAGS env var.';
