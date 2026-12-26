-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- アプリごとに、本人が既定から変えた表示の有無（nagi_client PROFILE-15・PROFILE-17）。{ "<アプリの id>": true | false }
ALTER TABLE "nagi"."actor_apps" ADD COLUMN IF NOT EXISTS "choices" jsonb DEFAULT '{}'::jsonb NOT NULL;
