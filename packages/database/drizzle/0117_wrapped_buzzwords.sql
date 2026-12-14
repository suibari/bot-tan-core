-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- ふりかえりの全肯定流行語大賞（nagi_client SEASON-23）。null はまだ選んでいない、空配列は出さない。
ALTER TABLE "nagi"."wrapped_results" ADD COLUMN IF NOT EXISTS "buzzwords" jsonb;
