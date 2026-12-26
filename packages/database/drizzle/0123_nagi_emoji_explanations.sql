-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- カスタム絵文字の解説（botたんの解説、日英。nagi_client issue #480）。
-- 短い版（ホバー・長押し）と長い版（えもじずかん）。
-- 既存の行は NULL のまま。EmojiExplainWorker が判定 allow の絵文字から順に埋める。
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_short_ja" text;
--> statement-breakpoint
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_short_en" text;
--> statement-breakpoint
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_long_ja" text;
--> statement-breakpoint
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_long_en" text;
--> statement-breakpoint
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_cid" text;
--> statement-breakpoint
-- 解説の根拠（検索語・裏の取れた作品名・根拠の URL）。API には出さない。
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_sources" jsonb;
--> statement-breakpoint
-- 解説に使った Web 検索の累計（保存に至らなかった回も含む）。検索の累計と絵文字ごとの上限に使う。
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_searches" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- 運営の確認に回した解説（性別・容姿・差別などに関わる語を含むもの）。API には出さない。
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "explanation_review" jsonb;
