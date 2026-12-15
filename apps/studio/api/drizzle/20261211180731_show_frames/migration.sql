CREATE TABLE "show_frame" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organisation_id" uuid NOT NULL,
	"show_id" uuid NOT NULL,
	"slots" integer NOT NULL,
	"hash" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "show_frame_layout" UNIQUE("show_id","slots"),
	CONSTRAINT "show_frame_slots" CHECK ("slots" between 2 and 6),
	CONSTRAINT "show_frame_hash" CHECK ("hash" is null or "hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX "show_frame_organisation_idx" ON "show_frame" ("organisation_id","hash");--> statement-breakpoint
ALTER TABLE "show_frame" ADD CONSTRAINT "show_frame_organisation_id_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisation"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "show_frame" ADD CONSTRAINT "show_frame_show_fk" FOREIGN KEY ("organisation_id","show_id") REFERENCES "show"("organisation_id","id") ON DELETE CASCADE;