-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- カスタム絵文字の解説（botたんのひとこと、日英。nagi_client issue #480）。
-- 既存の行は NULL のまま。EmojiExplainWorker が判定 allow の絵文字から順に埋める。
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_ja" text;
--> statement-breakpoint
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_en" text;
--> statement-breakpoint
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_cid" text;
