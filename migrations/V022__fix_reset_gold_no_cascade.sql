-- =============================================================
-- V022__fix_reset_gold_no_cascade.sql
-- Fix del bug introdotto in V021: TRUNCATE gold_person CASCADE
-- propaga lo svuotamento a clean.clean_person_mention (FK ON DELETE
-- SET NULL ignorata da TRUNCATE CASCADE - comportamento Postgres).
--
-- La versione corretta usa DELETE FROM gold.gold_person (non TRUNCATE)
-- per rispettare la FK SET NULL invece di propagare la cancellazione.
-- E' la stessa logica di V015 reset_gold_preserving_family().
--
-- Differenza vs V015: reset_gold (questo) svuota ANCHE family_unit
-- e person_family_link (reset completo), mentre V015 preserva
-- family_unit per la pipeline iterativa.
-- =============================================================

CREATE OR REPLACE FUNCTION gold.reset_gold()
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  mention_count BIGINT;
BEGIN
  -- D197 L1: azzera gold_person_id su clean_person_mention.
  -- Senza questa riga il resolver in run successivi vede 0 menzioni.
  UPDATE clean.clean_person_mention SET gold_person_id = NULL;
  GET DIAGNOSTICS mention_count = ROW_COUNT;

  -- RS layer (svuotamento normale, no FK verso clean)
  TRUNCATE TABLE rs.person_community  RESTART IDENTITY CASCADE;
  TRUNCATE TABLE rs.community_stats   RESTART IDENTITY CASCADE;
  TRUNCATE TABLE rs.run_log           RESTART IDENTITY CASCADE;

  -- Gold layer (ordine FK: link/relation/cluster/evidence -> person)
  -- IMPORTANTE: usare DELETE su gold_person, NON TRUNCATE CASCADE.
  -- TRUNCATE CASCADE propaga a clean.clean_person_mention (bug V021).
  -- DELETE rispetta la FK ON DELETE SET NULL.
  ALTER TABLE gold.gold_match_evidence DISABLE TRIGGER ALL;
  TRUNCATE TABLE gold.person_family_link  RESTART IDENTITY;
  TRUNCATE TABLE gold.family_unit         RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_relation       RESTART IDENTITY;
  TRUNCATE TABLE gold.gold_person_cluster RESTART IDENTITY;
  TRUNCATE TABLE gold.gold_match_evidence RESTART IDENTITY;
  ALTER TABLE gold.gold_match_evidence ENABLE TRIGGER ALL;

  -- DELETE invece di TRUNCATE per non propagare CASCADE a clean_person_mention
  DELETE FROM gold.gold_person;
  ALTER SEQUENCE gold.gold_person_id_seq RESTART WITH 1;

  RETURN format(
    'gold.reset_gold() v3 (D197 L1, V022 fix CASCADE) completato — '
    'Gold + RS svuotati, %s mention.gold_person_id azzerati, Clean+Raw intatti.',
    mention_count
  );
END;
$$;

COMMENT ON FUNCTION gold.reset_gold() IS
  'Svuota Gold + RS + azzera gold_person_id su clean_person_mention (D197 L1). '
  'Usa DELETE su gold_person (non TRUNCATE CASCADE) per non propagare lo '
  'svuotamento a clean_person_mention via FK (bug V021 fixato in V022). '
  'Marker per gate batch: "D197 L1".';

DO $$
BEGIN
  RAISE NOTICE 'V022: gold.reset_gold() corretta — DELETE invece di TRUNCATE CASCADE su gold_person';
  RAISE NOTICE 'V022: clean_person_mention non viene piu'' svuotato dalla reset (bug V021 risolto)';
END $$;
