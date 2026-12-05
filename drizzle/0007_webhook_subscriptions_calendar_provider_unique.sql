-- Remove duplicate (calendar_id, provider) rows that would block the unique index.
-- Keeps the most recently created row per (calendar_id, provider) pair; deletes the rest.
-- Safe to run on a clean DB (the DELETE is a no-op when no duplicates exist).
-- created_at is NOT NULL (defaultNow), so DISTINCT ON ... ORDER BY created_at DESC is well-defined (keeps newest row).
DELETE FROM "webhook_subscriptions"
WHERE id NOT IN (
  SELECT DISTINCT ON ("calendar_id", "provider") id
  FROM "webhook_subscriptions"
  ORDER BY "calendar_id", "provider", "created_at" DESC
);
--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_subscriptions_calendar_provider_idx" ON "webhook_subscriptions" USING btree ("calendar_id","provider");
