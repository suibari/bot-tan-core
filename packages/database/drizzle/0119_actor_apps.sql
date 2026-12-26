-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- プロフィールに出す「使っているアプリ」の判定結果と、本人の「表示しない」の設定（nagi_client PROFILE-13・PROFILE-15）。
CREATE TABLE IF NOT EXISTS "nagi"."actor_apps" (
  "did" text PRIMARY KEY NOT NULL,
  "hidden" boolean DEFAULT false NOT NULL,
  "last_used" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "checked_at" timestamp with time zone
);
