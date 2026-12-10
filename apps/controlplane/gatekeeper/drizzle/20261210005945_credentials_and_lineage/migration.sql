CREATE TABLE "moq_session_credentials" (
	"node" text,
	"session_id" text,
	"auth" text,
	"grant_id" text NOT NULL,
	"attached_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	CONSTRAINT "moq_session_credentials_pkey" PRIMARY KEY("node","session_id","auth")
);
--> statement-breakpoint
ALTER TABLE "grants" ADD COLUMN "lineage" text;--> statement-breakpoint
-- Every grant before renewal chains is the first of its own.
UPDATE "grants" SET "lineage" = "id";--> statement-breakpoint
ALTER TABLE "grants" ALTER COLUMN "lineage" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "grants_lineage_index" ON "grants" ("lineage");--> statement-breakpoint
CREATE INDEX "moq_session_credentials_grant_id_index" ON "moq_session_credentials" ("grant_id");--> statement-breakpoint
ALTER TABLE "moq_session_credentials" ADD CONSTRAINT "moq_session_credentials_grant_id_grants_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "grants"("id");