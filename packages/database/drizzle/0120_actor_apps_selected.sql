-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- ほかの開発元のアプリのうち、本人がプロフィールに出すと選んだもの（nagi_client PROFILE-17）。
ALTER TABLE "nagi"."actor_apps" ADD COLUMN IF NOT EXISTS "selected" text[] DEFAULT '{}' NOT NULL;
