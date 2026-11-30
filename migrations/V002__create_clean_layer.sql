-- =============================================================
-- V002__create_clean_layer.sql
-- Clean Layer — dati normalizzati e interpretati
--
-- Popola partendo da raw.raw_row. Ogni campo interpretato
-- ha il corrispondente campo _raw che preserva il valore grezzo.
-- Nessuna FK verso il Gold layer (D3).
-- =============================================================

-- Estensioni necessarie agli indici (devono precedere CREATE INDEX)
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;

CREATE SCHEMA IF NOT EXISTS clean;

-- ──────────────────────────────────────────────────────────────
-- ENUM: unità di misura età (Decisione D11)
-- ──────────────────────────────────────────────────────────────
CREATE TYPE clean.age_unit_enum AS ENUM (
  'years',
  'months',
  'days'
);

-- ──────────────────────────────────────────────────────────────
-- clean_act — un record per ogni atto genealogico
-- ──────────────────────────────────────────────────────────────
CREATE TABLE clean.clean_act (
  id              BIGSERIAL   PRIMARY KEY,

  -- Tracciabilità verso il Raw layer (D3: contratto di interfaccia)
  raw_row_id      BIGINT      NOT NULL REFERENCES raw.raw_row(id),
  raw_source_id   INTEGER     NOT NULL REFERENCES raw.raw_source(id),
  act_type        raw.act_type_enum NOT NULL,

  -- Data dell'atto (Decisione D12 — 5 varianti di formato date)
  date_raw        TEXT,                                -- testo originale invariato
  date_iso        DATE,                                -- YYYY-MM-DD se completa, NULL altrimenti
  date_year       SMALLINT,
  date_month      SMALLINT,
  date_day        SMALLINT,
  date_birth      DATE,                                -- data nascita tra parentesi nei battesimi
  date_flags      JSONB,                               -- ["uncertain_day","reconstructed","range",
                                                       --  "date_impossible","date_missing","illegible",
                                                       --  "uncertain","not_in_act"]

  -- Metadati atto
  act_number_raw  TEXT,                                -- numero atto (nei registri civili)
  particulars_raw TEXT,                                -- colonna Particolarità / Annotazioni grezzo

  -- Flag semantici derivati dalla colonna Particolarità
  is_reconstructed     BOOLEAN NOT NULL DEFAULT FALSE, -- deposizione giurata (§9.1)
  has_consanguinity    BOOLEAN NOT NULL DEFAULT FALSE, -- dispensa per consanguineità (§9.9)
  has_legitimation     BOOLEAN NOT NULL DEFAULT FALSE, -- legittimazione figlio (§9.12)
  has_violent_death    BOOLEAN NOT NULL DEFAULT FALSE, -- morte violenta (§9.7)
  cause_of_death_raw   TEXT,                           -- testo causa morte grezzo
  has_latin_text       BOOLEAN NOT NULL DEFAULT FALSE, -- testo in latino (§9.17)

  -- Cross-reference (Decisione D13 — testo in blu)
  has_cross_ref        BOOLEAN NOT NULL DEFAULT FALSE,

  -- Processing
  processed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  processing_notes TEXT,                               -- note del transformer (warning, decisioni manuali)

  CONSTRAINT uq_clean_act_raw_row UNIQUE (raw_row_id)  -- 1:1 con raw_row nel caso standard
);

COMMENT ON TABLE clean.clean_act IS
  'Un atto genealogico normalizzato. Corrisponde a una raw_row, ma il Clean layer può creare atti sintetici da cross-reference.';
COMMENT ON COLUMN clean.clean_act.date_flags IS
  'Array JSON di flag sulla qualità della data. Valori: uncertain_day, reconstructed, range, date_impossible, date_missing, illegible, uncertain, not_in_act.';

-- ──────────────────────────────────────────────────────────────
-- clean_person_mention — ogni persona citata in un atto
--
-- Una persona compare in più atti (come soggetto, genitore,
-- testimone, padrino…). Qui si normalizza ogni singola menzione.
-- Il Gold layer farà entity resolution tra le menzioni.
-- ──────────────────────────────────────────────────────────────
CREATE TYPE clean.role_enum AS ENUM (
  -- Soggetti principali
  'subject',          -- battezzato, cresimato, defunto, sposo/a
  'groom',            -- sposo
  'bride',            -- sposa
  'deceased',         -- defunto
  'baptized',         -- battezzato
  'confirmed',        -- cresimato

  -- Relazioni familiari (atto corrente)
  'father',
  'mother',
  'spouse',           -- "Socio di" nei defunti (§9.4)

  -- Relazioni cerimoniali
  'godfather',        -- padrino
  'godmother',        -- madrina
  'witness',          -- testimone

  -- Relazioni nei processetti (§2.7)
  'deceased_relative',  -- parente defunto nel processetto

  -- Registri non-atto
  'inhabitant',       -- stato di famiglia, catasto
  'tenant',           -- affittuario nel registro fondiario
  'cleric'            -- lista sinodo
);

CREATE TABLE clean.clean_person_mention (
  id              BIGSERIAL   PRIMARY KEY,
  act_id          BIGINT      NOT NULL REFERENCES clean.clean_act(id),

  -- Ruolo nell'atto
  role            clean.role_enum NOT NULL,
  role_detail     TEXT,                                -- es. "avo dello sposo", "cognato" (D16, §9.16)

  -- Nome grezzo (mai NULL se la cella conteneva qualcosa)
  name_raw        TEXT,                                -- cella originale, con "fu", abbreviazioni, ecc.

  -- Nome normalizzato (Contratto Fase 2: almeno uno dei due non nullo, D3)
  name_last       TEXT,                                -- cognome
  name_first      TEXT,                                -- nome/i di battesimo
  name_raw_clean  TEXT,                                -- name_raw dopo rimozione "fu", simboli mancanti

  -- Marcatori decesso (Decisione D10)
  is_deceased     BOOLEAN     NOT NULL DEFAULT FALSE,  -- "fu" pre o post-nome
  fu_position     TEXT,                                -- 'pre' | 'post' | 'both' — posizione del "fu"

  -- Nome di cresima (§9.5)
  confirmation_name TEXT,                              -- "mutato nome X"

  -- Luogo (presente in varianti civili, §2.1, §2.3)
  birthplace_raw  TEXT,
  domicile_raw    TEXT,

  -- Età (Decisione D11 — solo per defunti e stato famiglia)
  age_raw         TEXT,                                -- stringa originale: "8g", "14m", "68"
  age_days        INTEGER,                             -- età convertita in giorni (per confronto)
  age_unit        clean.age_unit_enum,

  -- Flag genitori ignoti / trovatelli (Decisione D21, D36)
  unknown_parent  BOOLEAN     NOT NULL DEFAULT FALSE,  -- Nn, ignoto/a, Padre illegittimo, ecc. (D36)
  unknown_parent_raw TEXT,                             -- valore grezzo prima della normalizzazione
  foundling       BOOLEAN     NOT NULL DEFAULT FALSE,  -- cognome N, Esposito/a, Incognito/a (D21)
  illegitimate    BOOLEAN     NOT NULL DEFAULT FALSE,  -- figlio/figlia naturale (§3.1)

  -- Cross-reference (D13 — testo in blu = dato da altro atto)
  is_cross_ref    BOOLEAN     NOT NULL DEFAULT FALSE,

  -- Illeggibilità / incertezza
  name_illegible  BOOLEAN     NOT NULL DEFAULT FALSE,  -- "-----"
  name_uncertain  BOOLEAN     NOT NULL DEFAULT FALSE,  -- "(?) " dopo il nome

  -- Relazione nel Catasto Onciario / stato famiglia (§2.8, §9.15)
  family_relation TEXT,                                -- "moglie", "figlio", "avo", "servo", ecc.

  -- Legittimazione (§9.12)
  legitimated_child_name TEXT,                         -- nome del figlio legittimato dalla nota

  -- Processetti: relazione multigenerazionale (§9.16)
  processetto_relation TEXT,                           -- "padre dello sposo", "avo della sposa"
  processetto_year SMALLINT,                           -- anno matrimonio di riferimento

  -- Registro fondiario (§2.11)
  land_payment_raw TEXT,                               -- canone "DD:CC"
  land_description TEXT,                               -- descrizione del terreno

  CONSTRAINT chk_name_not_all_null CHECK (
    name_raw IS NOT NULL OR name_first IS NOT NULL OR name_last IS NOT NULL
    OR unknown_parent = TRUE OR name_illegible = TRUE
  )
);

COMMENT ON TABLE clean.clean_person_mention IS
  'Ogni menzione di persona in un atto. Non è la persona in sé (quella è in gold.gold_person), ma l''occorrenza in questo atto specifico.
   Contratto verso Fase 3: name_first OR name_raw deve essere non nullo (salvo unknown_parent=TRUE o name_illegible=TRUE).';
COMMENT ON COLUMN clean.clean_person_mention.is_deceased IS
  'TRUE se il marcatore "fu" era presente (pre o post-nome). Decisione D10.';
COMMENT ON COLUMN clean.clean_person_mention.unknown_parent IS
  'TRUE per qualsiasi variante di genitore ignoto: Nn, ignoto/a, Sconosciuta, Padre illegittimo, ecc. (D36).
   Il valore grezzo è in unknown_parent_raw.';
COMMENT ON COLUMN clean.clean_person_mention.foundling IS
  'TRUE se cognome è "N", "Esposito", "Esposita", "Incognito", "Incognita" (D21).';

-- ──────────────────────────────────────────────────────────────
-- Indici Clean layer
-- ──────────────────────────────────────────────────────────────

-- Navigazione atti → menzioni
CREATE INDEX idx_clean_act_raw_row_id     ON clean.clean_act(raw_row_id);
CREATE INDEX idx_clean_act_raw_source_id  ON clean.clean_act(raw_source_id);
CREATE INDEX idx_clean_act_type           ON clean.clean_act(act_type);
CREATE INDEX idx_clean_act_date_year      ON clean.clean_act(date_year);

CREATE INDEX idx_clean_pm_act_id          ON clean.clean_person_mention(act_id);
CREATE INDEX idx_clean_pm_role            ON clean.clean_person_mention(role);

-- Ricerca per nome (base per entity resolution in Gold)
CREATE INDEX idx_clean_pm_name_last       ON clean.clean_person_mention(name_last);
CREATE INDEX idx_clean_pm_name_first      ON clean.clean_person_mention(name_first);

-- Flag per query di analisi
CREATE INDEX idx_clean_pm_is_deceased     ON clean.clean_person_mention(is_deceased) WHERE is_deceased = TRUE;
CREATE INDEX idx_clean_pm_foundling       ON clean.clean_person_mention(foundling)   WHERE foundling = TRUE;
CREATE INDEX idx_clean_pm_unknown_parent  ON clean.clean_person_mention(unknown_parent) WHERE unknown_parent = TRUE;
CREATE INDEX idx_clean_pm_cross_ref       ON clean.clean_person_mention(is_cross_ref) WHERE is_cross_ref = TRUE;

-- Ricerca full-text sul nome grezzo (utile per fuzzy matching iniziale)
CREATE INDEX idx_clean_pm_name_raw_trgm   ON clean.clean_person_mention
  USING GIN (name_raw gin_trgm_ops);  -- richiede pg_trgm (abilitata sotto)

-- pg_trgm e fuzzystrmatch sono attivate in cima al file
