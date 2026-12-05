CREATE TABLE "iroh_active_relay" (
	"id" text PRIMARY KEY,
	"node" text NOT NULL,
	"since" timestamp with time zone NOT NULL
);
