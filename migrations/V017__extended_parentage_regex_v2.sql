-- =============================================================
-- V017__extended_parentage_regex_v2.sql
--
-- Aggiunge due colonne accessorie (D173) per tracciare il flag
-- "fu" prefisso al nome del nonno/nonna nelle formule estese:
--   "Giuseppe fu Gio.Battista e fu Anna Maria"
--                    ↑                ↑
--       grandfather_deceased=TRUE  grandmother_deceased=TRUE
--
-- Queste colonne sono diagnostiche: salvano informazione utile
-- per analisi future (datazione implicita delle generazioni,
-- segnale di "fratellanza" se due persone hanno entrambe perso
-- il nonno, contributo a modelli di mobilità temporale) ma NON
-- vengono usate nello scoring del resolver v2h — restano spente
-- per semplicità (una variabile in meno nel debug).
--
-- La cleaner v6 popolerà queste colonne durante il re-run.
--
-- Decisioni: D173 (regex multi-pattern + deceased flags)
-- Prerequisiti: V016, V015
-- =============================================================

ALTER TABLE clean.clean_person_mention
  ADD COLUMN IF NOT EXISTS grandfather_deceased BOOLEAN,
  ADD COLUMN IF NOT EXISTS grandmother_deceased BOOLEAN;

COMMENT ON COLUMN clean.clean_person_mention.grandfather_deceased IS
  'TRUE se la formula estesa cita il nonno con marker "fu" prima del nome '
  '("X fu Y ..." o "X fu del fu Y ..."). NULL se la mention non ha formula '
  'estesa. Informazione diagnostica — non usata dal resolver v2h, può essere '
  'sfruttata da modelli di mobilità temporale o per datazione implicita (D173).';

COMMENT ON COLUMN clean.clean_person_mention.grandmother_deceased IS
  'TRUE se la formula estesa cita la nonna con marker "fu" ("...e fu Z W"). '
  'NULL se la mention non ha formula estesa. Informazione diagnostica — non '
  'usata dal resolver v2h (D173).';

-- Indici opzionali — creati WHERE NOT NULL per tenere dimensione sotto controllo
CREATE INDEX IF NOT EXISTS idx_pm_grandfather_deceased
  ON clean.clean_person_mention(grandfather_deceased)
  WHERE grandfather_deceased IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pm_grandmother_deceased
  ON clean.clean_person_mention(grandmother_deceased)
  WHERE grandmother_deceased IS NOT NULL;

DO $$
BEGIN
  RAISE NOTICE 'V017: colonne grandfather_deceased + grandmother_deceased aggiunte.';
  RAISE NOTICE 'V017: queste colonne sono informative, non usate dal resolver v2h.';
  RAISE NOTICE 'V017: re-run cleaner v6 per popolare i flag dalle formule estese.';
END $$;
