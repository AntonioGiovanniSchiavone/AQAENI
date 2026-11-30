-- =============================================================
-- V014__reset_helpers.sql
-- Funzioni helper per reset stabile del DB tra i run del resolver.
--
-- Problema (D134b): il reset Gold era scritto inline nel bat come
-- 16 righe di TRUNCATE — fragile, non versionato, facile da dimenticare
-- o eseguire parzialmente. Una funzione PostgreSQL è atomica, versionata
-- e richiamabile con una sola riga dal bat.
--
-- Componenti:
--   1. gold.reset_gold()  — svuota solo Gold + RS (Raw e Clean intatti)
--   2. gold.reset_all()   — svuota Gold + RS + Clean (Raw intatto)
--
-- Uso dal bat:
--   docker exec genealogia_postgres psql -U genealogia_user -d genealogia \
--     -c "SELECT gold.reset_gold();"
--
-- Decisione: D138
-- Prerequisiti: V003, V009, V012 applicate
-- =============================================================

-- ── 1. reset_gold() — svuota Gold + RS, Raw e Clean intatti ──────────────
-- Da usare con --from-step 7: resolver gira su Clean già popolato.
-- Ordine CASCADE gestito manualmente per rispettare FK.

CREATE OR REPLACE FUNCTION gold.reset_gold()
RETURNS TEXT
LANGUAGE plpgsql
AS $$
BEGIN
  -- RS layer (dipende da gold via person_id logico)
  TRUNCATE TABLE rs.person_community  RESTART IDENTITY CASCADE;
  TRUNCATE TABLE rs.community_stats   RESTART IDENTITY CASCADE;
  TRUNCATE TABLE rs.run_log           RESTART IDENTITY CASCADE;

  -- Gold layer (ordine FK: evidence/link → relation → cluster → person)
  ALTER TABLE gold.gold_match_evidence DISABLE TRIGGER ALL;
  TRUNCATE TABLE gold.person_family_link  RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.family_unit         RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_relation       RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_person_cluster RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_person         RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_match_evidence RESTART IDENTITY CASCADE;
  ALTER TABLE gold.gold_match_evidence ENABLE TRIGGER ALL;

  RETURN 'gold.reset_gold() completato — Gold + RS svuotati, Clean e Raw intatti.';
END;
$$;

COMMENT ON FUNCTION gold.reset_gold() IS
  'Svuota Gold layer + RS in modo atomico e ordinato (D138). '
  'Lascia Raw e Clean intatti. Da usare prima di ogni re-run del resolver.';

-- ── 2. reset_all() — svuota Gold + RS + Clean, Raw intatto ───────────────
-- Da usare per full pipeline run: ingest → cleaner → features → resolver.

CREATE OR REPLACE FUNCTION gold.reset_all()
RETURNS TEXT
LANGUAGE plpgsql
AS $$
BEGIN
  -- Prima svuota Gold + RS
  PERFORM gold.reset_gold();

  -- Poi Clean layer
  ALTER TABLE clean.clean_person_mention DISABLE TRIGGER ALL;
  ALTER TABLE clean.clean_act            DISABLE TRIGGER ALL;
  TRUNCATE TABLE clean.clean_person_mention RESTART IDENTITY CASCADE;
  TRUNCATE TABLE clean.clean_act            RESTART IDENTITY CASCADE;
  ALTER TABLE clean.clean_person_mention ENABLE TRIGGER ALL;
  ALTER TABLE clean.clean_act            ENABLE TRIGGER ALL;

  RETURN 'gold.reset_all() completato — Gold + RS + Clean svuotati, Raw intatto.';
END;
$$;

COMMENT ON FUNCTION gold.reset_all() IS
  'Svuota Gold + RS + Clean in modo atomico (D138). '
  'Lascia solo il Raw layer intatto. Da usare per full pipeline run.';

-- ── 3. Verifica post-reset ────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION gold.check_counts()
RETURNS TABLE(layer TEXT, table_name TEXT, row_count BIGINT)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  SELECT 'raw'::TEXT,   'raw_source'::TEXT,            COUNT(*)::BIGINT FROM raw.raw_source
  UNION ALL
  SELECT 'clean',       'clean_act',                   COUNT(*)         FROM clean.clean_act
  UNION ALL
  SELECT 'clean',       'clean_person_mention',        COUNT(*)         FROM clean.clean_person_mention
  UNION ALL
  SELECT 'gold',        'gold_person',                 COUNT(*)         FROM gold.gold_person
  UNION ALL
  SELECT 'gold',        'gold_relation',               COUNT(*)         FROM gold.gold_relation
  UNION ALL
  SELECT 'gold',        'family_unit',                 COUNT(*)         FROM gold.family_unit
  UNION ALL
  SELECT 'rs',          'person_community',            COUNT(*)         FROM rs.person_community
  ORDER BY 1, 2;
END;
$$;

COMMENT ON FUNCTION gold.check_counts() IS
  'Mostra i conteggi di tutte le tabelle principali per verifica post-reset o post-run.';

DO $$
BEGIN
  RAISE NOTICE 'V014: funzioni gold.reset_gold(), gold.reset_all(), gold.check_counts() create.';
END $$;
