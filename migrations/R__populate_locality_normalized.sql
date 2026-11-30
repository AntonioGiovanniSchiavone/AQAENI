-- =============================================================
-- R__populate_locality_normalized.sql
-- Migration RIPETIBILE Flyway (prefisso R__).
-- Viene rieseguita ogni volta che il contenuto del file cambia,
-- o quando i dati di raw_source vengono reinseriti dal parser.
--
-- Problema risolto (D123):
--   Dopo reset_db + ingest, il parser reinserisce i 608 raw_source
--   via ON CONFLICT DO NOTHING. V010 ha già creato le colonne ma
--   i suoi UPDATE non si rieseguono automaticamente sui nuovi record
--   → municipality_normalized = NULL → locality_normalized = NULL
--   → resolver non trova menzioni per locality.
--
-- Soluzione: migration ripetibile che Flyway riesegue ad ogni
--   `docker compose up flyway`, garantendo che i dati siano sempre
--   presenti indipendentemente dal ciclo reset+ingest.
--
-- Uso: incluso automaticamente in ogni `cd infra && docker compose up flyway`
-- =============================================================

-- ── Parte 1a: mappa principale locality_raw → municipality ───────────────
UPDATE raw.raw_source SET
  municipality_normalized = n.mun,
  parish_normalized       = n.par,
  municipality_modern     = n.mod
FROM (VALUES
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
  ('reggiosnicoladellibianchi', 'Reggio Calabria', 'S. Nicola delli Bianchi',       NULL),
  ('reggiosnicoladeputeo',      'Reggio Calabria', 'S. Nicola del Pozzo',           NULL),
  ('reggiospiritosanto',        'Reggio Calabria', 'Spirito Santo',                 NULL),
  ('reggiossebastiano',         'Reggio Calabria', 'S. Sebastiano',                 NULL),
  ('reggiossilvestro',          'Reggio Calabria', 'S. Silvestro',                  NULL),
  ('reggiomatrimoni',           'Reggio Calabria', NULL,                             NULL),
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
  ('gallicosbiagio',          'Gallico', 'S. Biagio', 'Reggio Calabria'),
  ('gallicolistasuppletoria', 'Gallico', NULL,         'Reggio Calabria'),
  ('salvatore',  'Motta Sant''Agata', 'SS. Salvatore', 'Reggio Calabria'),
  ('ssalvatore', 'Cataforio',         'SS. Salvatore', 'Reggio Calabria'),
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
  ('mottaditterale',           'Motta San Giovanni', 'Dittereale',    NULL),
  ('mottadittereale',          'Motta San Giovanni', 'Dittereale',    NULL),
  ('pazzanosmassunta',         'Pazzano',     'S. Maria Assunta',     NULL),
  ('sanlorenzoarc',            'San Lorenzo', 'Arcipretale',          NULL),
  ('sanlorenzoarcipretale',    'San Lorenzo', 'Arcipretale',          NULL),
  ('sanlorenzodittereale',     'San Lorenzo', 'Dittereale',           NULL),
  ('cannitello',    'Cannitello',    NULL, 'Villa San Giovanni'),
  ('chorio',        'Chorio',        NULL, 'San Lorenzo'),
  ('pietrapennata', 'Pietra Pennata',NULL, 'Palizzi'),
  ('pentidattilo',  'Pentidattilo',  NULL, 'Melito di Porto Salvo'),
  ('sanpantaleone',  'San Pantaleone',  NULL, 'San Lorenzo'),
  ('sanroberto',     'San Roberto',     NULL, NULL),
  ('santagata',      'Motta Sant''Agata', NULL, 'Reggio Calabria'),
  ('santalessio',    'Sant''Alessio',   NULL, NULL),
  ('santostefano',   'Santo Stefano in Aspromonte', NULL, NULL),
  ('roccaforte',     'Roccaforte del Greco', NULL, NULL)
) AS n(raw, mun, par, mod)
WHERE raw.raw_source.locality_raw = n.raw
  AND raw.raw_source.locality_raw IS NOT NULL;

-- ── Parte 1b: correzioni nomi non ovvi ───────────────────────────────────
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

-- ── Parte 1c: fallback initcap per locality_raw non in mappa ─────────────
UPDATE raw.raw_source
SET municipality_normalized = initcap(locality_raw),
    parish_normalized       = NULL,
    municipality_modern     = NULL
WHERE locality_raw IS NOT NULL
  AND municipality_normalized IS NULL;

-- ── Parte 2: propaga in clean_act (se già popolato dal cleaner) ──────────
-- Questa parte è idempotente: se clean_act è vuoto non fa nulla.
-- Se il cleaner è già girato, aggiorna le righe che hanno ancora NULL.
UPDATE clean.clean_act ca
SET locality_normalized = rs.municipality_normalized,
    parish_normalized   = rs.parish_normalized
FROM raw.raw_source rs
WHERE rs.id = ca.raw_source_id
  AND (ca.locality_normalized IS NULL OR ca.parish_normalized IS NULL);
