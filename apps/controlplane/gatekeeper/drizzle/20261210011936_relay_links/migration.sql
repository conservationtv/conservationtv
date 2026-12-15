CREATE TABLE "relay_links" (
	"dialer" text,
	"peer" text,
	"token" text NOT NULL,
	"token_expires_at" timestamp with time zone NOT NULL,
	"connected" boolean,
	"last_connected_at" timestamp with time zone,
	"observed_at" timestamp with time zone,
	CONSTRAINT "relay_links_pkey" PRIMARY KEY("dialer","peer")
);
--> statement-breakpoint
ALTER TABLE "relay_nodes" ADD COLUMN "draining_since" timestamp with time zone;