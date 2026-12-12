ALTER TABLE "output" ADD COLUMN "renderer" text DEFAULT 'obs' NOT NULL;--> statement-breakpoint
ALTER TABLE "output" ADD CONSTRAINT "output_renderer" CHECK (renderer in ('obs', 'native'));--> statement-breakpoint
ALTER TABLE "output" ADD CONSTRAINT "output_external_renderer" CHECK ("control" = 'show' or "renderer" = 'obs');