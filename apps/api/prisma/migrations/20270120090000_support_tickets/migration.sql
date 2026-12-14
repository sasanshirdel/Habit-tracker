-- P10-11 part 1 (ADR-0098): support tickets.
--
-- `support_tickets` — one customer's request to the support team: category, one-line subject,
--   status (`open` | `pending` | `resolved` | `closed`), optional assigned admin, the customer's
--   create `request_key` (a retry answers the same ticket).
-- `support_messages` — the thread: the customer's messages (`author_type` `user`) and support
--   replies (`admin`, with the admin id for staff only). `user_id` is the ticket owner's.
--
-- User data: both tables reference `users` with ON DELETE CASCADE (the account purge erases them)
-- and are in the customer's data export (section `support`). Admin ids use ON DELETE SET NULL.
-- Text is plain: the API validates it; the CHECKs additionally refuse anything that starts like
-- an HTML tag, comment, doctype or processing instruction, and bound the lengths.
--
-- Additive only: two new tables; nothing that existed changes.
-- Rollback: DROP TABLE "support_messages"; DROP TABLE "support_tickets";

-- CreateTable
CREATE TABLE "support_tickets" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "assigned_admin_id" UUID,
    "request_key" UUID NOT NULL,
    "last_message_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "support_tickets_category_check"
        CHECK ("category" IN ('account', 'billing', 'bug', 'feature', 'other')),
    CONSTRAINT "support_tickets_status_check"
        CHECK ("status" IN ('open', 'pending', 'resolved', 'closed')),
    CONSTRAINT "support_tickets_subject_check"
        CHECK (char_length("subject") BETWEEN 1 AND 160
               AND btrim("subject") <> ''
               AND "subject" !~ '[\r\n]'
               AND "subject" !~ '<\s*[A-Za-z/!?]')
);

-- CreateTable
CREATE TABLE "support_messages" (
    "id" UUID NOT NULL,
    "ticket_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "author_type" TEXT NOT NULL,
    "author_admin_id" UUID,
    "body" TEXT NOT NULL,
    "request_key" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "support_messages_author_check"
        CHECK ("author_type" IN ('user', 'admin')
               AND ("author_type" = 'admin' OR "author_admin_id" IS NULL)),
    CONSTRAINT "support_messages_body_check"
        CHECK (char_length("body") BETWEEN 1 AND 4000
               AND btrim("body") <> ''
               AND "body" !~ '<\s*[A-Za-z/!?]')
);

-- CreateIndex
CREATE UNIQUE INDEX "support_tickets_request_key_key" ON "support_tickets"("request_key");
CREATE INDEX "support_tickets_user_id_last_message_at_idx" ON "support_tickets"("user_id", "last_message_at" DESC);
CREATE INDEX "support_tickets_status_last_message_at_idx" ON "support_tickets"("status", "last_message_at" DESC);
CREATE UNIQUE INDEX "support_messages_request_key_key" ON "support_messages"("request_key");
CREATE INDEX "support_messages_ticket_id_created_at_idx" ON "support_messages"("ticket_id", "created_at");
CREATE INDEX "support_messages_user_id_idx" ON "support_messages"("user_id");

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_assigned_admin_id_fkey" FOREIGN KEY ("assigned_admin_id") REFERENCES "admin_identities"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_author_admin_id_fkey" FOREIGN KEY ("author_admin_id") REFERENCES "admin_identities"("id") ON DELETE SET NULL ON UPDATE CASCADE;
