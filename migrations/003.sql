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
  SELECT rider_id, id AS order_id, true AS assigned FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')
  UNION ALL
  SELECT f.rider_id, f.order_id, false FROM offers f JOIN orders o ON o.id = f.order_id
  WHERE f.closed_at IS NULL AND f.expires_at > clock_timestamp()
    AND o.status = 'READY' AND o.rider_id IS NULL;

CREATE OR REPLACE FUNCTION rider_load_count(person uuid) RETURNS integer
LANGUAGE sql VOLATILE AS $$
  SELECT count(*)::integer FROM occupied_slots WHERE rider_id = person
$$;

-- Approximate street distance as 1.25 times straight-line distance at 25 km/h plus 30 seconds per stop.
CREATE OR REPLACE FUNCTION travel_seconds(a geography, b geography) RETURNS integer
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT ceil(ST_Distance(a,b) * 1.25 * 3.6 / 25)::integer + 30
$$;

-- Stop numbers 1 and 2 are pickups, 3 and 4 are their deliveries.
CREATE OR REPLACE FUNCTION route_plan(person uuid, target uuid, include_pending boolean)
RETURNS TABLE(eta_seconds integer, extra_seconds integer, stops jsonb)
LANGUAGE plpgsql AS $$
DECLARE
  origin geography;
  job record;
  ids uuid[];
  points geography[];
  solo integer[];
  i integer := 0;
  paths integer[][];
  path integer[];
  step integer;
  previous geography;
  elapsed integer;
  arrivals integer[];
  detour integer;
  best_time integer;
  trip jsonb;
BEGIN
  SELECT position INTO origin FROM rider_locations WHERE rider_id = person;
  IF origin IS NULL THEN RETURN; END IF;
  FOR job IN
    SELECT o.id, o.status, a.pickup, o.delivery
    FROM orders o JOIN actors a ON a.id = o.restaurant_id
    WHERE o.id = target OR o.id IN (
      SELECT order_id FROM occupied_slots WHERE rider_id = person AND (include_pending OR assigned)
    )
    ORDER BY o.id
  LOOP
    i := i + 1;
    IF i > 2 THEN RETURN; END IF;
    ids[i] := job.id;
    points[i+2] := ST_MakePoint((job.delivery->>'lng')::float8, (job.delivery->>'lat')::float8)::geography;
    IF points[i+2] IS NULL THEN RETURN; END IF;
    IF job.status = 'PICKED_UP' THEN
      solo[i] := travel_seconds(origin, points[i+2]);
    ELSE
      points[i] := job.pickup;
      solo[i] := travel_seconds(origin, job.pickup) + travel_seconds(job.pickup, points[i+2]);
    END IF;
  END LOOP;

  IF i = 1 THEN
    paths := ARRAY[[1,3]];
  ELSE
    paths := ARRAY[[1,2,3,4],[1,2,4,3],[2,1,3,4],[2,1,4,3],[1,3,2,4],[2,4,1,3]];
  END IF;
  FOREACH path SLICE 1 IN ARRAY paths LOOP
    previous := origin;
    elapsed := 0;
    trip := '[]';
    FOREACH step IN ARRAY path LOOP
      IF points[step] IS NULL THEN CONTINUE; END IF;
      elapsed := elapsed + travel_seconds(previous, points[step]);
      previous := points[step];
      IF step > 2 THEN arrivals[step-2] := elapsed; END IF;
      trip := trip || jsonb_build_object('order_id', ids[1 + (step-1)%2],
        'action', CASE WHEN step <= 2 THEN 'pickup' ELSE 'deliver' END, 'seconds', elapsed);
    END LOOP;
    detour := greatest(0, arrivals[1]-solo[1], arrivals[2]-solo[2]);
    -- Prefer feasible routes, then earliest completion. Keep an estimate if conditions later worsen.
    IF best_time IS NULL OR (detour <= 300, -elapsed, -detour) > (extra_seconds <= 300, -best_time, -extra_seconds) THEN
      best_time := elapsed;
      eta_seconds := arrivals[array_position(ids, target)];
      extra_seconds := detour;
      stops := trip;
    END IF;
  END LOOP;
  RETURN NEXT;
END
$$;

-- A first estimate is a stable reference for later route updates.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS accepted_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS target_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS last_dispatch_miss_at timestamptz;
ALTER TABLE offers ADD COLUMN IF NOT EXISTS radius_m integer;
ALTER TABLE offers ADD COLUMN IF NOT EXISTS distance_m integer;
ALTER TABLE offers ADD COLUMN IF NOT EXISTS nearer_riders jsonb;
CREATE INDEX IF NOT EXISTS recent_offers ON offers(offered_at DESC);

CREATE OR REPLACE FUNCTION dispatch_batch() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  job record;
  candidate record;
  deadline timestamptz;
  processed integer := 0;
  backlog integer;
  free_slots integer;
  radius integer;
  skipped jsonb;
BEGIN
  FOR job IN
    SELECT o.id, a.pickup, o.ready_at FROM orders o JOIN actors a ON a.id = o.restaurant_id
    WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.retry_at <= statement_timestamp()
    ORDER BY o.ready_at, o.retry_at, o.id LIMIT 16 FOR UPDATE OF o SKIP LOCKED
  LOOP
    processed := processed + 1;
    UPDATE offers SET closed_at = clock_timestamp() WHERE order_id = job.id AND closed_at IS NULL;

    SELECT count(*) INTO backlog
    FROM orders waiting JOIN actors kitchen ON kitchen.id = waiting.restaurant_id
    WHERE waiting.status = 'READY' AND waiting.rider_id IS NULL
      AND waiting.retry_at <= statement_timestamp() AND ST_DWithin(kitchen.pickup, job.pickup, 3000);
    SELECT COALESCE(sum(least(a.capacity, 2) - COALESCE(load.used, 0)), 0) INTO free_slots
    FROM rider_locations l JOIN actors a ON a.id = l.rider_id
    LEFT JOIN (SELECT rider_id, count(*) AS used FROM occupied_slots GROUP BY rider_id) load
      ON load.rider_id = a.id
    WHERE l.seen_at > now() - interval '60 seconds' AND ST_DWithin(l.position, job.pickup, 3000);
    radius := CASE
      WHEN backlog >= free_slots + 8 OR job.ready_at <= now() - interval '15 seconds' THEN 8000
      WHEN backlog >= free_slots + 3 OR job.ready_at <= now() - interval '5 seconds' THEN 5000
      ELSE 3000 END;

    SELECT a.id, a.capacity, ST_Distance(l.position, job.pickup) AS distance_m INTO candidate
    FROM rider_locations l JOIN actors a ON a.id = l.rider_id
    LEFT JOIN (
      SELECT rider_id, count(*) AS used FROM occupied_slots GROUP BY rider_id
    ) load ON load.rider_id = a.id
    WHERE l.seen_at > clock_timestamp() - interval '60 seconds'
      AND ST_DWithin(l.position, job.pickup, radius)
      AND COALESCE(load.used, 0) < least(a.capacity, 2)
      AND CASE WHEN load.used IS NULL THEN true
        ELSE (SELECT extra_seconds <= 300 FROM route_plan(a.id, job.id, true)) END
    ORDER BY (SELECT max(offered_at) FROM offers WHERE order_id = job.id AND rider_id = a.id) NULLS FIRST,
             ST_Distance(l.position, job.pickup), a.id
    LIMIT 1 FOR NO KEY UPDATE OF a SKIP LOCKED;

    -- Recount after taking the rider lock, using a fresh database snapshot.
    IF FOUND AND rider_load_count(candidate.id) < least(candidate.capacity, 2)
       AND EXISTS (SELECT 1 FROM route_plan(candidate.id, job.id, true) WHERE extra_seconds <= 300) THEN
      deadline := clock_timestamp() + interval '30 seconds';
      -- Record observed exclusions for a bounded sample of closer riders.
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object('rider_id', closer.id, 'distance_m', round(closer.metres),
          'observed_reason', CASE
            WHEN closer.seen_at <= clock_timestamp() - interval '60 seconds' THEN 'offline'
            WHEN slots.used >= least(closer.capacity, 2) THEN 'full'
            WHEN slots.used > 0 AND NOT EXISTS (
              SELECT 1 FROM route_plan(closer.id, job.id, true) WHERE extra_seconds <= 300
            ) THEN 'route_incompatible'
            WHEN EXISTS (SELECT 1 FROM offers WHERE order_id = job.id AND rider_id = closer.id)
              THEN 'previously_offered'
            ELSE 'eligible_or_changed'
          END) ORDER BY closer.metres, closer.id
      ), '[]') INTO skipped
      FROM (
        SELECT a.id, a.capacity, l.seen_at, ST_Distance(l.position, job.pickup) AS metres
        FROM rider_locations l JOIN actors a ON a.id = l.rider_id
        WHERE a.id <> candidate.id AND ST_DWithin(l.position, job.pickup, candidate.distance_m)
        ORDER BY metres, a.id LIMIT 5
      ) closer
      CROSS JOIN LATERAL (SELECT rider_load_count(closer.id) AS used) slots;
      INSERT INTO offers(order_id, rider_id, expires_at, radius_m, distance_m, nearer_riders)
      VALUES (job.id, candidate.id, deadline, radius, round(candidate.distance_m)::int, skipped);
    ELSE
      deadline := clock_timestamp() + interval '1 second';
      UPDATE orders SET last_dispatch_miss_at = clock_timestamp() WHERE id = job.id;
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
  ) OR NOT EXISTS (
    SELECT 1 FROM route_plan(person, job.id, true) WHERE extra_seconds <= 300
  ) THEN
    UPDATE offers SET closed_at = accepted_time WHERE id = ticket;
    UPDATE orders SET retry_at = accepted_time WHERE id = job.id;
    RETURN NULL;
  END IF;
  UPDATE orders SET rider_id = person,
    target_at = accepted_time + (
      SELECT eta_seconds * interval '1 second' + interval '2 minutes'
      FROM route_plan(person, job.id, true)
    )
  WHERE id = job.id;
  UPDATE offers SET accepted_at = accepted_time, closed_at = accepted_time WHERE id = ticket;
  RETURN job.id;
END
$$;
