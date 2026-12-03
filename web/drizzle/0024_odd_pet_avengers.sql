CREATE TABLE "marketplace"."marketplace_app_withdrawals" (
	"app_id" varchar(97) PRIMARY KEY NOT NULL,
	"claim_id" uuid NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"catalog_revision" bigint
);
--> statement-breakpoint
ALTER TABLE "marketplace"."marketplace_app_withdrawals" ADD CONSTRAINT "marketplace_app_withdrawals_claim_id_marketplace_repository_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "marketplace"."marketplace_repository_claims"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "marketplace_app_withdrawal_pending_idx" ON "marketplace"."marketplace_app_withdrawals" USING btree ("requested_at","app_id") WHERE "marketplace"."marketplace_app_withdrawals"."catalog_revision" is null;