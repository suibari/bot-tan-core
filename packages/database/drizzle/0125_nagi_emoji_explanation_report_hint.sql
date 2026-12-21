-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- 絵文字の解説の報告に、報告した人が書いた正しい元ネタ（任意）を持たせる（nagi_client issue #480）。
ALTER TABLE "nagi"."emoji_explanation_reports" ADD COLUMN IF NOT EXISTS "hint" text;
