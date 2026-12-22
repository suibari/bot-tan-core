-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- Nagi の返事の長さ設定（nagi_client change add-bot-reply-length、PROFILE-02）。null は normal として扱う。
ALTER TABLE "affirmative_bot"."followers" ADD COLUMN IF NOT EXISTS "reply_length" text;
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."followers" DROP CONSTRAINT IF EXISTS "followers_reply_length_check";
--> statement-breakpoint
ALTER TABLE "affirmative_bot"."followers" ADD CONSTRAINT "followers_reply_length_check" CHECK ("reply_length" is null or "reply_length" in ('short', 'normal', 'long'));
