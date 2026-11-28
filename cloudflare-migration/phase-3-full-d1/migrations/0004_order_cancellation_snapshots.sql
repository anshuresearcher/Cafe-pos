CREATE TABLE IF NOT EXISTS order_cancellation_snapshots (
  id INTEGER PRIMARY KEY,
  business_id INTEGER NOT NULL,
  order_id INTEGER NOT NULL,
  previous_status TEXT NOT NULL,
  kot_snapshot TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  restored_at TEXT,
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_order_cancellation_snapshots_active
  ON order_cancellation_snapshots(business_id, order_id, id DESC)
  WHERE restored_at IS NULL;
