-- =============================================================
-- V015__reset_gold_preserving_family.sql
-- Funzione di reset Gold che preserva family_unit e person_family_link.
--
-- Problema (D152):
--   reset_gold() usa TRUNCATE ... CASCADE che distrugge family_unit
--   e person_family_link nonostante le FK ON DELETE SET NULL su
--   family_unit.father_person_id e mother_person_id.
--   TRUNCATE CASCADE ignora le FK e tronca direttamente le tabelle
--   dipendenti — comportamento diverso da DELETE.
--
-- Soluzione:
--   Usare DELETE invece di TRUNCATE per gold_person, in modo che
--   PostgreSQL esegua le FK ON DELETE SET NULL su family_unit prima
--   di rimuovere i record. person_family_link viene troncato
--   esplicitamente PRIMA (ha ON DELETE CASCADE da gold_person).
--
-- Ordine operazioni:
--   1. Azzera gold_person_id in clean_person_mention
--   2. Tronca RS (non ha dipendenze da family_unit)
--   3. Tronca gold_match_evidence (no FK verso family_unit)
--   4. Tronca gold_relation (no FK verso family_unit)
--   5. Tronca gold_person_cluster (no FK verso family_unit)
--   6. Tronca person_family_link (CASCADE da gold_person — va prima)
--   7. DELETE gold_person → FK ON DELETE SET NULL su family_unit
--      → father_person_id e mother_person_id diventano NULL
--      → family_unit sopravvive con i dati strutturali intatti
--
-- Decisioni: D152 (bug STEP 10), D123 (family_unit), V012
-- Prerequisito: V012 (family_unit con FK ON DELETE SET NULL)
-- =============================================================

CREATE OR REPLACE FUNCTION gold.reset_gold_preserving_family()
RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  family_count  BIGINT;
  link_count    BIGINT;
BEGIN
  -- Step 1: azzera il riferimento gold_person_id in clean_person_mention
  -- Necessario perché il resolver legge gold_person_id per il segnale family
  UPDATE clean.clean_person_mention SET gold_person_id = NULL;

  -- Step 2: svuota schema RS (Louvain — nessuna FK verso family_unit)
  TRUNCATE rs.person_community, rs.community_stats, rs.run_log
    RESTART IDENTITY CASCADE;

  -- Step 3-5: svuota gold_match_evidence, gold_relation, gold_person_cluster
  -- Disabilita trigger per velocità, poi riabilita
  ALTER TABLE gold.gold_match_evidence DISABLE TRIGGER ALL;
  TRUNCATE gold.gold_match_evidence RESTART IDENTITY;
  ALTER TABLE gold.gold_match_evidence ENABLE TRIGGER ALL;

  TRUNCATE gold.gold_relation        RESTART IDENTITY;
  TRUNCATE gold.gold_person_cluster  RESTART IDENTITY;

  -- Step 6: tronca person_family_link PRIMA di eliminare gold_person
  -- (ha FK ON DELETE CASCADE verso gold_person — va rimosso manualmente
  --  perché DELETE non fa CASCADE su tabelle figlie con CASCADE)
  TRUNCATE gold.person_family_link RESTART IDENTITY;

  -- Step 7: DELETE gold_person (non TRUNCATE!)
  -- Le FK ON DELETE SET NULL su family_unit.father_person_id e
  -- family_unit.mother_person_id vengono eseguite automaticamente:
  -- family_unit sopravvive con father_person_id = NULL, mother_person_id = NULL
  DELETE FROM gold.gold_person;

  -- Resetta la sequenza di gold_person manualmente (DELETE non la resetta)
  ALTER SEQUENCE gold.gold_person_id_seq RESTART WITH 1;

  -- Verifica risultato
  SELECT COUNT(*) INTO family_count FROM gold.family_unit;
  SELECT COUNT(*) INTO link_count   FROM gold.person_family_link;

  RETURN format(
    'reset_gold_preserving_family() completato — '
    'gold_person=0, family_unit=%s (intatta), person_family_link=%s (svuotata)',
    family_count, link_count
  );
END;
$$;

COMMENT ON FUNCTION gold.reset_gold_preserving_family() IS
  'Svuota Gold layer e RS preservando gold.family_unit. '
  'Usa DELETE su gold_person (non TRUNCATE CASCADE) per rispettare le FK '
  'ON DELETE SET NULL su family_unit.father_person_id e mother_person_id. '
  'person_family_link viene troncato esplicitamente prima del DELETE. '
  'Da usare nel STEP 10 della pipeline iterativa v2g. (D152)';

-- Verifica immediata: la funzione deve esistere
DO $$
BEGIN
  RAISE NOTICE 'V015: gold.reset_gold_preserving_family() creata.';
  RAISE NOTICE 'V015: Uso: SELECT gold.reset_gold_preserving_family();';
  RAISE NOTICE 'V015: Preserva family_unit, svuota gold_person/relation/cluster/evidence/RS.';
END $$;
