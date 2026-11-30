-- =============================================================
-- R__populate_geography.sql
-- Migration RIPETIBILE Flyway — eseguita ad ogni flyway migrate.
--
-- Unifica fix_locality_normalized.sql + repopulate_geo_place.sql
-- + update_geo_place_coordinates.sql in un unico script idempotente.
--
-- Problema risolto (D123):
--   Dopo reset_db + ingest, il parser reinserisce i 608 raw_source
--   via ON CONFLICT DO NOTHING. Le migration versionate V010/V011
--   hanno già creato le colonne/tabelle ma i loro UPDATE/INSERT
--   non si rieseguono → municipality_normalized = NULL → geo_place vuota.
--
-- Questa migration ripetibile garantisce che:
--   1. raw_source.municipality_normalized sia sempre popolato
--   2. clean_act.locality_normalized sia sempre aggiornato
--   3. clean.geo_place sia sempre popolata con la gerarchia completa
--   4. clean.geo_place abbia le coordinate lat/lon
--   5. clean.geo_place_alias abbia tutti gli alias
--
-- Tutte le operazioni sono idempotenti (UPDATE/INSERT ON CONFLICT).
-- =============================================================

-- ═══════════════════════════════════════════════════════════════
-- PARTE 1 — Ripopola raw_source.municipality_normalized
-- (replica UPDATE di V010 §2, §2b, §3)
-- ═══════════════════════════════════════════════════════════════

-- 1a. Mappa principale locality_raw → municipality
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
  ('santalessio',    'Sant''Alessio in Aspromonte', NULL, NULL),
  ('santostefano',   'Santo Stefano in Aspromonte', NULL, NULL),
  ('roccaforte',     'Roccaforte del Greco', NULL, NULL)
) AS n(raw, mun, par, mod)
WHERE raw.raw_source.locality_raw = n.raw
  AND raw.raw_source.locality_raw IS NOT NULL;

-- 1b. Correzioni nomi non ovvi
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
  ('montebello',  'Montebello Jonico',            NULL, NULL),
  ('motta',       'Motta San Giovanni',           NULL, NULL)
) AS n(raw, mun, par, mod)
WHERE raw.raw_source.locality_raw = n.raw;

-- 1c. Fallback initcap per non mappati
UPDATE raw.raw_source
SET municipality_normalized = initcap(locality_raw),
    parish_normalized       = NULL,
    municipality_modern     = NULL
WHERE locality_raw IS NOT NULL
  AND municipality_normalized IS NULL;

-- 1d. Propaga in clean_act (idempotente — aggiorna solo NULL)
UPDATE clean.clean_act ca
SET locality_normalized = rs.municipality_normalized,
    parish_normalized   = rs.parish_normalized
FROM raw.raw_source rs
WHERE rs.id = ca.raw_source_id
  AND (ca.locality_normalized IS NULL OR ca.parish_normalized IS NULL);

-- ═══════════════════════════════════════════════════════════════
-- PARTE 2 — Ripopola clean.geo_place + geo_place_alias
-- (idempotente: pulizia + reinserimento ad ogni esecuzione)
-- ═══════════════════════════════════════════════════════════════

-- Pulizia completa e reinserimento deterministico.
-- geo_place non ha UNIQUE constraint su name → possibili duplicati
-- se la migration venisse eseguita più volte senza pulizia.
-- La pulizia prima degli INSERT garantisce idempotenza reale.
DELETE FROM clean.geo_place_alias;
DELETE FROM clean.geo_place WHERE type != 'region';
DELETE FROM clean.geo_place; -- rimuove anche la riga region

-- Riga radice Calabria
INSERT INTO clean.geo_place (name, type, parent_id, notes)
VALUES ('Calabria', 'region', NULL, 'Regione storica e moderna');

-- Variabile locale per l'id Calabria (evita subquery ripetute)
-- Usiamo una CTE per tutti gli INSERT successivi

-- 2a. Comuni autonomi (municipality_modern IS NULL)
WITH calabria AS (SELECT id FROM clean.geo_place WHERE type = 'region' LIMIT 1)
INSERT INTO clean.geo_place (name, type, parent_id, notes)
SELECT DISTINCT rs.municipality_normalized, 'municipality',
  (SELECT id FROM calabria), NULL
FROM raw.raw_source rs
WHERE rs.municipality_normalized IS NOT NULL
  AND rs.municipality_modern IS NULL
  AND rs.municipality_normalized NOT IN (SELECT name FROM clean.geo_place)
ORDER BY rs.municipality_normalized;

-- 2b. Comuni moderni che contengono frazioni
WITH calabria AS (SELECT id FROM clean.geo_place WHERE type = 'region' LIMIT 1)
INSERT INTO clean.geo_place (name, type, parent_id, notes)
SELECT DISTINCT rs.municipality_modern, 'municipality',
  (SELECT id FROM calabria),
  'Comune che ha inglobato frazioni storicamente autonome'
FROM raw.raw_source rs
WHERE rs.municipality_modern IS NOT NULL
  AND rs.municipality_modern NOT IN (SELECT name FROM clean.geo_place)
ORDER BY rs.municipality_modern;

-- 2c. Villaggi/frazioni
INSERT INTO clean.geo_place (name, type, parent_id, notes)
SELECT DISTINCT rs.municipality_normalized, 'village', gp.id,
  'Storicamente autonomo, oggi frazione di ' || rs.municipality_modern
FROM raw.raw_source rs
JOIN clean.geo_place gp ON gp.name = rs.municipality_modern
WHERE rs.municipality_normalized IS NOT NULL
  AND rs.municipality_modern IS NOT NULL
  AND rs.municipality_normalized != rs.municipality_modern
  AND rs.municipality_normalized NOT IN (SELECT name FROM clean.geo_place)
GROUP BY rs.municipality_normalized, rs.municipality_modern, gp.id
ORDER BY rs.municipality_normalized;

-- 2d. Parrocchie
INSERT INTO clean.geo_place (name, type, parent_id, notes)
SELECT DISTINCT rs.parish_normalized, 'parish', gp.id,
  'Parrocchia di ' || rs.municipality_normalized
FROM raw.raw_source rs
JOIN clean.geo_place gp ON gp.name = rs.municipality_normalized
WHERE rs.parish_normalized IS NOT NULL
  AND rs.parish_normalized NOT IN (SELECT name FROM clean.geo_place)
GROUP BY rs.parish_normalized, rs.municipality_normalized, gp.id
ORDER BY rs.parish_normalized;

-- 2e. Alias da locality_raw
INSERT INTO clean.geo_place_alias (alias, place_id, source)
SELECT DISTINCT lower(rs.locality_raw), gp.id, 'V010_map'
FROM raw.raw_source rs
JOIN clean.geo_place gp ON gp.name = rs.municipality_normalized
WHERE rs.locality_raw IS NOT NULL
  AND rs.municipality_normalized IS NOT NULL
ORDER BY lower(rs.locality_raw)
ON CONFLICT (alias) DO NOTHING;

-- 2f. Alias manuali
INSERT INTO clean.geo_place_alias (alias, place_id, source)
SELECT v.alias, gp.id, 'manual'
FROM (VALUES
  ('arasi',              'Arasì'),
  ('arasì',              'Arasì'),
  ('arasi di reggio',    'Arasì'),
  ('s. nicola di arasi', 'Arasì'),
  ('reggio calabria',    'Reggio Calabria'),
  ('reggio di calabria', 'Reggio Calabria'),
  ('reggio',             'Reggio Calabria'),
  ('bagnara',            'Bagnara Calabra'),
  ('melito',             'Melito di Porto Salvo'),
  ('montebello',         'Montebello Jonico'),
  ('campo',              'Campo Calabro'),
  ('bruzzano',           'Bruzzano Zeffirio'),
  ('santostefano',       'Santo Stefano in Aspromonte'),
  ('roccaforte',         'Roccaforte del Greco'),
  ('santalessio',        'Sant''Alessio in Aspromonte'),
  ('motta',               'Motta San Giovanni')
) AS v(alias, place_name)
JOIN clean.geo_place gp ON gp.name = v.place_name
WHERE v.alias NOT IN (SELECT alias FROM clean.geo_place_alias)
ON CONFLICT (alias) DO NOTHING;

-- ═══════════════════════════════════════════════════════════════
-- PARTE 3 — Coordinate geografiche WGS84 (D116)
-- Fonte: AI + verifica manuale 2026-04-05
-- ═══════════════════════════════════════════════════════════════

UPDATE clean.geo_place SET lat = v.lat, lon = v.lon
FROM (VALUES
  -- Comuni autonomi
  ('Africo',                         38.0512, 16.1345),
  ('Agnana Calabra',                  38.3056, 16.2267),
  ('Bagaladi',                        38.0167, 15.8833),
  ('Bagnara Calabra',                 38.2878, 15.8094),
  ('Benestare',                       38.1856, 16.1392),
  ('Bivongi',                         38.4847, 16.4456),
  ('Bova',                            37.9961, 15.9325),
  ('Bovalino',                        38.1517, 16.1722),
  ('Brancaleone',                     37.9678, 16.1000),
  ('Bruzzano Zeffirio',               38.0108, 16.0939),
  ('Calanna',                         38.1828, 15.7228),
  ('Campo Calabro',                   38.2150, 15.6589),
  ('Cardeto',                         38.0864, 15.7936),
  ('Condofuri',                       38.0052, 15.8577),
  ('Fiumara',                         38.2133, 15.6922),
  ('Gerace',                          38.2717, 16.2225),
  ('Laganadi',                        38.1733, 15.7425),
  ('Melito di Porto Salvo',           37.9203, 15.7836),
  ('Montebello Jonico',               37.9833, 15.7583),
  ('Motta San Giovanni',              37.9686, 15.7006),
  ('Ortì',                            38.1530, 15.7250),
  ('Palizzi',                         37.9808, 16.1417),
  ('Pazzano',                         38.4783, 16.4511),
  ('Reggio Calabria',                 38.1147, 15.6500),
  ('Roccaforte del Greco',            38.0372, 15.8992),
  ('Roghudi',                         37.9256, 15.7650),
  ('San Lorenzo',                     37.9056, 15.8322),
  ('San Roberto',                     38.2097, 15.7364),
  ('Sant''Alessio in Aspromonte',     38.1730, 15.7579),
  ('Santo Stefano in Aspromonte',     38.1694, 15.7906),
  ('Scilla',                          38.2539, 15.7136),
  ('Staiti',                          37.9975, 16.0350),
  ('Villa San Giovanni',              38.2197, 15.6411),
  -- Villaggi/frazioni
  ('Amendolea',     37.9486, 15.8619),
  ('Arasì',         38.1539, 15.7422),
  ('Armo',          38.1122, 15.6931),
  ('Cannavò',       38.1114, 15.6942),
  ('Cannitello',    38.2361, 15.6431),
  ('Cataforio',     38.0847, 15.7244),
  ('Catona',        38.1892, 15.6397),
  ('Cerasi',        38.1469, 15.7325),
  ('Chorio',        37.9158, 15.8464),
  ('Diminniti',     38.1167, 15.7053),
  ('Fossato',       37.9914, 15.7811),
  ('Gallicianò',    38.0433, 15.8894),
  ('Gallico',       38.1628, 15.6531),
  ('Gallina',       38.0706, 15.6761),
  ('Mosorrofa',     38.0858, 15.7161),
  ('Motta Sant''Agata', 38.0814, 15.6958),
  ('Motticella',    37.9869, 16.0928),
  ('Nasiti',        38.1236, 15.7106),
  ('Pavigliana',    38.0928, 15.7361),
  ('Pellaro',       38.0308, 15.6469),
  ('Pentidattilo',  37.9886, 15.7417),
  ('Pietra Pennata',37.9747, 16.1386),
  ('Podargoni',     38.1464, 15.7606),
  ('Rosali',        38.1017, 15.7053),
  ('S. Sperato',    38.0944, 15.6792),
  ('Sambatello',    38.1689, 15.6864),
  ('San Pantaleone',37.9142, 15.8428),
  ('Terreti',       38.1292, 15.7361),
  ('Trizzino',      38.1083, 15.7125),
  ('Valanidi',      38.0800, 15.7000)
) AS v(name, lat, lon)
WHERE clean.geo_place.name = v.name;

-- ═══════════════════════════════════════════════════════════════
-- PARTE 4 — Rigenera geo_place_distance (D125, D133)
-- Dopo ogni reset+flyway, geo_place viene ricreata ma
-- geo_place_distance (popolata da V013) rimane vuota.
-- Questa sezione la rigenera idempotente.
-- ═══════════════════════════════════════════════════════════════

DELETE FROM clean.geo_place_distance;

INSERT INTO clean.geo_place_distance (place_a_id, place_b_id, distance_km)
SELECT
  a.id AS place_a_id,
  b.id AS place_b_id,
  clean.haversine_km(a.lat, a.lon, b.lat, b.lon) AS distance_km
FROM clean.geo_place a
JOIN clean.geo_place b ON b.id > a.id
WHERE a.lat IS NOT NULL AND a.lon IS NOT NULL
  AND b.lat IS NOT NULL AND b.lon IS NOT NULL
  AND a.type IN ('municipality','village')
  AND b.type IN ('municipality','village')
ON CONFLICT DO NOTHING;

DO $$
DECLARE v_pairs INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_pairs FROM clean.geo_place_distance;
  RAISE NOTICE 'R__: geo_place_distance rigenerata — % coppie', v_pairs;
END $$;
