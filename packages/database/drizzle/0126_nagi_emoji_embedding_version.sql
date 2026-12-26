-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- 絵文字の埋め込み文の版（#380）。今の版と違う行は、古い埋め込みを残したまま作り直す。
-- 既存の行は NULL なので、デプロイ後に解説入りの埋め込みへ一度だけ作り直される。
ALTER TABLE "nagi"."emojis" ADD COLUMN IF NOT EXISTS "embedding_version" integer;
