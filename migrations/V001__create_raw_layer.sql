-- =============================================================
-- V001__create_raw_layer.sql
-- Raw Layer — dati grezzi immutabili (Decisione D1, D2)
--
-- Invariante: nessuna riga in questo schema viene mai UPDATE o DELETE
-- dopo l'inserimento. Ogni errore di parsing è recuperabile da qui.
-- =============================================================

CREATE SCHEMA IF NOT EXISTS raw;

-- ──────────────────────────────────────────────────────────────
-- ENUM: tipo di atto normalizzato (Decisione D16, D23, D33)
-- ──────────────────────────────────────────────────────────────
CREATE TYPE raw.act_type_enum AS ENUM (
  'marriage',       -- matrimoni parrocchiali e civili
  'baptism',        -- battesimi
  'death',          -- defunti parrocchiali e civili
  'confirmation',   -- cresime
  'census',         -- stato di famiglia
  'pre_marriage',   -- processetti matrimoniali (D23)
  'fiscal_census',  -- catasto onciario (D23)
  'clerical_list',  -- lista sinodo / clerici (D23)
  'birth_index',    -- indice civile dei nati (D33)
  'death_index',    -- indice civile dei morti (D33)
  'land_register'   -- robba in domanio / registro fondiario (D33)
);

-- ──────────────────────────────────────────────────────────────
-- raw_source — un record per ogni file HTML scaricato
-- ──────────────────────────────────────────────────────────────
CREATE TABLE raw.raw_source (
  id              SERIAL PRIMARY KEY,

  -- Origine file
  url             TEXT        NOT NULL,
  filename        TEXT        NOT NULL,                 -- nome file originale
  filename_raw    TEXT        NOT NULL,                 -- basename senza path
  scraped_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  file_size_bytes INTEGER,
  http_status     SMALLINT,

  -- Parsing filename (Decisione D15, D27)
  locality_raw    TEXT,                                -- es. "Arasì", "Armo"
  parish_raw      TEXT,                                -- es. "S_M__del_Populo" (raw, con __)
  act_type_raw    TEXT,                                -- es. "matrimoni", "Battesimi" (case originale)
  act_type        raw.act_type_enum,                   -- normalizzato (NULL se filename_unparsed)
  year_start      SMALLINT,
  year_end        SMALLINT,
  filename_part   TEXT,                                -- "ad"/"el"/"mp"/"qz" per file multi-parte (D30)
  is_index        BOOLEAN     NOT NULL DEFAULT FALSE,  -- prefisso Indice_ (D19)
  filename_unparsed BOOLEAN   NOT NULL DEFAULT FALSE,  -- regex non ha matchato (D27)

  -- Metadati arricchiti a mano / post-parsing
  notes           TEXT,                                -- riga-nota del clerico, anomalie (D31)

  -- Unicità: stesso file non viene inserito due volte
  CONSTRAINT uq_raw_source_url UNIQUE (url)
);

COMMENT ON TABLE raw.raw_source IS
  'Un record per ogni file HTML scaricato. Immutabile dopo inserimento (D2).';
COMMENT ON COLUMN raw.raw_source.is_index IS
  'TRUE se il filename inizia con "Indice_" — registro civile/indice (D19).';
COMMENT ON COLUMN raw.raw_source.filename_unparsed IS
  'TRUE se la regex del filename non ha prodotto campi derivati (D27). I campi locality_raw, act_type ecc. sono NULL.';
COMMENT ON COLUMN raw.raw_source.filename_part IS
  'Suffisso alfabetico per file multi-parte dello stesso registro (D30): "ad", "el", "mp", "qz".';
COMMENT ON COLUMN raw.raw_source.notes IS
  'Righe-nota del clerico (D31), testo a colspan singolo, anomalie strutturali rilevate dal parser.';

-- ──────────────────────────────────────────────────────────────
-- raw_table — la tabella HTML dentro il file
-- Un file può avere più raw_table (es. processetti, D24)
-- ──────────────────────────────────────────────────────────────
CREATE TABLE raw.raw_table (
  id              SERIAL PRIMARY KEY,
  source_id       INTEGER     NOT NULL REFERENCES raw.raw_source(id),

  -- Posizione nel file (per file con doppia sotto-tabella)
  table_index     SMALLINT    NOT NULL DEFAULT 0,      -- 0 = prima tabella, 1 = seconda, ecc.

  -- Header rilevato (Decisione D6, D17, D18)
  header_row_index SMALLINT,                           -- indice della riga header nel file (0-based)
  header_cells    JSONB,                               -- array ordinato di stringhe ["Data","Sposo",...]
  col_count       SMALLINT,                            -- numero di colonne effettivo

  -- Tipo atto a livello di tabella (può differire dal source per processetti)
  act_type        raw.act_type_enum,

  -- Flag strutturali
  has_unknown_columns BOOLEAN NOT NULL DEFAULT FALSE,  -- keyword sconosciute nell'header (alert §12)
  is_headerless   BOOLEAN     NOT NULL DEFAULT FALSE,  -- nessun header riconoscibile (D25, lista sinodo)

  -- Statistiche parsing
  row_count_data  INTEGER,                             -- righe dati inserite (escluse header/legenda)
  row_count_skipped INTEGER,                           -- righe scartate (legenda, separatori)

  CONSTRAINT uq_raw_table_source_index UNIQUE (source_id, table_index)
);

COMMENT ON TABLE raw.raw_table IS
  'Rappresenta una tabella HTML nel file. Nella maggioranza dei casi è 1:1 con raw_source, ma i processetti ne hanno 2 (D24).';
COMMENT ON COLUMN raw.raw_table.header_cells IS
  'Array JSON delle celle header nell''ordine originale. Es: ["Data","Sposo","Sposa","Genitori sposo","Genitori sposa","Testimoni","Particolarità"]';
COMMENT ON COLUMN raw.raw_table.is_headerless IS
  'TRUE per file come lista sinodo dove tutte le righe sono dati (D25).';

-- ──────────────────────────────────────────────────────────────
-- raw_row — ogni riga dati della tabella
-- ──────────────────────────────────────────────────────────────
CREATE TABLE raw.raw_row (
  id              BIGSERIAL   PRIMARY KEY,
  table_id        INTEGER     NOT NULL REFERENCES raw.raw_table(id),

  -- Posizione originale nel file HTML
  row_index       INTEGER     NOT NULL,                -- indice assoluto nel file (0-based, include header/legenda)
  row_index_data  INTEGER,                             -- indice relativo ai soli dati (0-based, NULL per righe speciali)

  -- Contenuto grezzo (Decisione D2)
  raw_cells       JSONB       NOT NULL,                -- array ordinato di stringhe, una per cella
                                                       -- NULL = cella vuota, stringa = valore raw
                                                       -- Valori con <br> già splittati con " | "

  -- Flag riga speciale
  is_cleric_note  BOOLEAN     NOT NULL DEFAULT FALSE,  -- riga-nota del clerico (D31, §9.20)
  is_skipped      BOOLEAN     NOT NULL DEFAULT FALSE,  -- scartata (legenda, separatore), non dovrebbe mai finire qui

  -- Anomalie rilevate dal parser (per il report §12)
  parsing_flags   JSONB,                               -- JSON object con flag anomalie
                                                       -- es: {"date_unrecognized": true, "row_too_wide": true}
  CONSTRAINT uq_raw_row_table_rowindex UNIQUE (table_id, row_index)
);

COMMENT ON TABLE raw.raw_row IS
  'Ogni riga dati della tabella HTML. Immutabile dopo inserimento (D2). raw_cells è la fonte di verità.';
COMMENT ON COLUMN raw.raw_row.raw_cells IS
  'Array JSONB di stringhe. Ordine = ordine colonne originale. Valore NULL = cella vuota (convenzione D9). I <br> sono stati sostituiti con " | " (D8).';
COMMENT ON COLUMN raw.raw_row.parsing_flags IS
  'Flag anomalie rilevate durante il parsing. Usato per generare ingestion_report.jsonl (D35, §12).
   Campi possibili: date_unrecognized, row_too_wide, cross_ref, reconstructed, foundling,
   date_impossible, unknown_column_count, latin_text, act_number_missing, date_missing,
   illegible, uncertain, not_in_act.';

-- ──────────────────────────────────────────────────────────────
-- Indici per le query più frequenti
-- ──────────────────────────────────────────────────────────────

-- Navigazione source → tabelle → righe
CREATE INDEX idx_raw_table_source_id ON raw.raw_table(source_id);
CREATE INDEX idx_raw_row_table_id    ON raw.raw_row(table_id);

-- Filtri per tipo atto (usati dal Clean layer per routing)
CREATE INDEX idx_raw_source_act_type ON raw.raw_source(act_type);
CREATE INDEX idx_raw_table_act_type  ON raw.raw_table(act_type);

-- Filtri per località e anno (query genealogiche comuni)
CREATE INDEX idx_raw_source_locality ON raw.raw_source(locality_raw);
CREATE INDEX idx_raw_source_years    ON raw.raw_source(year_start, year_end);

-- Ricerca per flag di anomalia (per review manuale e ingestion report)
CREATE INDEX idx_raw_row_parsing_flags ON raw.raw_row USING GIN (parsing_flags);

-- Ricerca nel contenuto delle celle (full-text su raw_cells)
CREATE INDEX idx_raw_row_raw_cells ON raw.raw_row USING GIN (raw_cells);

-- Righe con anomalie da revisionare
CREATE INDEX idx_raw_source_unparsed ON raw.raw_source(filename_unparsed)
  WHERE filename_unparsed = TRUE;
CREATE INDEX idx_raw_table_unknown_cols ON raw.raw_table(has_unknown_columns)
  WHERE has_unknown_columns = TRUE;
