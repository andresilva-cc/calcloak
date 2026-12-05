CREATE TABLE "worker_heartbeats" (
	"service" text PRIMARY KEY NOT NULL,
	"last_heartbeat_at" timestamp with time zone NOT NULL,
	"pid" integer NOT NULL,
	"commit_sha" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
