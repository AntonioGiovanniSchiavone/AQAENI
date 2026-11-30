-- =============================================================
-- V013__haversine_geo_score.sql
-- Aggiunge la funzione Haversine in PostgreSQL e una vista
-- precomputata delle distanze tra i luoghi del corpus.
--
-- Motivazione (D116):
--   Le coordinate lat/lon sono ora disponibili in clean.geo_place.
--   La distanza Haversine permette un segnale geografico più preciso
--   nel resolver: distingue tra stessa parrocchia, paese vicino,
--   comune distante.
--
-- Componenti:
--   1. Funzione clean.haversine_km(lat1, lon1, lat2, lon2)
--   2. Tabella clean.geo_place_distance — distanze precomputate
--      tra tutte le coppie di luoghi con coordinate
--   3. Indici per lookup O(1) nel resolver
--
-- Decisione: D116
-- Prerequisito: V011 applicata, coordinate popolate
-- =============================================================

-- ── 1. Funzione Haversine ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION clean.haversine_km(
  lat1 DOUBLE PRECISION, lon1 DOUBLE PRECISION,
  lat2 DOUBLE PRECISION, lon2 DOUBLE PRECISION
) RETURNS DOUBLE PRECISION
LANGUAGE plpgsql IMMUTABLE STRICT
AS $$
DECLARE
  r     CONSTANT DOUBLE PRECISION := 6371.0; -- raggio Terra in km
  dlat  DOUBLE PRECISION;
  dlon  DOUBLE PRECISION;
  a     DOUBLE PRECISION;
BEGIN
  dlat := radians(lat2 - lat1);
  dlon := radians(lon2 - lon1);
  a := sin(dlat/2)^2
     + cos(radians(lat1)) * cos(radians(lat2)) * sin(dlon/2)^2;
  RETURN r * 2 * asin(sqrt(a));
END;
$$;

COMMENT ON FUNCTION clean.haversine_km IS
  'Distanza in km tra due punti WGS84 usando la formula Haversine. '
  'IMMUTABLE STRICT — può essere usata in indici e colonne generate.';

-- ── 2. Tabella distanze precomputate ─────────────────────────────────────
-- Precomputa tutte le coppie (place_a, place_b) con entrambe le coordinate.
-- Evita di ricalcolare la distanza ad ogni scoring nel resolver.
-- Simmetrica: inserisce solo place_a_id < place_b_id.

CREATE TABLE IF NOT EXISTS clean.geo_place_distance (
  place_a_id  INTEGER NOT NULL REFERENCES clean.geo_place(id),
  place_b_id  INTEGER NOT NULL REFERENCES clean.geo_place(id),
  distance_km DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (place_a_id, place_b_id),
  CONSTRAINT chk_order CHECK (place_a_id < place_b_id)
);

COMMENT ON TABLE clean.geo_place_distance IS
  'Distanze Haversine precomputate tra tutti i luoghi con coordinate. '
  'Simmetrica: place_a_id < place_b_id. Lookup O(1) nel resolver. '
  'Va rigenerata se si aggiungono coordinate a nuovi luoghi.';

-- Popola con tutte le coppie di luoghi con coordinate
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

CREATE INDEX IF NOT EXISTS idx_gpd_a ON clean.geo_place_distance(place_a_id);
CREATE INDEX IF NOT EXISTS idx_gpd_b ON clean.geo_place_distance(place_b_id);

-- ── 3. Funzione di lookup distanza ────────────────────────────────────────
-- Usata dal resolver: dato due place_id, restituisce la distanza in km.
-- Gestisce la simmetria (a>b oppure a<b) e restituisce NULL se non trovata.

CREATE OR REPLACE FUNCTION clean.get_distance_km(
  id_a INTEGER, id_b INTEGER
) RETURNS DOUBLE PRECISION
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  dist DOUBLE PRECISION;
  lo   INTEGER := LEAST(id_a, id_b);
  hi   INTEGER := GREATEST(id_a, id_b);
BEGIN
  IF lo = hi THEN RETURN 0.0; END IF;
  SELECT distance_km INTO dist
  FROM clean.geo_place_distance
  WHERE place_a_id = lo AND place_b_id = hi;
  RETURN dist; -- NULL se non trovata (coordinate mancanti)
END;
$$;

COMMENT ON FUNCTION clean.get_distance_km IS
  'Lookup O(1) della distanza Haversine tra due geo_place. '
  'Gestisce simmetria automaticamente. Restituisce NULL se mancano coordinate.';

-- ── 4. Verifica ──────────────────────────────────────────────────────────
DO $$
DECLARE
  v_pairs    INTEGER;
  v_test_km  DOUBLE PRECISION;
BEGIN
  SELECT COUNT(*) INTO v_pairs FROM clean.geo_place_distance;
  -- Test: distanza Reggio Calabria ↔ Arasì (attesa ~5-8 km)
  SELECT clean.get_distance_km(
    (SELECT id FROM clean.geo_place WHERE name = 'Reggio Calabria'),
    (SELECT id FROM clean.geo_place WHERE name = 'Arasì')
  ) INTO v_test_km;

  RAISE NOTICE 'V013: % coppie di distanze precomputate', v_pairs;
  RAISE NOTICE 'V013: distanza Reggio Calabria ↔ Arasì = % km', ROUND(v_test_km::numeric, 2);
  IF v_test_km BETWEEN 3 AND 15 THEN
    RAISE NOTICE 'V013: OK — distanza plausibile';
  ELSE
    RAISE WARNING 'V013: distanza anomala — verificare coordinate';
  END IF;
END $$;
