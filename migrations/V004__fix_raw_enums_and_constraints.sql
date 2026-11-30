-- V004__fix_raw_enums_and_constraints.sql
-- Correzioni emerse durante la prima ingestion reale (Fase 1 Step 2).
-- ATTENZIONE: migration idempotente — usa DO $$ per tutti i check.

-- ── 1. UNIQUE constraint su raw_source.filename ────────────────────────────
-- PostgreSQL non supporta ADD CONSTRAINT IF NOT EXISTS — usiamo DO $$
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'raw_source_filename_unique'
      AND conrelid = 'raw.raw_source'::regclass
  ) THEN
    ALTER TABLE raw.raw_source
      ADD CONSTRAINT raw_source_filename_unique UNIQUE (filename);
    RAISE NOTICE 'UNIQUE constraint su filename aggiunto';
  ELSE
    RAISE NOTICE 'UNIQUE constraint su filename già presente';
  END IF;
END $$;

-- ── 2. act_type: converte da ENUM a TEXT se necessario ─────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'raw'
      AND table_name   = 'raw_source'
      AND column_name  = 'act_type'
      AND data_type    = 'USER-DEFINED'
  ) THEN
    ALTER TABLE raw.raw_source ALTER COLUMN act_type DROP DEFAULT;
    ALTER TABLE raw.raw_source
      ALTER COLUMN act_type TYPE TEXT USING act_type::TEXT;
    RAISE NOTICE 'act_type convertita da ENUM a TEXT';
  ELSE
    RAISE NOTICE 'act_type già TEXT — nessuna modifica';
  END IF;
END $$;

-- act_type_raw: uniforma a TEXT
ALTER TABLE raw.raw_source
  ALTER COLUMN act_type_raw TYPE TEXT USING act_type_raw::TEXT;

-- ── 3. Colonne mancanti in raw_source ──────────────────────────────────────
ALTER TABLE raw.raw_source
  ADD COLUMN IF NOT EXISTS filename_part     TEXT;

ALTER TABLE raw.raw_source
  ADD COLUMN IF NOT EXISTS filename_unparsed BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE raw.raw_source
  ADD COLUMN IF NOT EXISTS notes             TEXT;

ALTER TABLE raw.raw_source
  ADD COLUMN IF NOT EXISTS is_index          BOOLEAN NOT NULL DEFAULT FALSE;

-- ── 4. Colonne mancanti in raw_table ───────────────────────────────────────
ALTER TABLE raw.raw_table
  ADD COLUMN IF NOT EXISTS no_header  BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE raw.raw_table
  ADD COLUMN IF NOT EXISTS col_count  INTEGER;

-- ── 5. Drop enum se non più usato ──────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE udt_schema = 'raw' AND udt_name = 'act_type_enum'
      AND table_schema = 'raw'
  ) THEN
    DROP TYPE IF EXISTS raw.act_type_enum;
    RAISE NOTICE 'Enum raw.act_type_enum rimosso';
  END IF;
END $$;

-- ── Commenti ────────────────────────────────────────────────────────────────
COMMENT ON COLUMN raw.raw_source.act_type IS
  'Tipo atto normalizzato (TEXT): marriage, baptism, death, confirmation, census, pre_marriage, fiscal_census, clerical_list, birth_index, death_index, land_register. NULL se filename_unparsed=true.';

COMMENT ON COLUMN raw.raw_source.act_type_raw IS
  'Valore grezzo dal filename prima della normalizzazione (es. "catasto", "matrimoni", "defunti").';
