-- Prepared for an approved deployment only. Do not run against production until the release is scheduled.
CREATE INDEX IF NOT EXISTS idx_orders_business_updated_at
  ON orders (business_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_business_id_id
  ON orders (business_id, id);
CREATE INDEX IF NOT EXISTS idx_orders_business_created_at_datetime
  ON orders (business_id, datetime(created_at));
CREATE INDEX IF NOT EXISTS idx_orders_business_status_expr
  ON orders (business_id, lower(coalesce(status, '')));
CREATE INDEX IF NOT EXISTS idx_orders_business_table_latest
  ON orders (business_id, table_number, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_reservations_business_due
  ON reservations (business_id, status, reservation_date, reservation_time);
CREATE INDEX IF NOT EXISTS idx_reservations_business_table_slot
  ON reservations (business_id, table_number, reservation_date, reservation_time, status);
CREATE INDEX IF NOT EXISTS idx_restaurant_tables_business_table
  ON restaurant_tables (business_id, table_number);
CREATE INDEX IF NOT EXISTS idx_order_activity_business_id_id
  ON order_activity (business_id, id);
CREATE INDEX IF NOT EXISTS idx_kot_business_id_id
  ON kot (business_id, id);
CREATE INDEX IF NOT EXISTS idx_qr_service_requests_business_id_id
  ON qr_service_requests (business_id, id);

CREATE TABLE IF NOT EXISTS dashboard_business_totals (
  business_id INTEGER PRIMARY KEY,
  customer_count INTEGER NOT NULL DEFAULT 0,
  total_orders INTEGER NOT NULL DEFAULT 0,
  total_revenue NUMERIC NOT NULL DEFAULT 0
);

INSERT INTO dashboard_business_totals (business_id, customer_count, total_orders, total_revenue)
SELECT b.id,
  (SELECT COUNT(*) FROM customers c WHERE c.business_id = b.id),
  (SELECT COUNT(*) FROM orders o WHERE o.business_id = b.id),
  (SELECT COALESCE(SUM(o.total), 0) FROM orders o WHERE o.business_id = b.id AND o.status = 'Completed')
FROM businesses b
WHERE 1
ON CONFLICT(business_id) DO UPDATE SET
  customer_count = excluded.customer_count,
  total_orders = excluded.total_orders,
  total_revenue = excluded.total_revenue;

CREATE TRIGGER IF NOT EXISTS dashboard_totals_business_insert
AFTER INSERT ON businesses
BEGIN
  INSERT OR IGNORE INTO dashboard_business_totals (business_id) VALUES (NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS dashboard_totals_customer_insert
AFTER INSERT ON customers
BEGIN
  INSERT INTO dashboard_business_totals (business_id, customer_count)
  VALUES (NEW.business_id, 1)
  ON CONFLICT(business_id) DO UPDATE SET customer_count = customer_count + 1;
END;

CREATE TRIGGER IF NOT EXISTS dashboard_totals_customer_delete
AFTER DELETE ON customers
BEGIN
  UPDATE dashboard_business_totals SET customer_count = MAX(0, customer_count - 1)
  WHERE business_id = OLD.business_id;
END;

CREATE TRIGGER IF NOT EXISTS dashboard_totals_order_insert
AFTER INSERT ON orders
BEGIN
  INSERT INTO dashboard_business_totals (business_id, total_orders, total_revenue)
  VALUES (NEW.business_id, 1, CASE WHEN NEW.status = 'Completed' THEN NEW.total ELSE 0 END)
  ON CONFLICT(business_id) DO UPDATE SET
    total_orders = total_orders + 1,
    total_revenue = total_revenue + CASE WHEN NEW.status = 'Completed' THEN NEW.total ELSE 0 END;
END;

CREATE TRIGGER IF NOT EXISTS dashboard_totals_order_update
AFTER UPDATE OF status, total ON orders
WHEN OLD.status IS NOT NEW.status OR OLD.total IS NOT NEW.total
BEGIN
  UPDATE dashboard_business_totals
  SET total_revenue = MAX(0, total_revenue
    + CASE WHEN NEW.status = 'Completed' THEN NEW.total ELSE 0 END
    - CASE WHEN OLD.status = 'Completed' THEN OLD.total ELSE 0 END)
  WHERE business_id = NEW.business_id;
END;

CREATE TRIGGER IF NOT EXISTS dashboard_totals_order_delete
AFTER DELETE ON orders
BEGIN
  UPDATE dashboard_business_totals
  SET total_orders = MAX(0, total_orders - 1),
      total_revenue = MAX(0, total_revenue - CASE WHEN OLD.status = 'Completed' THEN OLD.total ELSE 0 END)
  WHERE business_id = OLD.business_id;
END;
