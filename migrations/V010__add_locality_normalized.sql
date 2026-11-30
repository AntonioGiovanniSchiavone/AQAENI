-- =============================================================
-- V010__add_locality_normalized.sql
-- Aggiunge colonne di normalizzazione geografica a raw_source
-- e a clean_act (denormalizzazione per efficienza query).
--
-- Tre colonne nuove in raw_source:
--   municipality_normalized  — nome storico del paese/comune
--   parish_normalized        — parrocchia specifica (se distinta)
--   municipality_modern      — comune attuale (se diverso da quello storico)
--
-- Una colonna nuova in clean_act:
--   locality_normalized      — copia denormalizzata di municipality_normalized
--                              per evitare join frequenti
--
-- Decisione: i paesi vengono trattati come entità storiche autonome
-- anche quando oggi sono frazioni di comuni maggiori (es. Gallico,
-- Cataforio, Terreti erano comuni autonomi nel 1600-1800).
-- municipality_modern registra il comune attuale per query geografiche
-- moderne senza alterare il dato storico.
-- =============================================================

-- ── 1. Aggiungi colonne a raw_source ──────────────────────────────────────
ALTER TABLE raw.raw_source
  ADD COLUMN IF NOT EXISTS municipality_normalized TEXT,
  ADD COLUMN IF NOT EXISTS parish_normalized        TEXT,
  ADD COLUMN IF NOT EXISTS municipality_modern      TEXT;

COMMENT ON COLUMN raw.raw_source.municipality_normalized IS
  'Nome storico del paese/comune come entità autonoma al momento della registrazione (1600-1800). '
  'Non coincide necessariamente con il comune attuale — es. Gallico era autonomo, oggi è frazione di Reggio Calabria.';
COMMENT ON COLUMN raw.raw_source.parish_normalized IS
  'Parrocchia specifica normalizzata, quando il filename la distingue dal comune. '
  'NULL se il file si riferisce all''intero comune o la parrocchia non è identificabile.';
COMMENT ON COLUMN raw.raw_source.municipality_modern IS
  'Comune attuale (2024) in cui ricade il territorio. '
  'NULL se coincide con municipality_normalized (comune ancora autonomo). '
  'Utile per query geografiche moderne: "tutti gli atti nell''area di Reggio Calabria".';

-- ── 2. Popola con la mappa di normalizzazione ─────────────────────────────
-- Regola generale: se locality_raw non è in questa mappa,
-- municipality_normalized = initcap(locality_raw), parish_normalized = NULL,
-- municipality_modern = NULL (comune autonomo ancora oggi).

UPDATE raw.raw_source SET
  municipality_normalized = n.mun,
  parish_normalized       = n.par,
  municipality_modern     = n.mod
FROM (VALUES
  -- ── Reggio Calabria centro ──────────────────────────────────────────────
  ('reggio',                    'Reggio Calabria', NULL,                             NULL),
  ('reggioparocchiasconosciuta','Reggio Calabria', NULL,                             NULL),
  ('reggioparscaterina',        'Reggio Calabria', 'S. Caterina',                   NULL),
  ('reggioparselia',            'Reggio Calabria', 'S. Elia',                       NULL),
  ('reggioparsgiorgioextra',    'Reggio Calabria', 'S. Giorgio Extra',              NULL),
  ('reggioparslucia',           'Reggio Calabria', 'S. Lucia',                      NULL),
  ('reggioparsmdelo',           'Reggio Calabria', 'S. Maria de Loreto',            NULL),
  ('reggioparsmdeloreto',       'Reggio Calabria', 'S. Maria di Loreto',            NULL),
  ('reggioparsmloreto',         'Reggio Calabria', 'S. Maria di Loreto',            NULL),
  ('reggioparsmsoccorso',       'Reggio Calabria', 'S. Maria del Soccorso',         NULL),
  ('reggiosfilippoegiacomo',    'Reggio Calabria', 'S. Filippo e Giacomo',          NULL),
  ('reggiosgiuseppe',           'Reggio Calabria', 'S. Giuseppe',                   NULL),
  ('reggiosgregorio',           'Reggio Calabria', 'S. Gregorio',                   NULL),
  ('reggiosmcattolica',         'Reggio Calabria', 'S. Maria Cattolica',            NULL),
  ('reggiosmconsolazione',      'Reggio Calabria', 'S. Maria della Consolazione',   NULL),
  ('reggiosmconsolazioneo',     'Reggio Calabria', 'S. Maria della Consolazione',   NULL),
  ('reggiosmdecandelora',       'Reggio Calabria', 'S. Maria della Candelora',      NULL),
  ('reggiosmitria',             'Reggio Calabria', 'S. Maria Itria',                NULL),
  ('reggiosmriparo',            'Reggio Calabria', 'S. Maria del Riparo',           NULL),
  ('reggiosndevito',            'Reggio Calabria', 'S. Nicola de Vito',             NULL),
  ('reggiosndivito',            'Reggio Calabria', 'S. Nicola de Vito',             NULL),
  ('reggiosnicoladellibianchi', 'Reggio Calabria', 'S. Nicola delli Bianchi',        NULL),
  ('reggiosnicoladeputeo',      'Reggio Calabria', 'S. Nicola del Pozzo',           NULL),
  ('reggiospiritosanto',        'Reggio Calabria', 'Spirito Santo',                 NULL),
  ('reggiossebastiano',         'Reggio Calabria', 'S. Sebastiano',                 NULL),
  ('reggiossilvestro',          'Reggio Calabria', 'S. Silvestro',                  NULL),
  ('reggiomatrimoni',           'Reggio Calabria', NULL,                             NULL),

  -- ── Frazioni/paesi storicamente autonomi, oggi in Reggio Calabria ───────
  ('cataforio',      'Cataforio',    NULL,                'Reggio Calabria'),
  ('catona',         'Catona',       NULL,                'Reggio Calabria'),
  ('catonasdionisio','Catona',       'S. Dionisio',       'Reggio Calabria'),
  ('diminniti',      'Diminniti',    NULL,                'Reggio Calabria'),
  ('fossato',        'Fossato',      NULL,                'Montebello Jonico'),
  ('gallina',        'Gallina',      NULL,                'Reggio Calabria'),
  ('laganadi',       'Laganadi',     NULL,                 NULL),
  ('motticella',     'Motticella',   NULL,                'Bruzzano Zeffirio'),
  ('mosorrofa',      'Mosorrofa',    NULL,                'Reggio Calabria'),
  ('nasiti',         'Nasiti',       NULL,                'Reggio Calabria'),
  ('pavigliana',     'Pavigliana',   NULL,                'Reggio Calabria'),
  ('pellaro',        'Pellaro',      NULL,                'Reggio Calabria'),
  ('pellarosmlume',  'Pellaro',      'S. Maria del Lume', 'Reggio Calabria'),
  ('podargoni',      'Podargoni',    NULL,                'Reggio Calabria'),
  ('rosali',         'Rosali',       NULL,                'Reggio Calabria'),
  ('sambatellosma',  'Sambatello',   'S. Maria Assunta',  'Reggio Calabria'),
  ('sambatellosmg',  'Sambatello',   'S. Giovanni',       'Reggio Calabria'),
  ('ssperato',       'S. Sperato',   NULL,                'Reggio Calabria'),
  ('terreti',        'Terreti',      NULL,                'Reggio Calabria'),
  ('trizzino',       'Trizzino',     NULL,                'Reggio Calabria'),
  ('valanidisup',    'Valanidi',     NULL,                'Reggio Calabria'),
  ('valanidisupi',   'Valanidi',     NULL,                'Reggio Calabria'),
  -- Gallico — frazione di Reggio
  ('gallicosbiagio',          'Gallico', 'S. Biagio', 'Reggio Calabria'),
  ('gallicolistasuppletoria', 'Gallico', NULL,         'Reggio Calabria'),
  -- S. Salvatore: parrocchia SS.Salvatore dentro Sant'Agata
  ('salvatore',  'Motta Sant''Agata', 'SS. Salvatore', 'Reggio Calabria'),  -- par. SS. Salvatore
  -- Cataforio sottocomune di San Salvatore (registri civili + parrocchiali 1810+)
  ('ssalvatore', 'Cataforio',   'SS. Salvatore', 'Reggio Calabria'),

  -- ── Comuni con parrocchie multiple ─────────────────────────────────────
  ('bovalinoparscaterina',     'Bovalino',    'S. Caterina',          NULL),
  ('bovalinoparsnicoladibari', 'Bovalino',    'S. Nicola di Bari',    NULL),
  ('bovaparscaterina',         'Bova',        'S. Caterina',          NULL),
  ('bovaparsconstantino',      'Bova',        'S. Costantino',        NULL),
  ('bovaparsteodoro',          'Bova',        'S. Teodoro',           NULL),
  ('bovaparstrifonio',         'Bova',        'S. Trifonio',          NULL),
  ('calannaarcipretale',       'Calanna',     'Arcipretale',          NULL),
  ('calannamilanese',          'Calanna',     'Milanese',             NULL),
  ('fiumarasmimmacolata',      'Fiumara',     'S. Maria Immacolata',  NULL),
  ('geraceparsgbattista',      'Gerace',      'S. Giovanni Battista', NULL),
  ('montebellodittereale',     'Montebello Jonico', 'Dittereale',     NULL),
  ('mottaarcipretale',         'Motta San Giovanni', 'Arcipretale',   NULL),
  ('mottaditterale',           'Motta San Giovanni', 'Dittereale',   NULL),
  ('mottadittereale',          'Motta San Giovanni', 'Dittereale',   NULL),
  ('pazzanosmassunta',         'Pazzano',     'S. Maria Assunta',     NULL),
  ('sanlorenzoarc',            'San Lorenzo', 'Arcipretale',          NULL),
  ('sanlorenzoarcipretale',    'San Lorenzo', 'Arcipretale',          NULL),
  ('sanlorenzodittereale',     'San Lorenzo', 'Dittereale',           NULL),

  -- ── Frazioni di altri comuni ────────────────────────────────────────────
  ('cannitello',    'Cannitello',    NULL, 'Villa San Giovanni'),
  ('chorio',        'Chorio',        NULL, 'San Lorenzo'),
  ('pietrapennata', 'Pietra Pennata',NULL, 'Palizzi'),
  ('pentidattilo',  'Pentidattilo',  NULL, 'Melito di Porto Salvo'),

  -- ── Comuni con nomi composti da normalizzare ────────────────────────────
  ('sanpantaleone',  'San Pantaleone',  NULL, 'San Lorenzo'),
  ('sanroberto',     'San Roberto',     NULL, NULL),
  ('santagata',      'Motta Sant''Agata', NULL, 'Reggio Calabria'),  -- borgo distrutto terremoto 1783
  ('santalessio',    'Sant''Alessio',   NULL, NULL),
  ('santostefano',   'Santo Stefano in Aspromonte', NULL, NULL),
  ('roccaforte',     'Roccaforte del Greco', NULL,       NULL)

) AS n(raw, mun, par, mod)
WHERE raw.raw_source.locality_raw = n.raw
  AND raw.raw_source.locality_raw IS NOT NULL;

-- ── 2b. Correzioni nomi comuni non ovvi ─────────────────────────────────
UPDATE raw.raw_source SET
  municipality_normalized = n.mun,
  parish_normalized       = n.par,
  municipality_modern     = n.mod
FROM (VALUES
  ('campo',       'Campo Calabro',              NULL, NULL),
  ('agnana',      'Agnana Calabra',              NULL, NULL),
  ('amendolea',   'Amendolea',                   NULL, 'Condofuri'),
  ('arasi',       'Arasì',                       NULL, 'Reggio Calabria'),
  ('armo',        'Armo',                        NULL, 'Reggio Calabria'),
  ('bagnara',     'Bagnara Calabra',              NULL, NULL),
  ('bruzzano',    'Bruzzano Zeffirio',            NULL, NULL),
  ('cannavo',     'Cannavò',                      NULL, 'Reggio Calabria'),
  ('cerasi',      'Cerasi',                       NULL, 'Reggio Calabria'),
  ('galliciano',  'Gallicianò',                   NULL, 'Condofuri'),
  ('melito',      'Melito di Porto Salvo',        NULL, NULL),
  ('montebello',  'Montebello Jonico',            NULL, NULL)
) AS n(raw, mun, par, mod)
WHERE raw.raw_source.locality_raw = n.raw;

-- ── 3. Fallback: tutti i locality_raw non in mappa → initcap ─────────────
UPDATE raw.raw_source
SET municipality_normalized = initcap(locality_raw),
    parish_normalized       = NULL,
    municipality_modern     = NULL
WHERE locality_raw IS NOT NULL
  AND municipality_normalized IS NULL;

-- ── 4. Indici per query geografiche ──────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_raw_source_municipality
  ON raw.raw_source(municipality_normalized);
CREATE INDEX IF NOT EXISTS idx_raw_source_municipality_modern
  ON raw.raw_source(municipality_modern);

-- ── 5. Denormalizza in clean_act ──────────────────────────────────────────
ALTER TABLE clean.clean_act
  ADD COLUMN IF NOT EXISTS locality_normalized TEXT,
  ADD COLUMN IF NOT EXISTS parish_normalized   TEXT;

COMMENT ON COLUMN clean.clean_act.locality_normalized IS
  'Copia denormalizzata di raw_source.municipality_normalized. '
  'Evita il join raw_source → clean_act nelle query più frequenti.';
COMMENT ON COLUMN clean.clean_act.parish_normalized IS
  'Copia denormalizzata di raw_source.parish_normalized.';

UPDATE clean.clean_act ca
SET locality_normalized = rs.municipality_normalized,
    parish_normalized   = rs.parish_normalized
FROM raw.raw_source rs
WHERE rs.id = ca.raw_source_id;

CREATE INDEX IF NOT EXISTS idx_clean_act_locality_normalized
  ON clean.clean_act(locality_normalized);

-- ── 6. Verifica ──────────────────────────────────────────────────────────
DO $$
DECLARE
  v_unmapped INTEGER;
  v_total    INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_total
  FROM raw.raw_source
  WHERE locality_raw IS NOT NULL;

  SELECT COUNT(*) INTO v_unmapped
  FROM raw.raw_source
  WHERE locality_raw IS NOT NULL
    AND municipality_normalized IS NULL;

  IF v_unmapped > 0 THEN
    RAISE WARNING 'V010: % raw_source con locality_raw non mappato su %', v_unmapped, v_total;
  ELSE
    RAISE NOTICE 'V010: OK — tutti % raw_source con locality_raw normalizzati', v_total;
  END IF;
END $$;
