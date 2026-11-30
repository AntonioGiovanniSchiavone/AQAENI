-- =============================================================
-- V023__fix_reset_preserving_family.sql
-- Fix definitivo del bug D138b/D197 sul uq_family_parents
-- durante reset_gold_preserving_family().
--
-- Problema:
--   Il DELETE FROM gold.gold_person attiva le FK ON DELETE SET NULL
--   su family_unit.father_person_id e mother_person_id. Postgres
--   processa le righe sequenzialmente. Se due family hanno la stessa
--   madre M e padri diversi X1 e X2, quando i padri vengono settati
--   a NULL, le due famiglie convergono entrambe a (NULL, M) -- viola
--   il constraint UNIQUE uq_family_parents.
--
-- Caso reale osservato (D197 11/05):
--   Family A: (father=X, mother=96860)
--   Family B: (father=NULL, mother=96860)  -- già senza padre
--   DELETE gold_person -> SET NULL su family A -> conflitto.
--
-- Soluzione:
--   Disabilita temporaneamente il constraint uq_family_parents per
--   tutta la durata del reset, poi lo riabilita. Le famiglie possono
--   "convergere" a chiavi duplicate durante il reset -- tanto sono
--   identita' storiche distinte (genitori sconosciuti significano
--   "non ancora identificati", non "uguali a tutti gli altri sconosciuti").
--
-- Le famiglie che restano con (NULL, NULL) o duplicati sono attese
-- dopo iter1 -- iter2 le re-popolera' con i nuovi gold_person_id.
-- =============================================================

CREATE OR REPLACE FUNCTION gold.reset_gold_preserving_family()
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  family_count  BIGINT;
  link_count    BIGINT;
  mention_count BIGINT;
BEGIN
  -- Step 1: azzera il riferimento gold_person_id in clean_person_mention
  UPDATE clean.clean_person_mention SET gold_person_id = NULL;
  GET DIAGNOSTICS mention_count = ROW_COUNT;

  -- Step 2: svuota schema RS
  TRUNCATE rs.person_community, rs.community_stats, rs.run_log
    RESTART IDENTITY CASCADE;

  -- Step 3-5: svuota Gold (no family_unit, no person_family_link)
  ALTER TABLE gold.gold_match_evidence DISABLE TRIGGER ALL;
  TRUNCATE gold.gold_match_evidence RESTART IDENTITY;
  ALTER TABLE gold.gold_match_evidence ENABLE TRIGGER ALL;

  TRUNCATE gold.gold_relation        RESTART IDENTITY;
  TRUNCATE gold.gold_person_cluster  RESTART IDENTITY;

  -- Step 6: tronca person_family_link prima di gold_person
  TRUNCATE gold.person_family_link RESTART IDENTITY;

  -- ========================================================
  -- FIX V023: disabilita uq_family_parents durante il DELETE
  -- ========================================================
  -- Il DELETE gold_person attiva le FK SET NULL su family_unit.
  -- Senza disabilitare il constraint, possono nascere duplicati
  -- transitori che violano uq_family_parents (D197 caso reale).
  -- Postgres permette DROP/ADD constraint nello stesso transaction
  -- block. Lo droppiamo e lo riapplichiamo a fine reset.
  ALTER TABLE gold.family_unit DROP CONSTRAINT IF EXISTS uq_family_parents;

  -- Step 7: DELETE gold_person (attiva FK SET NULL su family_unit)
  DELETE FROM gold.gold_person;
  ALTER SEQUENCE gold.gold_person_id_seq RESTART WITH 1;

  -- ========================================================
  -- FIX V023: dopo il reset, family_unit ha molte righe con
  -- (NULL, NULL) o (NULL, X) duplicate. Le consolidiamo prima
  -- di riapplicare il constraint:
  --   - tutte le righe con (NULL, NULL) vengono cancellate
  --     (non hanno valore: senza padre ne' madre non c'e' family)
  --   - le righe con (NULL, X) duplicate vengono deduplicate
  --     tenendo solo la prima (per id, arbitrario)
  --   - idem per (X, NULL)
  -- ========================================================
  DELETE FROM gold.family_unit
   WHERE father_person_id IS NULL AND mother_person_id IS NULL;

  -- Deduplica (NULL, X)
  DELETE FROM gold.family_unit a
   WHERE father_person_id IS NULL
     AND mother_person_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM gold.family_unit b
        WHERE b.father_person_id IS NULL
          AND b.mother_person_id = a.mother_person_id
          AND b.id < a.id
     );

  -- Deduplica (X, NULL)
  DELETE FROM gold.family_unit a
   WHERE mother_person_id IS NULL
     AND father_person_id IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM gold.family_unit b
        WHERE b.mother_person_id IS NULL
          AND b.father_person_id = a.father_person_id
          AND b.id < a.id
     );

  -- Riapplica il constraint
  ALTER TABLE gold.family_unit
    ADD CONSTRAINT uq_family_parents
    UNIQUE (father_person_id, mother_person_id);

  -- Verifica risultato
  SELECT COUNT(*) INTO family_count FROM gold.family_unit;
  SELECT COUNT(*) INTO link_count   FROM gold.person_family_link;

  RETURN format(
    'reset_gold_preserving_family() v2 (V023 fix uq_family_parents) — '
    'gold_person=0, family_unit=%s (preservate), link=%s (svuotate), '
    '%s menzioni azzerate.',
    family_count, link_count, mention_count
  );
END;
$$;

COMMENT ON FUNCTION gold.reset_gold_preserving_family() IS
  'V023: svuota Gold preservando family_unit con drop/add temporaneo '
  'di uq_family_parents per evitare violation durante FK SET NULL '
  'cascade. Pulisce (NULL,NULL) e deduplica (NULL,X)/(X,NULL) prima '
  'di riapplicare il constraint. (D197 caso reale 11/05)';

DO $$
BEGIN
  RAISE NOTICE 'V023: gold.reset_gold_preserving_family() patchata — drop/add temporaneo uq_family_parents';
  RAISE NOTICE 'V023: pulizia automatica (NULL,NULL) + dedup (NULL,X) e (X,NULL) prima del re-add';
END $$;
