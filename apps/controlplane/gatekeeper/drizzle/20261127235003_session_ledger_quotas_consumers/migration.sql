CREATE TYPE "moq_session_kind" AS ENUM('publisher', 'viewer', 'monitor', 'stats', 'peer');--> statement-breakpoint
CREATE TABLE "consumers" (
	"namespace" text PRIMARY KEY,
	"token_digest" text NOT NULL UNIQUE,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text NOT NULL,
	"suspended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "moq_sessions" (
	"node" text,
	"id" text,
	"grant_id" text,
	"namespace" text,
	"organisation" text,
	"subject" text,
	"path" text NOT NULL,
	"transport" text NOT NULL,
	"kind" "moq_session_kind" NOT NULL,
	"weight_kbps" integer NOT NULL,
	"connected_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"duration_seconds" double precision,
	"bytes_sent" bigint,
	"bytes_received" bigint,
	CONSTRAINT "moq_sessions_pkey" PRIMARY KEY("node","id")
);
--> statement-breakpoint
CREATE TABLE "quotas" (
	"namespace" text,
	"organisation" text,
	"max_sessions" integer,
	"max_monthly_bytes" bigint,
	"updated_at" timestamp with time zone NOT NULL,
	"updated_by" text NOT NULL,
	CONSTRAINT "quotas_pkey" PRIMARY KEY("namespace","organisation")
);
--> statement-breakpoint
CREATE TABLE "relay_nodes" (
	"node" text PRIMARY KEY,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"silent_since" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "usage" (
	"namespace" text,
	"organisation" text,
	"period" date,
	"bytes_sent" bigint DEFAULT 0 NOT NULL,
	"bytes_received" bigint DEFAULT 0 NOT NULL,
	"session_seconds" double precision DEFAULT 0 NOT NULL,
	"sessions" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_pkey" PRIMARY KEY("namespace","organisation","period")
);
--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "organisation" text;--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "moq_kind" "moq_session_kind";--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "moq_weight_kbps" integer;--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "moq_node" text;--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "moq_reserved_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "revoked_by" text;--> statement-breakpoint
CREATE INDEX "grants_namespace_organisation_index" ON "grants" ("namespace","organisation");--> statement-breakpoint
CREATE INDEX "grants_moq_reservations_idx" ON "grants" ("moq_node","moq_reserved_until") WHERE "moq_reserved_until" is not null;--> statement-breakpoint
CREATE INDEX "moq_sessions_open_node_idx" ON "moq_sessions" ("node","last_seen_at") WHERE "ended_at" is null;--> statement-breakpoint
CREATE INDEX "moq_sessions_open_tenant_idx" ON "moq_sessions" ("namespace","organisation","connected_at") WHERE "ended_at" is null;--> statement-breakpoint
CREATE INDEX "moq_sessions_grant_id_index" ON "moq_sessions" ("grant_id");--> statement-breakpoint
CREATE INDEX "moq_sessions_ended_at_index" ON "moq_sessions" ("ended_at");--> statement-breakpoint
ALTER TABLE "moq_sessions" ADD CONSTRAINT "moq_sessions_grant_id_grants_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "grants"("id");--> statement-breakpoint
-- Each existing grant's tenant: its MoQ root's segment after the namespace (after `.stats/` for a stats root).
UPDATE "grants" SET "organisation" = CASE
	WHEN split_part("moq_root", '/', 1) = '.stats' THEN nullif(split_part("moq_root", '/', 3), '')
	ELSE nullif(split_part("moq_root", '/', 2), '')
END WHERE "moq_root" IS NOT NULL;
