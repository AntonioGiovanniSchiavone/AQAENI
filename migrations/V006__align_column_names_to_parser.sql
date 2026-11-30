-- V006__align_column_names_to_parser.sql
-- Allinea nomi colonna schema V001 a quelli usati dal parser.
-- ORDINE CRITICO: drop constraint → rinomina colonne → ricrea constraint.

-- ── raw_source: rendi filename_raw nullable ──────────────────────────────────
ALTER TABLE raw.raw_source
  ALTER COLUMN filename_raw DROP NOT NULL;

-- ── raw_table: step 1 — drop constraint PRIMA di rinominare le colonne ───────
ALTER TABLE raw.raw_table
  DROP CONSTRAINT IF EXISTS uq_raw_table_source_index;

-- ── raw_table: step 2 — rinomina source_id → raw_source_id ──────────────────
ALTER TABLE raw.raw_table
  RENAME COLUMN source_id TO raw_source_id;

-- ── raw_table: step 3 — rinomina table_index → section_index ────────────────
ALTER TABLE raw.raw_table
  RENAME COLUMN table_index TO section_index;

-- ── raw_table: step 4 — ricrea constraint con i nomi aggiornati ─────────────
ALTER TABLE raw.raw_table
  ADD CONSTRAINT uq_raw_table_source_index UNIQUE (raw_source_id, section_index);

-- ── raw_table: rimuovi is_headerless (no_header già presente da V004) ────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'raw' AND table_name = 'raw_table'
      AND column_name = 'is_headerless'
  ) THEN
    ALTER TABLE raw.raw_table DROP COLUMN is_headerless;
    RAISE NOTICE 'is_headerless rimossa (no_header già presente da V004)';
  END IF;
END $$;

-- ── raw_table: rinomina header_cells → header_json ───────────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'raw' AND table_name = 'raw_table'
      AND column_name = 'header_cells'
  ) THEN
    ALTER TABLE raw.raw_table RENAME COLUMN header_cells TO header_json;
    RAISE NOTICE 'header_cells rinominata in header_json';
  END IF;
END $$;

-- ── raw_table: rinomina row_count_data → row_count ───────────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'raw' AND table_name = 'raw_table'
      AND column_name = 'row_count_data'
  ) THEN
    ALTER TABLE raw.raw_table RENAME COLUMN row_count_data TO row_count;
    RAISE NOTICE 'row_count_data rinominata in row_count';
  END IF;
END $$;

-- ── raw_table: act_type da ENUM a TEXT se ancora enum ───────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'raw' AND table_name = 'raw_table'
      AND column_name = 'act_type' AND data_type = 'USER-DEFINED'
  ) THEN
    ALTER TABLE raw.raw_table
      ALTER COLUMN act_type TYPE TEXT USING act_type::TEXT;
    RAISE NOTICE 'raw_table.act_type convertita da ENUM a TEXT';
  END IF;
END $$;

-- ── raw_row: rinomina table_id → raw_table_id ────────────────────────────────
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'raw' AND table_name = 'raw_row'
      AND column_name = 'table_id'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'raw' AND table_name = 'raw_row'
      AND column_name = 'raw_table_id'
  ) THEN
    ALTER TABLE raw.raw_row RENAME COLUMN table_id TO raw_table_id;
    RAISE NOTICE 'raw_row.table_id rinominata in raw_table_id';
  ELSE
    RAISE NOTICE 'raw_row.raw_table_id già presente';
  END IF;
END $$;

-- ── Aggiorna indici ───────────────────────────────────────────────────────────
DROP INDEX IF EXISTS raw.idx_raw_table_source_id;
CREATE INDEX IF NOT EXISTS idx_raw_table_raw_source_id ON raw.raw_table(raw_source_id);

DROP INDEX IF EXISTS raw.idx_raw_row_table_id;
CREATE INDEX IF NOT EXISTS idx_raw_row_raw_table_id ON raw.raw_row(raw_table_id);
