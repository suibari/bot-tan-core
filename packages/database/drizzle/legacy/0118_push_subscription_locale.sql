-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- Push通知の文面の言語（nagi_client NOTIFY-12）。NULL は言語を送らない旧クライアントの購読で、日本語で送る。
ALTER TABLE "nagi"."push_subscriptions" ADD COLUMN IF NOT EXISTS "locale" text;
