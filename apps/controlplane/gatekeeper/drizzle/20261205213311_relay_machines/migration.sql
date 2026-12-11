CREATE TABLE "relay_machines" (
	"node" text PRIMARY KEY,
	"cpu" double precision,
	"memory" double precision,
	"memory_total_mb" integer,
	"load1" double precision,
	"machine_at" timestamp with time zone,
	"iroh_clients" integer,
	"iroh_bytes" bigint,
	"iroh_kbps" integer,
	"iroh_at" timestamp with time zone
);
