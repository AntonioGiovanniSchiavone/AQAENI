-- =============================================================
-- V011__create_geo_place.sql
-- Layer geografico esplicito con gerarchia dei luoghi.
--
-- Motivazione (D120):
--   Il resolver v1 usava locality_raw (stringa grezza) come segnale
--   geografico — confrontava 'arasi' con 'reggiosfilippoegiacomo'
--   e non riconosceva che Arasì è frazione di Reggio Calabria.
--   Il resolver v2 usa locality_normalized (da V010) ma ha ancora
--   bisogno di una gerarchia esplicita per il livello comunale.
--
--   Questa migration crea:
--   1. geo_place — tabella normalizzata con gerarchia e coordinate
--   2. geo_place_alias — mapping varianti testuali → geo_place.id
--   3. Popola entrambe dalla mappa già presente in V010
--
-- Decisioni: D120 (geo_place), D121 (segnale nel resolver v2)
-- Prerequisito: V010 già applicata (municipality_normalized popolata)
-- =============================================================

-- ── 1. Tabella geo_place ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS clean.geo_place (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,                    -- nome normalizzato (storico)
  type       TEXT NOT NULL                     -- 'parish' | 'village' | 'town' | 'municipality' | 'region'
             CHECK (type IN ('parish','village','town','municipality','region')),
  parent_id  INTEGER REFERENCES clean.geo_place(id),
  lat        DOUBLE PRECISION,                 -- coordinata WGS84 (Future Work D116)
  lon        DOUBLE PRECISION,
  notes      TEXT                              -- note storiche (es. "Comune autonomo fino al 1928")
);

COMMENT ON TABLE clean.geo_place IS
  'Tabella normalizzata dei luoghi storici del corpus AQAENI. '
  'Gerarchia: parish → village → town → municipality → region. '
  'Coordinate da aggiungere in futuro (D116) — attualmente NULL. '
  'Popolata da V010 (municipality_normalized + municipality_modern).';

CREATE INDEX IF NOT EXISTS idx_geo_place_name   ON clean.geo_place(name);
CREATE INDEX IF NOT EXISTS idx_geo_place_parent ON clean.geo_place(parent_id);

-- ── 2. Tabella geo_place_alias ────────────────────────────────────────────
-- Mappa varianti testuali (raw, con accenti mancanti, abbreviazioni) → place_id
-- Usata dal cleaner per la place resolution futura (D120 Livello B)
CREATE TABLE IF NOT EXISTS clean.geo_place_alias (
  alias      TEXT PRIMARY KEY,                 -- variante testuale (lowercase, normalizzata)
  place_id   INTEGER NOT NULL REFERENCES clean.geo_place(id),
  source     TEXT NOT NULL DEFAULT 'V011'      -- 'V010_map' | 'manual' | 'inferred'
);

COMMENT ON TABLE clean.geo_place_alias IS
  'Mapping alias testuali → geo_place.id. '
  'Gestisce varianti ortografiche: arasi, arasì, arasi di reggio, s. nicola di arasi. '
  'Usata per la place resolution nel cleaner (D120 Livello B, Future Work).';

CREATE INDEX IF NOT EXISTS idx_geo_place_alias_place ON clean.geo_place_alias(place_id);

-- ── 3. Popola geo_place dalla mappa V010 ──────────────────────────────────
-- Struttura: prima i comuni (municipality), poi i capoluoghi (town),
-- poi i villaggi/frazioni (village), poi le parrocchie (parish)

-- ── 3a. Regione (nodo radice per aggregazioni future) ─────────────────────
INSERT INTO clean.geo_place (name, type, parent_id, notes) VALUES
  ('Calabria', 'region', NULL, 'Regione storica e moderna');

-- ── 3b. Comuni autonomi principali (municipality) ─────────────────────────
-- Questi hanno municipality_modern = NULL in V010 (ancora autonomi oggi)
INSERT INTO clean.geo_place (name, type, parent_id, notes)
SELECT DISTINCT municipality_normalized, 'municipality',
  (SELECT id FROM clean.geo_place WHERE name = 'Calabria'),
  NULL
FROM raw.raw_source
WHERE municipality_normalized IS NOT NULL
  AND municipality_modern IS NULL
  AND municipality_normalized NOT IN (SELECT name FROM clean.geo_place)
ORDER BY municipality_normalized;

-- ── 3c. Comuni moderni che contengono frazioni (municipality) ─────────────
-- Es. 'Reggio Calabria', 'Condofuri', 'Melito di Porto Salvo' ecc.
INSERT INTO clean.geo_place (name, type, parent_id, notes)
SELECT DISTINCT municipality_modern, 'municipality',
  (SELECT id FROM clean.geo_place WHERE name = 'Calabria'),
  'Comune che ha inglobato frazioni storicamente autonome'
FROM raw.raw_source
WHERE municipality_modern IS NOT NULL
  AND municipality_modern NOT IN (SELECT name FROM clean.geo_place)
ORDER BY municipality_modern;

-- ── 3d. Villaggi/frazioni storicamente autonomi (village) ─────────────────
-- Questi hanno municipality_modern != NULL in V010
INSERT INTO clean.geo_place (name, type, parent_id, notes)
SELECT DISTINCT
  rs.municipality_normalized,
  'village',
  gp.id,
  'Storicamente autonomo, oggi frazione di ' || rs.municipality_modern
FROM raw.raw_source rs
JOIN clean.geo_place gp ON gp.name = rs.municipality_modern
WHERE rs.municipality_normalized IS NOT NULL
  AND rs.municipality_modern IS NOT NULL
  AND rs.municipality_normalized != rs.municipality_modern
  AND rs.municipality_normalized NOT IN (SELECT name FROM clean.geo_place)
GROUP BY rs.municipality_normalized, rs.municipality_modern, gp.id
ORDER BY rs.municipality_normalized;

-- ── 3e. Parrocchie (parish) ───────────────────────────────────────────────
-- Parrocchie distinte: hanno parish_normalized != NULL
INSERT INTO clean.geo_place (name, type, parent_id, notes)
SELECT DISTINCT
  rs.parish_normalized,
  'parish',
  gp.id,
  'Parrocchia di ' || rs.municipality_normalized
FROM raw.raw_source rs
JOIN clean.geo_place gp ON gp.name = rs.municipality_normalized
WHERE rs.parish_normalized IS NOT NULL
  AND rs.parish_normalized NOT IN (SELECT name FROM clean.geo_place)
GROUP BY rs.parish_normalized, rs.municipality_normalized, gp.id
ORDER BY rs.parish_normalized;

-- ── 4. Popola geo_place_alias ─────────────────────────────────────────────
-- Alias per municipality_normalized → geo_place corrispondente
INSERT INTO clean.geo_place_alias (alias, place_id, source)
SELECT DISTINCT
  lower(rs.locality_raw),
  gp.id,
  'V010_map'
FROM raw.raw_source rs
JOIN clean.geo_place gp ON gp.name = rs.municipality_normalized
WHERE rs.locality_raw IS NOT NULL
  AND rs.municipality_normalized IS NOT NULL
  AND lower(rs.locality_raw) NOT IN (SELECT alias FROM clean.geo_place_alias)
ORDER BY lower(rs.locality_raw);

-- Alias aggiuntivi manuali per varianti non coperte da locality_raw
INSERT INTO clean.geo_place_alias (alias, place_id, source)
SELECT alias, gp.id, 'manual'
FROM (VALUES
  -- Arasì — varianti ortografiche storiche
  ('arasi',              'Arasì'),
  ('arasì',              'Arasì'),
  ('arasi di reggio',    'Arasì'),
  ('s. nicola di arasi', 'Arasì'),
  -- Reggio Calabria — varianti
  ('reggio calabria',    'Reggio Calabria'),
  ('reggio di calabria', 'Reggio Calabria'),
  ('reggio',             'Reggio Calabria'),
  -- Altre varianti comuni
  ('bagnara',            'Bagnara Calabra'),
  ('melito',             'Melito di Porto Salvo'),
  ('montebello',         'Montebello Jonico'),
  ('campo',              'Campo Calabro'),
  ('bruzzano',           'Bruzzano Zeffirio'),
  ('santostefano',       'Santo Stefano in Aspromonte'),
  ('roccaforte',         'Roccaforte del Greco')
) AS v(alias, place_name)
JOIN clean.geo_place gp ON gp.name = v.place_name
WHERE v.alias NOT IN (SELECT alias FROM clean.geo_place_alias)
ON CONFLICT (alias) DO NOTHING;

-- ── 5. Indice per la gerarchia (query parent comune) ─────────────────────
-- Verifica struttura gerarchia: ogni village deve avere un parent municipality
CREATE INDEX IF NOT EXISTS idx_geo_place_type ON clean.geo_place(type);

-- ── 6. Verifica ───────────────────────────────────────────────────────────
DO $$
DECLARE
  v_places    INTEGER;
  v_aliases   INTEGER;
  v_villages  INTEGER;
  v_parishes  INTEGER;
  v_orphans   INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_places  FROM clean.geo_place;
  SELECT COUNT(*) INTO v_aliases FROM clean.geo_place_alias;
  SELECT COUNT(*) INTO v_villages FROM clean.geo_place WHERE type = 'village';
  SELECT COUNT(*) INTO v_parishes FROM clean.geo_place WHERE type = 'parish';
  SELECT COUNT(*) INTO v_orphans
    FROM clean.geo_place
    WHERE parent_id IS NULL AND type != 'region';

  RAISE NOTICE 'V011: geo_place popolata — % luoghi totali (% villaggi, % parrocchie)',
    v_places, v_villages, v_parishes;
  RAISE NOTICE 'V011: geo_place_alias — % alias', v_aliases;
  IF v_orphans > 0 THEN
    RAISE WARNING 'V011: % luoghi senza parent (esclusa regione) — verificare', v_orphans;
  ELSE
    RAISE NOTICE 'V011: OK — tutti i luoghi hanno un parent';
  END IF;
END $$;
