-- =============================================================
-- V021__fix_reset_gold.sql (D197 L1)
-- reset_gold() deve azzerare gold_person_id su clean_person_mention
-- altrimenti il resolver in run successivi vede 0 menzioni caricabili.
-- =============================================================

CREATE OR REPLACE FUNCTION gold.reset_gold()
RETURNS TEXT
LANGUAGE plpgsql
AS $$
BEGIN
  -- D197 L1: azzera gold_person_id su clean_person_mention
  UPDATE clean.clean_person_mention SET gold_person_id = NULL;

  -- RS layer
  TRUNCATE TABLE rs.person_community  RESTART IDENTITY CASCADE;
  TRUNCATE TABLE rs.community_stats   RESTART IDENTITY CASCADE;
  TRUNCATE TABLE rs.run_log           RESTART IDENTITY CASCADE;

  -- Gold layer
  ALTER TABLE gold.gold_match_evidence DISABLE TRIGGER ALL;
  TRUNCATE TABLE gold.person_family_link  RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.family_unit         RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_relation       RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_person_cluster RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_person         RESTART IDENTITY CASCADE;
  TRUNCATE TABLE gold.gold_match_evidence RESTART IDENTITY CASCADE;
  ALTER TABLE gold.gold_match_evidence ENABLE TRIGGER ALL;

  RETURN 'gold.reset_gold() v2 completato — Gold + RS svuotati, mention.gold_person_id azzerati.';
END;
$$;