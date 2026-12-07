CREATE TABLE "show_layer" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organisation_id" uuid NOT NULL,
	"show_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"position" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"name" text NOT NULL,
	"url" text,
	"time_zone" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "show_layer_kind" CHECK ("kind" in ('grid', 'clock', 'web', 'vignette')),
	CONSTRAINT "show_layer_url" CHECK (("kind" in ('web', 'vignette')) = ("url" is not null)),
	CONSTRAINT "show_layer_url_scheme" CHECK ("url" is null or "url" ~ (case when "kind" = 'web' then '^https?://' else '^wss?://' end)),
	CONSTRAINT "show_layer_time_zone" CHECK (("kind" = 'clock') = ("time_zone" is not null)),
	CONSTRAINT "show_layer_name" CHECK (length("name") between 1 and 120)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "show_layer_grid" ON "show_layer" ("show_id") WHERE "kind" = 'grid';--> statement-breakpoint
CREATE INDEX "show_layer_show_idx" ON "show_layer" ("show_id","position");--> statement-breakpoint
CREATE INDEX "show_layer_organisation_idx" ON "show_layer" ("organisation_id");--> statement-breakpoint
ALTER TABLE "show_layer" ADD CONSTRAINT "show_layer_organisation_id_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisation"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "show_layer" ADD CONSTRAINT "show_layer_show_fk" FOREIGN KEY ("organisation_id","show_id") REFERENCES "show"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
-- A show was its grid with the clock drawn over it; each is those two layers now, so what goes out looks as it did.
INSERT INTO "show_layer" ("organisation_id", "show_id", "kind", "position", "name")
SELECT "organisation_id", "id", 'grid', 0, 'Grid' FROM "show";--> statement-breakpoint
INSERT INTO "show_layer" ("organisation_id", "show_id", "kind", "position", "name", "time_zone")
SELECT "organisation_id", "id", 'clock', 1, 'Clock', 'America/Chicago' FROM "show";
