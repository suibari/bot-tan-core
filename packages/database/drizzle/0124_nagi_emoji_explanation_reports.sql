-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- 利用者からの絵文字の解説の報告（nagi_client issue #480）。報告では解説を消さず、運営の確認の一覧に載せる。
CREATE TABLE IF NOT EXISTS "nagi"."emoji_explanation_reports" (
	"emoji_uri" text NOT NULL,
	"reporter_did" text NOT NULL,
	"explanation_cid" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dismissed_at" timestamp with time zone,
	CONSTRAINT "emoji_explanation_reports_emoji_uri_reporter_did_explanation_cid_pk" PRIMARY KEY("emoji_uri","reporter_did","explanation_cid")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nagi_emoji_explanation_reports_open_idx" ON "nagi"."emoji_explanation_reports" USING btree ("emoji_uri","explanation_cid","dismissed_at");
