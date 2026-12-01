CREATE TABLE "marketplace"."marketplace_publisher_receipts" (
	"digest" varchar(64) PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "marketplace_publisher_receipt_expiry_idx" ON "marketplace"."marketplace_publisher_receipts" USING btree ("expires_at");