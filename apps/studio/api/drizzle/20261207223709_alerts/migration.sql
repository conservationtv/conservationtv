CREATE TABLE "alert_delivery" (
	"organisation_id" uuid NOT NULL,
	"incident_id" uuid,
	"destination_id" uuid,
	"delivered_revision" integer,
	"opened" boolean DEFAULT false NOT NULL,
	"remote_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp DEFAULT now() NOT NULL,
	"last_error" text,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "alert_delivery_pkey" PRIMARY KEY("incident_id","destination_id")
);
--> statement-breakpoint
CREATE TABLE "alert_destination_target" (
	"destination_id" uuid PRIMARY KEY,
	"organisation_id" uuid NOT NULL,
	"target" bytea NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "alert_destination" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organisation_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"network_ids" uuid[],
	"last_delivered_at" timestamp,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "alert_destination_organisation_id" UNIQUE("organisation_id","id"),
	CONSTRAINT "alert_destination_kind" CHECK (kind in ('webhook', 'discord', 'email'))
);
--> statement-breakpoint
CREATE TABLE "alert_incident" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"organisation_id" uuid NOT NULL,
	"subject_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"network_id" uuid,
	"state" text NOT NULL,
	"reasons" text[] DEFAULT '{}'::text[] NOT NULL,
	"affects" jsonb DEFAULT '[]' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"first_seen_at" timestamp NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	"well_since" timestamp,
	"opened_at" timestamp,
	"resolved_at" timestamp,
	CONSTRAINT "alert_incident_organisation_id" UNIQUE("organisation_id","id"),
	CONSTRAINT "alert_incident_state" CHECK (state in ('pending', 'open', 'resolved'))
);
--> statement-breakpoint
CREATE INDEX "alert_delivery_destination_idx" ON "alert_delivery" ("destination_id");--> statement-breakpoint
CREATE INDEX "alert_destination_target_organisation_idx" ON "alert_destination_target" ("organisation_id");--> statement-breakpoint
CREATE INDEX "alert_destination_organisation_idx" ON "alert_destination" ("organisation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "alert_incident_unresolved_subject" ON "alert_incident" ("organisation_id","subject_id") WHERE "state" <> 'resolved';--> statement-breakpoint
CREATE INDEX "alert_incident_organisation_idx" ON "alert_incident" ("organisation_id","state");--> statement-breakpoint
ALTER TABLE "alert_delivery" ADD CONSTRAINT "alert_delivery_organisation_id_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisation"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "alert_delivery" ADD CONSTRAINT "alert_delivery_incident_fk" FOREIGN KEY ("organisation_id","incident_id") REFERENCES "alert_incident"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "alert_delivery" ADD CONSTRAINT "alert_delivery_destination_fk" FOREIGN KEY ("organisation_id","destination_id") REFERENCES "alert_destination"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "alert_destination_target" ADD CONSTRAINT "alert_destination_target_organisation_id_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisation"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "alert_destination_target" ADD CONSTRAINT "alert_destination_target_destination_fk" FOREIGN KEY ("organisation_id","destination_id") REFERENCES "alert_destination"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "alert_destination" ADD CONSTRAINT "alert_destination_organisation_id_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisation"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "alert_incident" ADD CONSTRAINT "alert_incident_organisation_id_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisation"("id") ON DELETE CASCADE;