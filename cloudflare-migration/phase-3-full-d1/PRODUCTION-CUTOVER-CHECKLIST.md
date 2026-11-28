# D1 production readiness and cutover checklist

This checklist is for the planned after-hours migration. The cafe's current POS stays on PostgreSQL until the final application switch. Do not use a stale snapshot for the production import.

## Safe work completed before the cutover

- The isolated `cafe-pos-full-prod` D1 database exists and has migrations `0001` through `0004` applied. It has not received the business data snapshot yet.
- `wrangler.production.jsonc` points to that database, restricts imported business access to IDs `1,18`, and has order, payment, QR order, and public registration write gates off.
- The production candidate binds the already-created `cafe-menu-items`, `cafe-category-images`, and `cafe-logos` buckets separately.
- The D1 POS bridge now has local support for signed manual discount/charge override capabilities. This change has not been deployed or validated in Preview.

## Before taking the final source snapshot

1. Wait until the cafe has stopped taking orders and payments for the day.
2. Rotate the PostgreSQL database role password that was exposed in the earlier setup chat. Update the live POS's PostgreSQL secret and confirm its service remains healthy before using the new credential for a dump. Do not paste credentials into chat or commit them.
3. Create a fresh plain SQL dump of the public schema from the PostgreSQL source. Keep it and generated SQL private; the dump contains customer and authentication-related data.
4. Generate a business-scoped data-only snapshot using `scripts/pgdump-public-to-d1.js` with `--business-ids 1,18 --data-only`.
5. Inspect the generated manifest before import. `selectedBusinessIds` must be exactly `[1,18]`; the `businesses` table must contain exactly those IDs, and no other positive business ID may appear in `businessIds`.

## Import and verify the isolated production D1 database

1. Import the generated scoped snapshot into `cafe-pos-full-prod` with Wrangler's remote D1 execute command. Do not import the older six-business snapshot.
2. Check `SELECT id, business_name FROM businesses ORDER BY id;` and confirm the only rows are 1 and 18.
3. Compare business-scoped row counts from D1 with the generated manifest. Inspect representative settings, menu, table, user, order, order-item, payment, KOT, invoice, and QR menu settings records for both businesses.
4. Confirm `PRAGMA foreign_key_check;` returns no rows and verify sequence counters exceed the largest imported order/invoice numbers.
5. Keep the POS on PostgreSQL while these checks are performed. The snapshot is point-in-time and will not include any later changes.

## Worker and application switch

1. The production Worker is deployed with its write gates off. Its `/health` endpoint reports production mode and the order coordinator is configured. Before routing POS traffic, set a bridge secret on this Worker and the matching Vercel Production secret without displaying either value.
2. Finish Preview validation against staging data for sign-in, staff/access, menus and images, QR order submission/acceptance/add-item notifications, KOT, bill preview/printing, full/partial/split/non-chargeable settlement, void/cancel, reports, and manual discount/charge permissions. Include error recovery and simultaneous POS writes.
3. Review every protected workflow for HTTP 501 and for any accidental PostgreSQL fallback. Current QR guest flows intentionally do not use phone OTP in the D1 implementation; decide and validate that behavior before cutover.
4. At the approved quiet window, enable the production Worker write gates and point the Vercel Production bridge URL and business allowlist at the production Worker. Keep the allowlist at `1,18`. Redeploy the app and perform one small order, KOT, payment, bill, and QR smoke check.
5. Monitor orders, payments, KOT notifications, Worker errors, and Vercel runtime logs. If any check fails, switch the Vercel bridge flag off to return business traffic to the existing PostgreSQL path. Do not try to merge writes from both databases automatically; reconcile any D1 writes made after cutover before retrying.

## Current blockers

- No fresh final snapshot has been generated or imported; the production D1 database is schema-only.
- The database role password still needs to be rotated before source export.
- The current Vercel CLI login has expired, so Production/Preview env state cannot yet be read or changed from this machine. Reauthenticate before performing the Vercel cutover.
- The local manual override change, production bucket routing, and final production Worker config have not been tested or deployed.
- Some protected APIs still return HTTP 501. Run the Preview workflow audit above and resolve each required route before switching production traffic.
- QR phone OTP/session endpoints are not part of the current D1 guest flow; confirm whether that product behavior is acceptable or port those flows before cutover.
