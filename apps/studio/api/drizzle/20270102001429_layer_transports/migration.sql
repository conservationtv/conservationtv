ALTER TABLE "show_layer" ADD COLUMN "transport" text;--> statement-breakpoint
-- Every stream from elsewhere was followed by WebSocket.
UPDATE "show_layer" SET "transport" = 'websocket' WHERE "url" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "show_layer" ADD CONSTRAINT "show_layer_transport" CHECK (("url" is null) = ("transport" is null));--> statement-breakpoint
ALTER TABLE "show_layer" ADD CONSTRAINT "show_layer_transport_known" CHECK ("transport" is null or "transport" in ('sse', 'websocket', 'poll'));--> statement-breakpoint
ALTER TABLE "show_layer" DROP CONSTRAINT "show_layer_url_scheme", ADD CONSTRAINT "show_layer_url_scheme" CHECK ("url" is null or "url" ~ (case when "transport" = 'websocket' then '^wss?://' else '^https?://' end));