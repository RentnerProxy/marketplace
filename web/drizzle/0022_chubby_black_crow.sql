CREATE TABLE "marketplace"."marketplace_app_auto_updates" (
	"app_id" varchar(97) PRIMARY KEY NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"next_poll_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "marketplace"."marketplace_submissions" ADD COLUMN "automatic_release" jsonb;--> statement-breakpoint
ALTER TABLE "marketplace"."marketplace_submissions" ADD COLUMN "automatic_approval" jsonb;--> statement-breakpoint
ALTER TABLE "marketplace"."marketplace_submissions" ADD COLUMN "publication_dispatch_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "marketplace_submission_automatic_release_idx" ON "marketplace"."marketplace_submissions" USING btree ("app_id","claim_id",("automatic_release"->>'id')) WHERE "marketplace"."marketplace_submissions"."automatic_release" is not null;--> statement-breakpoint
CREATE INDEX "marketplace_submission_registered_app_idx" ON "marketplace"."marketplace_submissions" USING btree ("app_id","claim_id") WHERE "marketplace"."marketplace_submissions"."status" = 'published' and "marketplace"."marketplace_submissions"."publication" is not null;--> statement-breakpoint
CREATE INDEX "marketplace_submission_publication_dispatch_idx" ON "marketplace"."marketplace_submissions" USING btree ("publication_dispatch_at") WHERE "marketplace"."marketplace_submissions"."status" = 'approved' and "marketplace"."marketplace_submissions"."publication_dispatch_at" is not null;