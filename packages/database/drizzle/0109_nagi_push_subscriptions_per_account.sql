-- 1つの端末（endpoint）を、その端末で使った複数アカウントがそれぞれ購読できるようにする。
-- 既存は1 endpoint 1行なので、主キーを広げても既存行は一意のまま。
-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。

ALTER TABLE "nagi"."push_subscriptions" DROP CONSTRAINT IF EXISTS "push_subscriptions_pkey";
--> statement-breakpoint
ALTER TABLE "nagi"."push_subscriptions"
	ADD CONSTRAINT "push_subscriptions_endpoint_recipient_did_pk" PRIMARY KEY ("endpoint", "recipient_did");
