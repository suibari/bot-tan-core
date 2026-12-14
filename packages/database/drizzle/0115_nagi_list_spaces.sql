-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- リスト限定投稿（nagi_client add-list-limited-posts）。
-- 投稿者のリスト限定の space から取り込んだ投稿と、その space の取り込みの状態。
ALTER TABLE "nagi"."posts" ADD COLUMN IF NOT EXISTS "list_only" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nagi"."list_spaces" (
  "owner_did" text PRIMARY KEY NOT NULL,
  "space_uri" text NOT NULL,
  "synced_at" timestamp with time zone,
  "last_error" text,
  "skipped_records" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
