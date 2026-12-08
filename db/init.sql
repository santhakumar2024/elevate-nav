CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgrouting;

CREATE TABLE IF NOT EXISTS nodes (
  id BIGSERIAL PRIMARY KEY,
  osm_id BIGINT,
  layer INT NOT NULL DEFAULT 0,
  elevation_m DOUBLE PRECISION NOT NULL DEFAULT 5.0,
  is_vertical_connector BOOLEAN NOT NULL DEFAULT FALSE,
  landmark VARCHAR(64),
  geom GEOMETRY(Point, 4326) NOT NULL,
  UNIQUE (osm_id, layer)
);
CREATE INDEX IF NOT EXISTS idx_nodes_geom ON nodes USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_nodes_layer ON nodes (layer);
CREATE INDEX IF NOT EXISTS idx_nodes_osm_layer ON nodes (osm_id, layer);

CREATE TABLE IF NOT EXISTS edges_3d (
  id BIGSERIAL PRIMARY KEY,
  osm_way_id BIGINT,
  source BIGINT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  target BIGINT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  name TEXT,
  highway VARCHAR(64),
  category VARCHAR(32) NOT NULL CHECK (
    category IN ('street', 'stairs', 'ramp', 'elevator', 'elevated-path', 'bridge', 'underpass')
  ),
  layer INT NOT NULL DEFAULT 0,
  incline VARCHAR(32),
  length_m DOUBLE PRECISION NOT NULL,
  cost DOUBLE PRECISION NOT NULL,
  reverse_cost DOUBLE PRECISION NOT NULL,
  ele_start_m DOUBLE PRECISION NOT NULL,
  ele_end_m DOUBLE PRECISION NOT NULL,
  landmark VARCHAR(64),
  geom GEOMETRY(LineString, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_3d_geom ON edges_3d USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_edges_3d_source ON edges_3d (source);
CREATE INDEX IF NOT EXISTS idx_edges_3d_target ON edges_3d (target);
CREATE INDEX IF NOT EXISTS idx_edges_3d_category ON edges_3d (category);
CREATE INDEX IF NOT EXISTS idx_edges_3d_layer ON edges_3d (layer);

CREATE TABLE IF NOT EXISTS edges_2d (
  id BIGSERIAL PRIMARY KEY,
  osm_way_id BIGINT,
  source BIGINT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  target BIGINT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  name TEXT,
  highway VARCHAR(64),
  category VARCHAR(32) NOT NULL CHECK (
    category IN ('street', 'stairs', 'ramp', 'elevator', 'elevated-path', 'bridge', 'underpass')
  ),
  layer INT NOT NULL DEFAULT 0,
  incline VARCHAR(32),
  length_m DOUBLE PRECISION NOT NULL,
  cost DOUBLE PRECISION NOT NULL,
  reverse_cost DOUBLE PRECISION NOT NULL,
  ele_start_m DOUBLE PRECISION NOT NULL DEFAULT 5.0,
  ele_end_m DOUBLE PRECISION NOT NULL DEFAULT 5.0,
  is_false_2d_link BOOLEAN NOT NULL DEFAULT FALSE,
  landmark VARCHAR(64),
  geom GEOMETRY(LineString, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_2d_geom ON edges_2d USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_edges_2d_source ON edges_2d (source);
CREATE INDEX IF NOT EXISTS idx_edges_2d_target ON edges_2d (target);
CREATE INDEX IF NOT EXISTS idx_edges_2d_false_link ON edges_2d (is_false_2d_link);
