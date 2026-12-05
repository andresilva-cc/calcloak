CREATE TABLE "accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"email" text NOT NULL,
	"access_token" text NOT NULL,
	"refresh_token" text NOT NULL,
	"token_expiry" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "calendars" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"access_role" text,
	"sync_token" text,
	"last_synced_at" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_links" (
	"id" text PRIMARY KEY NOT NULL,
	"sync_mapping_id" text NOT NULL,
	"source_event_id" text NOT NULL,
	"destination_event_id" text NOT NULL,
	"source_start" text NOT NULL,
	"source_end" text NOT NULL,
	"source_status" text NOT NULL,
	"recurring_event_id" text,
	"direction" text DEFAULT 'forward' NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invite_codes" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"max_uses" integer DEFAULT 1 NOT NULL,
	"current_uses" integer DEFAULT 0 NOT NULL,
	"created_at" text NOT NULL,
	"expires_at" text,
	CONSTRAINT "invite_codes_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"action_label" text,
	"action_url" text,
	"read_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"expires_at" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_history" (
	"id" text PRIMARY KEY NOT NULL,
	"sync_mapping_id" text NOT NULL,
	"direction" text NOT NULL,
	"trigger" text NOT NULL,
	"events_processed" integer DEFAULT 0 NOT NULL,
	"events_created" integer DEFAULT 0 NOT NULL,
	"events_updated" integer DEFAULT 0 NOT NULL,
	"events_deleted" integer DEFAULT 0 NOT NULL,
	"outcome" text NOT NULL,
	"error_summary" text,
	"started_at" timestamp NOT NULL,
	"completed_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_mappings" (
	"id" text PRIMARY KEY NOT NULL,
	"source_calendar_id" text NOT NULL,
	"destination_calendar_id" text NOT NULL,
	"created_at" text NOT NULL,
	"bidirectional" boolean DEFAULT false NOT NULL,
	"reverse_sync_token" text
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"display_name" text,
	"locale" text,
	"password_hash" text NOT NULL,
	"role" text DEFAULT 'user' NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "waitlist_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "waitlist_entries_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "webhook_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"calendar_id" text NOT NULL,
	"provider" text NOT NULL,
	"external_subscription_id" text NOT NULL,
	"resource_id" text,
	"channel_token" text,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_subscriptions_external_subscription_id_unique" UNIQUE("external_subscription_id")
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_links" ADD CONSTRAINT "event_links_sync_mapping_id_sync_mappings_id_fk" FOREIGN KEY ("sync_mapping_id") REFERENCES "public"."sync_mappings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_history" ADD CONSTRAINT "sync_history_sync_mapping_id_sync_mappings_id_fk" FOREIGN KEY ("sync_mapping_id") REFERENCES "public"."sync_mappings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_mappings" ADD CONSTRAINT "sync_mappings_source_calendar_id_calendars_id_fk" FOREIGN KEY ("source_calendar_id") REFERENCES "public"."calendars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_mappings" ADD CONSTRAINT "sync_mappings_destination_calendar_id_calendars_id_fk" FOREIGN KEY ("destination_calendar_id") REFERENCES "public"."calendars"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_subscriptions" ADD CONSTRAINT "webhook_subscriptions_calendar_id_calendars_id_fk" FOREIGN KEY ("calendar_id") REFERENCES "public"."calendars"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_provider_email_idx" ON "accounts" USING btree ("provider","email");--> statement-breakpoint
CREATE UNIQUE INDEX "calendars_account_external_idx" ON "calendars" USING btree ("account_id","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "event_links_mapping_source_idx" ON "event_links" USING btree ("sync_mapping_id","source_event_id");--> statement-breakpoint
CREATE INDEX "event_links_destination_idx" ON "event_links" USING btree ("destination_event_id");--> statement-breakpoint
CREATE INDEX "event_links_recurring_idx" ON "event_links" USING btree ("sync_mapping_id","recurring_event_id");--> statement-breakpoint
CREATE INDEX "notifications_user_read_at_idx" ON "notifications" USING btree ("user_id","read_at");--> statement-breakpoint
CREATE INDEX "notifications_user_created_at_idx" ON "notifications" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "sync_history_mapping_started_at_idx" ON "sync_history" USING btree ("sync_mapping_id","started_at");--> statement-breakpoint
CREATE INDEX "sync_history_mapping_outcome_idx" ON "sync_history" USING btree ("sync_mapping_id","outcome","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sync_mappings_src_dst_idx" ON "sync_mappings" USING btree ("source_calendar_id","destination_calendar_id");--> statement-breakpoint
CREATE INDEX "webhook_subscriptions_expires_at_idx" ON "webhook_subscriptions" USING btree ("expires_at");