-- =============================================================
-- V018__family_unit_consolidation.sql
-- Consolidamento post-hoc delle family_unit frammentate (D178)
--
-- PROBLEMA (evidenza D178, 2026-04-24):
--   Il resolver v2g crea 309.604 family_unit ma 259.548 coppie nominative
--   distinte di genitori: 12.29% delle coppie (31.909 casi) è frammentata
--   in 2+ family_unit per ragioni di cluster cartesiano (stesso padre
--   nominativo in 2 gold_person diversi × stessa madre nominativa in
--   2 gold_person diverse = 2-4 family_unit invece di 1).
--
-- DIAGNOSI TEMPORALE:
--   85% delle frammentazioni ha gap <= 5 anni tra family_unit successive
--   95% ha gap <= 10 anni
--   Solo 5% ha gap > 10 anni (possibili seconde unioni genuine)
--
-- SOLUZIONE:
--   Tabella aggiuntiva `family_unit_consolidated` con:
--     - stesse colonne di `family_unit` + tracciabilità
--     - popolata da funzione che raggruppa FU con stessa coppia nominativa
--       e gap <= 10 anni tra FU adiacenti
--   L'approccio è ADDITIVO: `family_unit` originale resta intatta per
--   permettere A/B test e rollback.
--
-- NON RICHIEDE: re-run resolver, modifiche a clean_person_mention,
--   modifiche al grafo gold_relation (inalterato — archi father_of e
--   mother_of restano sui gold_person_id originali).
--
-- Decisioni: D178 (analisi empirica frammentazione)
-- Prerequisito: V012 (family_unit), V015 (reset helpers)
-- =============================================================

-- ── 0. Cleanup difensivo (idempotenza in caso di rerun post-failure) ─
DROP VIEW     IF EXISTS gold.v_consolidation_stats;
DROP FUNCTION IF EXISTS gold.lookup_consolidated_family(TEXT,TEXT,TEXT,TEXT);
DROP FUNCTION IF EXISTS gold.consolidate_family_units(INTEGER);
DROP TABLE    IF EXISTS gold.family_unit_consolidated;

-- ── 1. Tabella family_unit_consolidated ─────────────────────────────
CREATE TABLE IF NOT EXISTS gold.family_unit_consolidated (
  id                    BIGSERIAL   PRIMARY KEY,

  -- Coppia nominativa canonica (non pi  FK a gold_person perch
  -- consolidated rappresenta la persona storica, non il cluster)
  father_name_first     TEXT,
  father_name_last      TEXT,
  mother_name_first     TEXT,
  mother_name_last      TEXT,

  -- Periodo di attivit  della famiglia consolidata
  start_year            SMALLINT,
  end_year              SMALLINT,

  -- Figli aggregati (somma dei children_count delle FU sorgente)
  children_count        INTEGER     NOT NULL DEFAULT 0,

  -- Tracciabilit  del consolidamento (D178)
  source_fu_ids         BIGINT[]    NOT NULL,         -- ids delle FU originali consolidate
  source_father_ids     BIGINT[]    NOT NULL,         -- ids dei gold_person padri (distinti, sorgente)
  source_mother_ids     BIGINT[]    NOT NULL,         -- ids dei gold_person madri (distinti, sorgente)
  n_source_fu           INTEGER     NOT NULL DEFAULT 1,  -- quante FU sono state unificate (1 = non consolidata)
  consolidation_method  TEXT        NOT NULL DEFAULT 'temporal_gap_10y',
  temporal_gap_max      INTEGER,                       -- max gap usato per unificare (anni)
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE gold.family_unit_consolidated IS
  'Family unit consolidate post-hoc (D178). '
  'Una riga per coppia nominativa (padre_first+last, madre_first+last) '
  'con gap temporale <= temporal_gap_max anni tra FU adiacenti. '
  'Le FU con gap maggiore restano separate (possibili seconde unioni). '
  'Non sostituisce family_unit — additiva.';

CREATE INDEX IF NOT EXISTS idx_fuc_father_name
  ON gold.family_unit_consolidated(father_name_first, father_name_last);
CREATE INDEX IF NOT EXISTS idx_fuc_mother_name
  ON gold.family_unit_consolidated(mother_name_first, mother_name_last);
CREATE INDEX IF NOT EXISTS idx_fuc_source_fu_ids
  ON gold.family_unit_consolidated USING GIN (source_fu_ids);


-- ── 2. Funzione di consolidamento ────────────────────────────────────
CREATE OR REPLACE FUNCTION gold.consolidate_family_units(
  p_temporal_gap_max INTEGER DEFAULT 10
)
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_total_before BIGINT;
  v_total_after  BIGINT;
  v_coppie       BIGINT;
  v_consolidated BIGINT;
  v_elapsed      INTERVAL;
  v_t0           TIMESTAMPTZ := clock_timestamp();
BEGIN
  -- Preconditions
  SELECT COUNT(*) INTO v_total_before FROM gold.family_unit;

  -- Pulizia tabella target (idempotenza)
  TRUNCATE gold.family_unit_consolidated RESTART IDENTITY;

  -- Algoritmo in 3 step sintetizzati in una singola query con CTE:
  --   (A) fu_named: ogni FU arricchita con nomi canonici dei genitori
  --   (B) fu_grouped: raggruppamento per coppia nominativa + segmentazione
  --       temporale. Un nuovo "segmento" inizia ogni volta che il gap
  --       con la FU precedente (stessa coppia nominativa, start_year asc)
  --       supera la soglia.
  --   (C) fu_aggregated: aggregazione finale per (coppia nominativa, segmento)

  WITH fu_named AS (
    SELECT fu.id AS fu_id,
           fu.father_person_id,
           fu.mother_person_id,
           fu.start_year,
           fu.end_year,
           fu.children_count,
           fp.name_first AS father_first,
           fp.name_last  AS father_last,
           mp.name_first AS mother_first,
           mp.name_last  AS mother_last
    FROM gold.family_unit fu
    LEFT JOIN gold.gold_person fp ON fp.id = fu.father_person_id
    LEFT JOIN gold.gold_person mp ON mp.id = fu.mother_person_id
    -- Escludiamo FU con entrambi i genitori NULL (nessuna coppia nominativa)
    WHERE (fp.id IS NOT NULL OR mp.id IS NOT NULL)
  ),
  fu_with_lag AS (
    SELECT *,
           LAG(end_year) OVER (
             PARTITION BY father_first, father_last, mother_first, mother_last
             ORDER BY start_year NULLS LAST, fu_id
           ) AS prev_end_year
    FROM fu_named
  ),
  fu_segmented AS (
    SELECT *,
           -- Nuovo segmento se: prima FU del gruppo (prev_end NULL) O
           -- gap supera la soglia. Somma cumulativa dei "segmenti nuovi"
           -- produce un segmento_id unico per (coppia nominativa, segmento)
           SUM(
             CASE
               WHEN prev_end_year IS NULL THEN 1
               WHEN start_year IS NULL OR (start_year - prev_end_year) > p_temporal_gap_max THEN 1
               ELSE 0
             END
           ) OVER (
             PARTITION BY father_first, father_last, mother_first, mother_last
             ORDER BY start_year NULLS LAST, fu_id
           ) AS segment_id
    FROM fu_with_lag
  )
  INSERT INTO gold.family_unit_consolidated (
    father_name_first, father_name_last,
    mother_name_first, mother_name_last,
    start_year, end_year,
    children_count,
    source_fu_ids, source_father_ids, source_mother_ids,
    n_source_fu,
    consolidation_method,
    temporal_gap_max
  )
  SELECT
    father_first, father_last,
    mother_first, mother_last,
    MIN(start_year)      AS start_year,
    MAX(end_year)        AS end_year,
    SUM(children_count)  AS children_count,
    ARRAY_AGG(fu_id ORDER BY start_year NULLS LAST, fu_id) AS source_fu_ids,
    ARRAY_AGG(DISTINCT father_person_id) FILTER (WHERE father_person_id IS NOT NULL) AS source_father_ids,
    ARRAY_AGG(DISTINCT mother_person_id) FILTER (WHERE mother_person_id IS NOT NULL) AS source_mother_ids,
    COUNT(*)::INTEGER    AS n_source_fu,
    'temporal_gap_' || p_temporal_gap_max || 'y' AS consolidation_method,
    p_temporal_gap_max   AS temporal_gap_max
  FROM fu_segmented
  GROUP BY father_first, father_last, mother_first, mother_last, segment_id;

  -- Stats post-consolidamento
  SELECT COUNT(*) INTO v_total_after FROM gold.family_unit_consolidated;
  SELECT COUNT(DISTINCT (father_name_first, father_name_last, mother_name_first, mother_name_last))
    INTO v_coppie FROM gold.family_unit_consolidated;
  SELECT COUNT(*) INTO v_consolidated FROM gold.family_unit_consolidated WHERE n_source_fu > 1;

  v_elapsed := clock_timestamp() - v_t0;

  RETURN format(
    'family_unit consolidation completata in %s. ' ||
    'Originali: %s FU → Consolidate: %s FU (%s coppie nominative, %s gruppi consolidati). ' ||
    'Soglia temporale: %s anni. ' ||
    'Riduzione: %s FU (−%s%%).',
    v_elapsed,
    v_total_before, v_total_after, v_coppie, v_consolidated,
    p_temporal_gap_max,
    v_total_before - v_total_after,
    ROUND(100.0 * (v_total_before - v_total_after) / GREATEST(v_total_before, 1), 2)
  );
END;
$$;

COMMENT ON FUNCTION gold.consolidate_family_units(INTEGER) IS
  'D178: Consolida family_unit frammentate per stessa coppia nominativa con gap temporale <= soglia (default 10 anni). Idempotente: TRUNCATE family_unit_consolidated prima di popolare.';


-- ── 3. Vista diagnostica: confronto family_unit vs family_unit_consolidated ──
CREATE OR REPLACE VIEW gold.v_consolidation_stats AS
WITH counts AS (
  SELECT (SELECT COUNT(*) FROM gold.family_unit)              AS total_fu_original,
         (SELECT COUNT(*) FROM gold.family_unit_consolidated) AS total_fu_consolidated,
         (SELECT COUNT(*) FROM gold.family_unit_consolidated WHERE n_source_fu > 1) AS n_consolidated_groups,
         (SELECT COUNT(*) FROM gold.family_unit_consolidated WHERE n_source_fu = 1) AS n_singleton_groups,
         (SELECT MAX(n_source_fu)  FROM gold.family_unit_consolidated) AS max_fu_per_group,
         (SELECT AVG(n_source_fu)  FROM gold.family_unit_consolidated WHERE n_source_fu > 1) AS avg_fu_per_consolidated_group
)
SELECT *,
       ROUND(100.0 * (total_fu_original - total_fu_consolidated) / GREATEST(total_fu_original, 1), 2) AS reduction_pct
FROM counts;

COMMENT ON VIEW gold.v_consolidation_stats IS
  'D178: Statistiche confronto pre/post consolidamento family_unit.';


-- ── 4. Funzione di lookup per una coppia nominativa ──────────────────
-- Utile per ri-annotazione gold standard: data una coppia nominativa,
-- restituisce tutte le family_unit consolidate corrispondenti
CREATE OR REPLACE FUNCTION gold.lookup_consolidated_family(
  p_father_first TEXT,
  p_father_last  TEXT,
  p_mother_first TEXT,
  p_mother_last  TEXT
)
RETURNS TABLE (
  consolidated_id   BIGINT,
  start_year        SMALLINT,
  end_year          SMALLINT,
  children_count    INTEGER,
  n_source_fu       INTEGER,
  source_fu_ids     BIGINT[],
  source_father_ids BIGINT[],
  source_mother_ids BIGINT[]
) LANGUAGE sql AS $$
  SELECT id, start_year, end_year, children_count,
         n_source_fu, source_fu_ids, source_father_ids, source_mother_ids
  FROM gold.family_unit_consolidated
  WHERE father_name_first = p_father_first
    AND father_name_last  = p_father_last
    AND mother_name_first = p_mother_first
    AND mother_name_last  = p_mother_last
  ORDER BY start_year NULLS LAST;
$$;


-- ── 5. Esecuzione automatica al deploy ──────────────────────────────
-- Dopo la migration, eseguire manualmente:
--   SELECT gold.consolidate_family_units(10);
--   SELECT * FROM gold.v_consolidation_stats;
-- (non automatizzato nella migration per controllo esplicito)

DO $$
BEGIN
  RAISE NOTICE 'V018 migration applicata. Esegui: SELECT gold.consolidate_family_units(10);';
END$$;
