CREATE TABLE "relay_traffic" (
	"node" text,
	"path" text,
	"bytes_received" bigint NOT NULL,
	"bytes_sent" bigint NOT NULL,
	"received_kbps" integer,
	"sent_kbps" integer,
	"sampled_at" timestamp with time zone NOT NULL,
	CONSTRAINT "relay_traffic_pkey" PRIMARY KEY("node","path")
);
--> statement-breakpoint
ALTER TABLE "relay_nodes" ADD COLUMN "measured_kbps" integer;--> statement-breakpoint
ALTER TABLE "relay_nodes" ADD COLUMN "measured_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "relay_traffic_path_index" ON "relay_traffic" ("path");