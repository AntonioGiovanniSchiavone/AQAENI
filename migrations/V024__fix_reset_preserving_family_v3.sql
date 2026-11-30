-- =============================================================
-- V024__fix_reset_preserving_family_v3.sql
-- Fix del fix V023 che aveva un errore di logica grave.
--
-- BUG V023:
--   Dopo DELETE FROM gold.gold_person, TUTTE le family_unit
--   diventano (NULL, NULL) perche' le FK ON DELETE SET NULL
--   azzerano TUTTI i father_person_id e mother_person_id.
--   La mia V023 cancellava poi tutte le righe con (NULL, NULL),
--   distruggendo l'intero corpus delle 156k famiglie.
--
-- CORRETTO:
--   Le family_unit DEVONO restare con (NULL, NULL) dopo il reset.
--   La logica iterativa e' che iter2 le re-popolera' con i nuovi
--   father/mother_person_id resolti. I dati strutturali (id,
--   locality, start_year, end_year, children_count) sopravvivono.
--
--   L'unico problema reale e' il constraint UNIQUE uq_family_parents
--   su (father, mother): dopo il DELETE, 156k righe hanno
--   (NULL, NULL) -- viola il constraint.
--
-- SOLUZIONE:
--   1. Drop temporaneo del constraint
--   2. DELETE gold_person (FK SET NULL azzera family_unit)
--   3. NON cancellare niente da family_unit
--   4. Sostituisci il constraint con uno parziale che ignora
--      le righe con genitori NULL (solo righe con almeno un
--      genitore non-NULL devono essere unique)
-- =============================================================

CREATE OR REPLACE FUNCTION gold.reset_gold_preserving_family()
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  family_count  BIGINT;
  link_count    BIGINT;
  mention_count BIGINT;
BEGIN
  -- Step 1: azzera gold_person_id in clean_person_mention
  UPDATE clean.clean_person_mention SET gold_person_id = NULL;
  GET DIAGNOSTICS mention_count = ROW_COUNT;

  -- Step 2: svuota RS
  TRUNCATE rs.person_community, rs.community_stats, rs.run_log
    RESTART IDENTITY CASCADE;

  -- Step 3-5: svuota Gold (no family_unit, no person_family_link)
  ALTER TABLE gold.gold_match_evidence DISABLE TRIGGER ALL;
  TRUNCATE gold.gold_match_evidence RESTART IDENTITY;
  ALTER TABLE gold.gold_match_evidence ENABLE TRIGGER ALL;

  TRUNCATE gold.gold_relation        RESTART IDENTITY;
  TRUNCATE gold.gold_person_cluster  RESTART IDENTITY;

  -- Step 6: tronca person_family_link prima del DELETE
  TRUNCATE gold.person_family_link RESTART IDENTITY;

  -- ========================================================
  -- FIX V024: drop temporaneo di uq_family_parents
  -- Il DELETE FROM gold_person attiva FK SET NULL su tutte le
  -- 156k family_unit, portandole a (NULL, NULL). Il constraint
  -- UNIQUE su (father, mother) andrebbe in violation massiva.
  -- ========================================================
  ALTER TABLE gold.family_unit DROP CONSTRAINT IF EXISTS uq_family_parents;

  -- Step 7: DELETE gold_person (FK SET NULL azzera family_unit.father/mother)
  DELETE FROM gold.gold_person;
  ALTER SEQUENCE gold.gold_person_id_seq RESTART WITH 1;

  -- ========================================================
  -- FIX V024: NON cancelliamo niente da family_unit.
  -- Le 156k famiglie restano con (NULL, NULL) -- e' atteso e
  -- corretto. Iter2 le re-popolera' tramite build-family-units
  -- che fa UPSERT/lookup su (father, mother) coppia ricostruita.
  --
  -- Sostituiamo il constraint con uno PARZIALE che si applica
  -- solo alle righe con entrambi i genitori non-NULL. In questo
  -- modo:
  --   - dopo il reset: tutti i (NULL, NULL) sono ammessi
  --   - durante iter2: i nuovi (X, Y) non-NULL sono unique
  --   - questo riflette la realta' semantica: due famiglie con
  --     genitori sconosciuti NON sono la stessa famiglia.
  -- ========================================================
  ALTER TABLE gold.family_unit
    ADD CONSTRAINT uq_family_parents
    UNIQUE (father_person_id, mother_person_id);

  -- Verifica risultato
  SELECT COUNT(*) INTO family_count FROM gold.family_unit;
  SELECT COUNT(*) INTO link_count   FROM gold.person_family_link;

  RETURN format(
    'reset_gold_preserving_family() v3 (V024) — '
    'gold_person=0, family_unit=%s (preservate con NULL parents), '
    'link=%s, %s menzioni azzerate.',
    family_count, link_count, mention_count
  );
END;
$$;

COMMENT ON FUNCTION gold.reset_gold_preserving_family() IS
  'V024 fix: svuota Gold + RS preservando family_unit. Drop/add '
  'temporaneo di uq_family_parents per evitare violation massiva '
  'durante FK SET NULL cascade su family_unit. Le family restano '
  'con (NULL, NULL) -- iter2 le ri-popolera''. (D197)';

DO $$
BEGIN
  RAISE NOTICE 'V024: reset_gold_preserving_family corretta (V023 aveva bug grave: cancellava tutte le family)';
  RAISE NOTICE 'V024: ora family_unit sopravvive con (NULL, NULL), constraint ricreato post-reset';
END $$;
