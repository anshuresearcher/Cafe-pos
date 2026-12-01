-- Run only after reverting Worker code that reads dashboard_business_totals.
-- This removes only indexes, triggers, and the summary table from migration 0005.
DROP TRIGGER IF EXISTS dashboard_totals_order_delete;
DROP TRIGGER IF EXISTS dashboard_totals_order_update;
DROP TRIGGER IF EXISTS dashboard_totals_order_insert;
DROP TRIGGER IF EXISTS dashboard_totals_customer_delete;
DROP TRIGGER IF EXISTS dashboard_totals_customer_insert;
DROP TRIGGER IF EXISTS dashboard_totals_business_insert;

DROP INDEX IF EXISTS idx_qr_service_requests_business_id_id;
DROP INDEX IF EXISTS idx_kot_business_id_id;
DROP INDEX IF EXISTS idx_order_activity_business_id_id;
DROP INDEX IF EXISTS idx_restaurant_tables_business_table;
DROP INDEX IF EXISTS idx_reservations_business_table_slot;
DROP INDEX IF EXISTS idx_reservations_business_due;
DROP INDEX IF EXISTS idx_orders_business_table_latest;
DROP INDEX IF EXISTS idx_orders_business_status_expr;
DROP INDEX IF EXISTS idx_orders_business_created_at_datetime;
DROP INDEX IF EXISTS idx_orders_business_id_id;
DROP INDEX IF EXISTS idx_orders_business_updated_at;

DROP TABLE IF EXISTS dashboard_business_totals;
