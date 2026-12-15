ALTER TABLE "relay_tier_traffic" ADD COLUMN "credit_stalls" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_tier_traffic" ADD COLUMN "pacing_blocked_us" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_tier_traffic" ADD COLUMN "wire_lost" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "relay_tier_traffic" ADD COLUMN "sessions_refused" jsonb DEFAULT '{}' NOT NULL;