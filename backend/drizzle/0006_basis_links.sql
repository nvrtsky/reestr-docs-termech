CREATE TABLE "registry_basis_groups" (
	"portal_url" text NOT NULL,
	"group_id" text NOT NULL,
	"revision" integer NOT NULL,
	"document_id" uuid,
	"quote_id" text,
	"deal_id" text,
	"invoice_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registry_basis_groups_portal_url_group_id_pk" PRIMARY KEY("portal_url","group_id")
);
--> statement-breakpoint
ALTER TABLE "registry_basis_groups" ADD CONSTRAINT "registry_basis_groups_document_id_registry_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."registry_documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "registry_basis_groups_document_idx" ON "registry_basis_groups" USING btree ("portal_url","document_id");