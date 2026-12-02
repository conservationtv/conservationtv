ALTER TABLE "output" ADD COLUMN "render" text DEFAULT 'obs' NOT NULL;--> statement-breakpoint
ALTER TABLE "output" ADD CONSTRAINT "output_render" CHECK (render in ('obs', 'native'));--> statement-breakpoint
ALTER TABLE "output" ADD CONSTRAINT "output_external_obs" CHECK ("control" = 'show' or "render" = 'obs');