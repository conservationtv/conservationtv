ALTER TABLE "show_layer" DROP CONSTRAINT "show_layer_kind";--> statement-breakpoint
ALTER TABLE "show_layer" DROP CONSTRAINT "show_layer_url";--> statement-breakpoint
ALTER TABLE "show_layer" DROP CONSTRAINT "show_layer_url_scheme";--> statement-breakpoint
ALTER TABLE "show_layer" DROP CONSTRAINT "show_layer_time_zone";--> statement-breakpoint
DROP INDEX "show_layer_grid";--> statement-breakpoint
ALTER TABLE "show_layer" ADD COLUMN "composition" text;--> statement-breakpoint
ALTER TABLE "show_layer" ADD COLUMN "params" jsonb;--> statement-breakpoint
-- The grid is the show's base now, not a layer: what it drew is the show's own still. Each other layer the API
-- composes becomes its composition in packages/shows, with its params; a stream from elsewhere keeps its URL.
DELETE FROM "show_layer" WHERE "kind" = 'grid';--> statement-breakpoint
UPDATE "show_layer" SET "composition" = 'clock', "params" = jsonb_build_object('timeZone', "time_zone")
WHERE "kind" = 'clock';--> statement-breakpoint
UPDATE "show_layer" SET "composition" = 'web', "params" = jsonb_build_object('url', "url"), "url" = NULL
WHERE "kind" = 'web';--> statement-breakpoint
ALTER TABLE "show_layer" DROP COLUMN "kind";--> statement-breakpoint
ALTER TABLE "show_layer" DROP COLUMN "time_zone";--> statement-breakpoint
ALTER TABLE "show_layer" ADD CONSTRAINT "show_layer_source" CHECK (("composition" is null) <> ("url" is null));--> statement-breakpoint
ALTER TABLE "show_layer" ADD CONSTRAINT "show_layer_params" CHECK (("composition" is null) = ("params" is null));--> statement-breakpoint
ALTER TABLE "show_layer" ADD CONSTRAINT "show_layer_url_scheme" CHECK ("url" is null or "url" ~ '^wss?://');
