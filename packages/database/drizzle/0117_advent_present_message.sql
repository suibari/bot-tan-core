-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- アドカレのプレゼントカードの個別の文面（nagi_client SEASON-20）。NULL は定型文。
ALTER TABLE "nagi"."advent_ornaments" ADD COLUMN IF NOT EXISTS "present_title_ja" text;
ALTER TABLE "nagi"."advent_ornaments" ADD COLUMN IF NOT EXISTS "present_title_en" text;
ALTER TABLE "nagi"."advent_ornaments" ADD COLUMN IF NOT EXISTS "present_comment_ja" text;
ALTER TABLE "nagi"."advent_ornaments" ADD COLUMN IF NOT EXISTS "present_comment_en" text;
ALTER TABLE "nagi"."advent_ornaments" ADD COLUMN IF NOT EXISTS "present_written_at" timestamp with time zone;
ALTER TABLE "nagi"."advent_ornaments" ADD COLUMN IF NOT EXISTS "present_attempts" integer DEFAULT 0 NOT NULL;
