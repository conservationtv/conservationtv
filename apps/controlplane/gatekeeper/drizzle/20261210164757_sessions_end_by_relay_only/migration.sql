ALTER TABLE "relay_nodes" DROP COLUMN "silent_since";--> statement-breakpoint
-- Only a relay ends a session now: an end the old sweep wrote ('lost', a guess) is undone, and a session that stopped
-- revalidating is simply not live. Credentials it closed with its session's reason are reopened beside it.
UPDATE "moq_session_credentials" SET "ended_at" = NULL, "end_reason" = NULL WHERE "end_reason" = 'lost';--> statement-breakpoint
UPDATE "moq_sessions" SET "ended_at" = NULL, "end_reason" = NULL WHERE "end_reason" = 'lost';
