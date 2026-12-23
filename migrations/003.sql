CREATE TABLE IF NOT EXISTS rider_locations (
  rider_id uuid PRIMARY KEY REFERENCES actors(id),
  position geography(Point,4326) NOT NULL,
  seen_at timestamptz NOT NULL,
  sample_seq bigint
);
CREATE INDEX IF NOT EXISTS rider_geo ON rider_locations USING gist(position);

-- A READY row with no assigned rider is a durable queue entry.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS retry_at timestamptz NOT NULL DEFAULT '-infinity';
CREATE INDEX IF NOT EXISTS dispatch_due ON orders(retry_at, ready_at)
  WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS rider_load ON orders(rider_id)
  WHERE status IN ('READY','PICKED_UP');

CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES actors(id),
  offered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  accepted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_order ON offers(order_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS accepted_order ON offers(order_id) WHERE accepted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS pending_rider ON offers(rider_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS previous_attempts ON offers(order_id, rider_id, offered_at DESC);

CREATE OR REPLACE VIEW occupied_slots AS
  SELECT rider_id FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')
  UNION ALL
  SELECT f.rider_id FROM offers f JOIN orders o ON o.id = f.order_id
  WHERE f.closed_at IS NULL AND f.expires_at > clock_timestamp()
    AND o.status = 'READY' AND o.rider_id IS NULL;

CREATE OR REPLACE FUNCTION rider_load_count(person uuid) RETURNS integer
LANGUAGE sql VOLATILE AS $$
  SELECT count(*)::integer FROM occupied_slots WHERE rider_id = person
$$;

CREATE OR REPLACE FUNCTION dispatch_batch() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  job record;
  candidate record;
  deadline timestamptz;
  processed integer := 0;
BEGIN
  FOR job IN
    SELECT o.id, a.pickup FROM orders o JOIN actors a ON a.id = o.restaurant_id
    WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.retry_at <= statement_timestamp()
    ORDER BY o.retry_at, o.ready_at, o.id LIMIT 16 FOR UPDATE OF o SKIP LOCKED
  LOOP
    processed := processed + 1;
    UPDATE offers SET closed_at = clock_timestamp() WHERE order_id = job.id AND closed_at IS NULL;

    SELECT a.id, a.capacity INTO candidate
    FROM rider_locations l JOIN actors a ON a.id = l.rider_id
    LEFT JOIN (
      SELECT rider_id, count(*) AS used FROM occupied_slots GROUP BY rider_id
    ) load ON load.rider_id = a.id
    WHERE l.seen_at > clock_timestamp() - interval '60 seconds'
      AND ST_DWithin(l.position, job.pickup, 3000)
      AND COALESCE(load.used, 0) < a.capacity
    ORDER BY (SELECT max(offered_at) FROM offers WHERE order_id = job.id AND rider_id = a.id) NULLS FIRST,
             ST_Distance(l.position, job.pickup), a.id
    LIMIT 1 FOR NO KEY UPDATE OF a SKIP LOCKED;

    -- Recount after taking the rider lock, using a fresh database snapshot.
    IF FOUND AND rider_load_count(candidate.id) < candidate.capacity THEN
      deadline := clock_timestamp() + interval '30 seconds';
      INSERT INTO offers(order_id, rider_id, expires_at) VALUES (job.id, candidate.id, deadline);
    ELSE
      deadline := clock_timestamp() + interval '1 second';
    END IF;
    UPDATE orders SET retry_at = deadline WHERE id = job.id;
  END LOOP;
  RETURN processed;
END
$$;

CREATE OR REPLACE FUNCTION accept_offer(person uuid, ticket uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  job orders%ROWTYPE;
  proposal offers%ROWTYPE;
  slots integer;
  accepted_time timestamptz;
BEGIN
  SELECT * INTO job FROM orders WHERE id = (
    SELECT order_id FROM offers WHERE id = ticket AND rider_id = person
  ) FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO proposal FROM offers WHERE id = ticket;
  IF proposal.accepted_at IS NOT NULL THEN RETURN job.id; END IF;
  IF job.status <> 'READY' OR job.rider_id IS NOT NULL OR proposal.closed_at IS NOT NULL THEN
    RETURN NULL;
  END IF;

  SELECT capacity INTO slots FROM actors WHERE id = person FOR NO KEY UPDATE;
  accepted_time := clock_timestamp();
  IF proposal.expires_at <= accepted_time OR rider_load_count(person) > slots OR NOT EXISTS (
    SELECT 1 FROM rider_locations WHERE rider_id = person AND seen_at > accepted_time - interval '60 seconds'
  ) THEN
    UPDATE offers SET closed_at = accepted_time WHERE id = ticket;
    UPDATE orders SET retry_at = accepted_time WHERE id = job.id;
    RETURN NULL;
  END IF;
  UPDATE offers SET accepted_at = accepted_time, closed_at = accepted_time WHERE id = ticket;
  UPDATE orders SET rider_id = person WHERE id = job.id;
  RETURN job.id;
END
$$;
