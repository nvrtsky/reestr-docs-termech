CREATE TABLE "tochka_incoming_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_code" text NOT NULL,
	"payment_id" text NOT NULL,
	"recipient_account" text NOT NULL,
	"raw_jwt" text,
	"source_payload" jsonb,
	"raw_jwt_sha256" text NOT NULL,
	"payload_sha256" text NOT NULL,
	"normalized_payload" jsonb NOT NULL,
	"status" text DEFAULT 'received' NOT NULL,
	"bitrix_item_id" text,
	"bitrix_workflow_id" text,
	"item_attempts" integer DEFAULT 0 NOT NULL,
	"workflow_attempts" integer DEFAULT 0 NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"last_error_code" text,
	"last_error_summary" text,
	"alert_pending" boolean DEFAULT false NOT NULL,
	"alert_sent_at" timestamp with time zone,
	"recovery_alert_pending" boolean DEFAULT false NOT NULL,
	"conflict_detected_at" timestamp with time zone,
	"conflict_payload_sha256" text,
	"processed_at" timestamp with time zone,
	"raw_data_purged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tochka_incoming_payments_status_check" CHECK ("tochka_incoming_payments"."status" in ('received', 'item_created', 'workflow_started', 'needs_review'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "tochka_incoming_payments_customer_payment_uidx" ON "tochka_incoming_payments" USING btree ("customer_code","payment_id");--> statement-breakpoint
CREATE INDEX "tochka_incoming_payments_dispatch_idx" ON "tochka_incoming_payments" USING btree ("status","next_attempt_at","lease_until");--> statement-breakpoint
CREATE INDEX "tochka_incoming_payments_retention_idx" ON "tochka_incoming_payments" USING btree ("created_at","raw_data_purged_at");