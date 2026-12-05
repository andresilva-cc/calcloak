ALTER TABLE "calendars" ADD COLUMN "deleted_at" text;--> statement-breakpoint
ALTER TABLE "calendars" ADD COLUMN "poll_page_token" text;--> statement-breakpoint
ALTER TABLE "calendars" ADD COLUMN "consecutive_list_failures" integer DEFAULT 0;