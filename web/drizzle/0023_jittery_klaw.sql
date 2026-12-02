CREATE TABLE "marketplace"."marketplace_release_deliveries" (
	"repository_id" varchar(20) NOT NULL,
	"release_id" varchar(20) NOT NULL,
	"claim_id" uuid NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now(),
	"discarded" boolean DEFAULT false NOT NULL,
	"visibility_misses" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "marketplace_release_delivery_identity_pk" PRIMARY KEY("repository_id","release_id","claim_id")
);
--> statement-breakpoint
CREATE TABLE "marketplace"."marketplace_release_notifications" (
	"repository_id" varchar(20) NOT NULL,
	"release_id" varchar(20) NOT NULL,
	CONSTRAINT "marketplace_release_notifications_repository_id_release_id_pk" PRIMARY KEY("repository_id","release_id")
);
--> statement-breakpoint
ALTER TABLE "marketplace"."marketplace_repository_claims" ADD COLUMN "release_notifications_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "marketplace"."marketplace_release_deliveries" ADD CONSTRAINT "marketplace_release_deliveries_claim_id_marketplace_repository_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "marketplace"."marketplace_repository_claims"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketplace"."marketplace_release_deliveries" ADD CONSTRAINT "marketplace_release_delivery_receipt_fk" FOREIGN KEY ("repository_id","release_id") REFERENCES "marketplace"."marketplace_release_notifications"("repository_id","release_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "marketplace_release_delivery_due_idx" ON "marketplace"."marketplace_release_deliveries" USING btree ("next_attempt_at") WHERE "marketplace"."marketplace_release_deliveries"."next_attempt_at" is not null;