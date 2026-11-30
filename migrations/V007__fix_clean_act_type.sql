-- =============================================================
-- V007__fix_clean_act_type.sql
-- Allinea il Clean layer al Raw layer reale dopo V004-V006.
--
-- Problema: V002 dichiara clean_act.act_type come raw.act_type_enum,
-- ma V004 ha droppato quell'enum e convertito raw_source.act_type a TEXT.
-- La colonna in clean_act è inconsistente — questa migration la normalizza
-- esplicitamente a TEXT e aggiunge colonne mancanti usate dal cleaner.
-- =============================================================

-- ── 1. Converti clean_act.act_type a TEXT ───────────────────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'clean' AND table_name = 'clean_act' AND column_name = 'act_type'
  ) THEN
    ALTER TABLE clean.clean_act ALTER COLUMN act_type TYPE TEXT USING act_type::TEXT;
    RAISE NOTICE 'clean_act.act_type convertita a TEXT';
  END IF;
END $$;

-- CHECK constraint sui valori ammessi (stessi del parser v5)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_clean_act_type' AND conrelid = 'clean.clean_act'::regclass
  ) THEN
    ALTER TABLE clean.clean_act ADD CONSTRAINT chk_clean_act_type CHECK (act_type IN (
      'marriage', 'baptism', 'death', 'confirmation', 'census',
      'pre_marriage', 'fiscal_census', 'clerical_list',
      'birth_index', 'death_index', 'land_register'
    ));
    RAISE NOTICE 'CHECK constraint act_type aggiunto';
  ELSE
    RAISE NOTICE 'CHECK constraint act_type già presente';
  END IF;
END $$;

COMMENT ON COLUMN clean.clean_act.act_type IS
  'Tipo atto (TEXT, post-V004): marriage, baptism, death, confirmation, census, '
  'pre_marriage, fiscal_census, clerical_list, birth_index, death_index, land_register.';

-- ── 2. raw_table_id — tracciabilità alla sotto-tabella (D24 processetti) ────
ALTER TABLE clean.clean_act
  ADD COLUMN IF NOT EXISTS raw_table_id BIGINT REFERENCES raw.raw_table(id);

COMMENT ON COLUMN clean.clean_act.raw_table_id IS
  'FK alla sotto-tabella di provenienza. Necessario per i processetti (D24): '
  'stesso raw_source, sezioni con schema colonne diverso.';

CREATE INDEX IF NOT EXISTS idx_clean_act_raw_table_id ON clean.clean_act(raw_table_id);

-- ── 3. section_index — indice sezione nel file sorgente ─────────────────────
ALTER TABLE clean.clean_act
  ADD COLUMN IF NOT EXISTS section_index SMALLINT;

COMMENT ON COLUMN clean.clean_act.section_index IS
  'Indice della sezione (da raw_table.section_index). Distingue sezioni nei processetti.';

-- ── 4. Numero casa / famiglia (stato_famiglia, catasto, land_register) ───────
ALTER TABLE clean.clean_act
  ADD COLUMN IF NOT EXISTS household_number_raw TEXT;

ALTER TABLE clean.clean_act
  ADD COLUMN IF NOT EXISTS household_number INTEGER;

COMMENT ON COLUMN clean.clean_act.household_number_raw IS
  'Numero casa grezzo: "Prima", "2", "|" (= stessa casa della riga precedente).';
COMMENT ON COLUMN clean.clean_act.household_number IS
  'Numero casa normalizzato: "Prima" → 1, "|" → NULL.';

-- ── 5. Flag anno ricostruito (D29 — registri civili anno troncato) ──────────
ALTER TABLE clean.clean_act
  ADD COLUMN IF NOT EXISTS date_year_reconstructed BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN clean.clean_act.date_year_reconstructed IS
  'TRUE se l''anno è stato ricostruito da 2 cifre (es. "70" → 1870, D29).';

-- ── 6. Drop enum residuo se ancora presente ─────────────────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'raw' AND t.typname = 'act_type_enum'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE udt_schema = 'raw' AND udt_name = 'act_type_enum'
  ) THEN
    DROP TYPE raw.act_type_enum;
    RAISE NOTICE 'raw.act_type_enum droppato (residuo sopravvissuto a V004)';
  END IF;
END $$;
