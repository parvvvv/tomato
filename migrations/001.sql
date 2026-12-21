CREATE EXTENSION IF NOT EXISTS postgis;
CREATE TABLE IF NOT EXISTS actors (
  id uuid PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  capacity integer CHECK (capacity > 0),
  pickup geography(Point, 4326),
  CHECK ((role = 'rider') = (capacity IS NOT NULL)),
  CHECK ((role = 'restaurant') = (pickup IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS actors_pickup ON actors USING gist (pickup);
