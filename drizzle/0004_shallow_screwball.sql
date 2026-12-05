DELETE FROM "webhook_subscriptions" WHERE "calendar_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" DROP CONSTRAINT "webhook_subscriptions_account_id_accounts_id_fk";
--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" ALTER COLUMN "calendar_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" DROP COLUMN "account_id";