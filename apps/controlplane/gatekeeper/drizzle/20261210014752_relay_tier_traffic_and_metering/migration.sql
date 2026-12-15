CREATE TABLE "relay_tier_traffic" (
	"node" text,
	"tier" text,
	"bytes_received" bigint NOT NULL,
	"bytes_sent" bigint NOT NULL,
	"wire_received" bigint NOT NULL,
	"wire_sent" bigint NOT NULL,
	"sessions" integer NOT NULL,
	"sampled_at" timestamp with time zone NOT NULL,
	CONSTRAINT "relay_tier_traffic_pkey" PRIMARY KEY("node","tier")
);
--> statement-breakpoint
ALTER TABLE "relay_traffic" ADD COLUMN "viewers" integer;--> statement-breakpoint
ALTER TABLE "usage" ADD COLUMN "metered_bytes_sent" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "usage" ADD COLUMN "metered_bytes_received" bigint DEFAULT 0 NOT NULL;