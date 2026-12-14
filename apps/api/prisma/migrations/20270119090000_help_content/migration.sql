-- P10-10 part 1 (ADR-0097): admin-editable help content (help articles and FAQ items).
--
-- `content_entries` — one row per entry, named by `kind` (`faq` | `help_article`) and `slug`.
-- `content_versions` — the bilingual text of each version: `draft` → `published` → `archived`.
--   At most one draft and one published version per entry (partial unique indexes); customers
--   (`GET /api/v1/help`) see only `published`. Both languages are required (CHECKs: non-blank,
--   bounded). Text is the strict text format (plain text, `- ` lists, `**bold**`) validated by the
--   API; the CHECK additionally refuses anything that starts like an HTML tag, comment, doctype or
--   processing instruction, so markup cannot be stored even by a direct write.
--
-- Seeded defaults: the six questions of the public landing page FAQ (en / fa, verbatim from the
-- web app's messages) as published version 1 of six `faq` entries, so the in-app help page has
-- the current copy from the first deploy. The landing page itself keeps its static copy.
--
-- System content: no `user_id`, no admin id, no user data; not exported.
--
-- Additive only: two new tables and their seed rows; nothing that existed changes.
-- Rollback: DROP TABLE "content_versions"; DROP TABLE "content_entries";

-- CreateTable
CREATE TABLE "content_entries" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "content_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "content_versions" (
    "id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "title_en" TEXT NOT NULL,
    "title_fa" TEXT NOT NULL,
    "body_en" TEXT NOT NULL,
    "body_fa" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),

    CONSTRAINT "content_versions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "content_entries_kind_slug_key" ON "content_entries"("kind", "slug");

-- CreateIndex
CREATE INDEX "content_versions_status_idx" ON "content_versions"("status");

-- CreateIndex
CREATE UNIQUE INDEX "content_versions_entry_id_version_key" ON "content_versions"("entry_id", "version");

-- AddForeignKey
ALTER TABLE "content_versions" ADD CONSTRAINT "content_versions_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "content_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Rules Prisma cannot express.
ALTER TABLE "content_entries" ADD CONSTRAINT "content_entries_kind_check"
    CHECK ("kind" IN ('faq', 'help_article'));
ALTER TABLE "content_entries" ADD CONSTRAINT "content_entries_slug_check"
    CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length("slug") <= 64);
ALTER TABLE "content_versions" ADD CONSTRAINT "content_versions_status_check"
    CHECK ("status" IN ('draft', 'published', 'archived'));
ALTER TABLE "content_versions" ADD CONSTRAINT "content_versions_version_check"
    CHECK ("version" >= 1);
ALTER TABLE "content_versions" ADD CONSTRAINT "content_versions_sort_order_check"
    CHECK ("sort_order" BETWEEN 0 AND 10000);
ALTER TABLE "content_versions" ADD CONSTRAINT "content_versions_text_check"
    CHECK (
        char_length(btrim("title_en")) BETWEEN 1 AND 160
        AND char_length(btrim("title_fa")) BETWEEN 1 AND 160
        AND char_length(btrim("body_en")) BETWEEN 1 AND 5000
        AND char_length(btrim("body_fa")) BETWEEN 1 AND 5000
    );
ALTER TABLE "content_versions" ADD CONSTRAINT "content_versions_no_markup_check"
    CHECK (
        "title_en" !~ '<[[:space:]]*[A-Za-z/!?]' AND "title_fa" !~ '<[[:space:]]*[A-Za-z/!?]'
        AND "body_en" !~ '<[[:space:]]*[A-Za-z/!?]' AND "body_fa" !~ '<[[:space:]]*[A-Za-z/!?]'
    );
ALTER TABLE "content_versions" ADD CONSTRAINT "content_versions_published_at_check"
    CHECK (("status" = 'draft') = ("published_at" IS NULL));
CREATE UNIQUE INDEX "content_versions_one_draft_key" ON "content_versions"("entry_id") WHERE "status" = 'draft';
CREATE UNIQUE INDEX "content_versions_one_published_key" ON "content_versions"("entry_id") WHERE "status" = 'published';

-- Seed: the landing page FAQ as published version 1.
INSERT INTO "content_entries" ("id", "kind", "slug") VALUES
    ('01970000-0000-7000-8000-0000000c0001', 'faq', 'what-does-it-cost'),
    ('01970000-0000-7000-8000-0000000c0002', 'faq', 'what-can-i-use-today'),
    ('01970000-0000-7000-8000-0000000c0003', 'faq', 'kinds-of-habits'),
    ('01970000-0000-7000-8000-0000000c0004', 'faq', 'missed-a-day'),
    ('01970000-0000-7000-8000-0000000c0005', 'faq', 'persian-support'),
    ('01970000-0000-7000-8000-0000000c0006', 'faq', 'take-my-data')
ON CONFLICT DO NOTHING;

INSERT INTO "content_versions" ("id", "entry_id", "version", "status", "title_en", "title_fa", "body_en", "body_fa", "sort_order", "published_at") VALUES
    ('01970000-0000-7000-8000-0000000c1001', '01970000-0000-7000-8000-0000000c0001', 1, 'published', 'What does it cost?', 'هزینه‌اش چقدر است؟',
     'Nothing while Habit Tracker is in early access. If that ever changes, you will hear about it well in advance.',
     'تا وقتی ردیاب عادت در دورهٔ دسترسی زودهنگام است، هیچ. اگر روزی تغییری پیش بیاید، خیلی زودتر باخبر می‌شوی.',
     10, CURRENT_TIMESTAMP),
    ('01970000-0000-7000-8000-0000000c1002', '01970000-0000-7000-8000-0000000c0002', 1, 'published', 'What can I use today?', 'امروز از چه چیزهایی می‌توانم استفاده کنم؟',
     'Accounts, sign-in, language and theme settings, sessions, export and account deletion work today. The habit screens are rolling out during early access, and the features on this page arrive with them.',
     'حساب کاربری، ورود، تنظیمات زبان و پوسته، نشست‌ها، خروجی گرفتن و حذف حساب همین امروز کار می‌کنند. صفحه‌های عادت در طول دورهٔ دسترسی زودهنگام اضافه می‌شوند و قابلیت‌های این صفحه همراه آن‌ها می‌آیند.',
     20, CURRENT_TIMESTAMP),
    ('01970000-0000-7000-8000-0000000c1003', '01970000-0000-7000-8000-0000000c0003', 1, 'published', 'Which kinds of habits can I track?', 'چه نوع عادت‌هایی را می‌توانم دنبال کنم؟',
     'Yes-or-no habits, counts, durations, numbers in your own unit, limits you want to stay under, and habits you do a number of times per week or month.',
     'عادت‌های بله‌یا‌نه، تعداد، مدت، عدد با واحد خودت، سقف‌هایی که می‌خواهی از آن‌ها بالاتر نروی، و عادت‌هایی که چند بار در هفته یا ماه انجام می‌دهی.',
     30, CURRENT_TIMESTAMP),
    ('01970000-0000-7000-8000-0000000c1004', '01970000-0000-7000-8000-0000000c0004', 1, 'published', 'What happens if I miss a day?', 'اگر یک روز جا بماند چه می‌شود؟',
     'Grace days keep a day open before it counts as missed, and skipped or paused days do not break a streak. A missed day is part of the record, not the end of it.',
     'روزهای مهلت یک روز را پیش از ازدست‌رفته شدن باز نگه می‌دارند، و روزهای رد‌شده یا متوقف زنجیره را نمی‌شکنند. یک روز ازدست‌رفته بخشی از کارنامه است، نه پایان آن.',
     40, CURRENT_TIMESTAMP),
    ('01970000-0000-7000-8000-0000000c1005', '01970000-0000-7000-8000-0000000c0005', 1, 'published', 'Does it work in Persian?', 'به فارسی کار می‌کند؟',
     'Yes. The interface is fully translated and right to left, and you can use the Solar Hijri calendar with your week starting on Saturday.',
     'بله. رابط کاربری کامل ترجمه شده و راست‌به‌چپ است، و می‌توانی با تقویم هجری شمسی و شروع هفته از شنبه کار کنی.',
     50, CURRENT_TIMESTAMP),
    ('01970000-0000-7000-8000-0000000c1006', '01970000-0000-7000-8000-0000000c0006', 1, 'published', 'Can I take my data with me?', 'می‌توانم داده‌هایم را با خودم ببرم؟',
     'Yes. You can export all of your data as JSON at any time, and delete your account from the privacy settings.',
     'بله. هر وقت بخواهی می‌توانی از همهٔ داده‌هایت خروجی JSON بگیری و از تنظیمات حریم خصوصی حسابت را حذف کنی.',
     60, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;
