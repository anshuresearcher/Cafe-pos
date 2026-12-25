CREATE TABLE IF NOT EXISTS qr_order_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  business_id INTEGER NOT NULL,
  order_id INTEGER NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  categories_json TEXT NOT NULL DEFAULT '[]',
  follow_up TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (business_id, order_id),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_qr_order_feedback_business_created
  ON qr_order_feedback(business_id, created_at DESC);

CREATE TABLE IF NOT EXISTS qr_order_idempotency (
  business_id INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  order_id INTEGER NOT NULL,
  appended INTEGER NOT NULL DEFAULT 0 CHECK (appended IN (0, 1)),
  ticket_number TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (business_id, request_key),
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE,
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_qr_order_idempotency_created
  ON qr_order_idempotency(created_at);
