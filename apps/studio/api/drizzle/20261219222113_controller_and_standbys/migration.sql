CREATE TABLE "decision" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organisation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"device_id" uuid,
	"previous_device_id" uuid,
	"cause" text NOT NULL,
	"detail" text,
	"decided_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gateway_certificate" ADD COLUMN "addresses" text;--> statement-breakpoint
ALTER TABLE "output_device" ADD COLUMN "standby_device_id" uuid;--> statement-breakpoint
CREATE INDEX "decision_subject_idx" ON "decision" ("organisation_id","subject_id","decided_at");--> statement-breakpoint
CREATE UNIQUE INDEX "output_device_standby_idx" ON "output_device" ("standby_device_id");--> statement-breakpoint
ALTER TABLE "decision" ADD CONSTRAINT "decision_organisation_id_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisation"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "output_device" ADD CONSTRAINT "output_device_standby_fk" FOREIGN KEY ("organisation_id","standby_device_id") REFERENCES "agent"("organisation_id","id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "output_device" ADD CONSTRAINT "output_device_standby_other" CHECK ("standby_device_id" <> "device_id");