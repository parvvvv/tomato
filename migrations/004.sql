CREATE OR REPLACE VIEW order_insights AS
WITH current_eta AS (
  SELECT o.id, o.customer_id, o.status, o.paid_at, o.accepted_at, o.ready_at, o.target_at, o.rider_id,
    l.seen_at,
    CASE WHEN o.status = 'DELIVERED' THEN 0
      WHEN o.status IN ('READY','PICKED_UP') AND l.seen_at > now() - interval '60 seconds'
      THEN (SELECT eta_seconds FROM route_plan(o.rider_id, o.id, false))
    END AS eta_seconds
  FROM orders o LEFT JOIN rider_locations l ON l.rider_id = o.rider_id
)
SELECT *,
  CASE
    WHEN status IN ('DELIVERED','CANCELLED') THEN NULL
    WHEN status = 'PLACED' THEN CASE WHEN paid_at IS NULL THEN 'awaiting_payment' ELSE 'awaiting_restaurant' END
    WHEN status = 'ACCEPTED' THEN CASE WHEN accepted_at + interval '20 minutes' < now()
      THEN 'preparation_over_target' ELSE 'preparing' END
    WHEN rider_id IS NULL THEN 'awaiting_rider'
    WHEN seen_at IS NULL OR seen_at <= now() - interval '60 seconds' THEN 'rider_location_stale'
    WHEN now() + eta_seconds * interval '1 second' > target_at THEN 'route_over_estimate'
    ELSE 'unknown'
  END AS delay_reason,
  CASE
    WHEN status IN ('DELIVERED','CANCELLED') THEN NULL
    WHEN status = 'ACCEPTED' AND accepted_at + interval '20 minutes' < now() THEN 'overdue'
    WHEN target_at < now() THEN 'overdue'
    WHEN eta_seconds IS NULL OR target_at IS NULL THEN 'unknown'
    WHEN now() + eta_seconds * interval '1 second' > target_at THEN 'at_risk'
    ELSE 'on_time'
  END AS delay_risk
FROM current_eta;
