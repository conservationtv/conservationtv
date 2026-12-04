ALTER TABLE "gateway" ADD COLUMN "identity" text;--> statement-breakpoint
ALTER TABLE "gateway" ADD CONSTRAINT "gateway_organisation_identity" UNIQUE("organisation_id","identity");--> statement-breakpoint
CREATE UNIQUE INDEX "output_forward_channel_enabled" ON "output_forward" ("channel_id") WHERE "enabled";