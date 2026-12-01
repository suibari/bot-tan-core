-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- 本人の PDS の space に正本があるこっそり投稿の持ち主（行は nagi.posts）。
CREATE TABLE IF NOT EXISTS "nagi"."private_space_posts" (
  "uri" text PRIMARY KEY NOT NULL,
  "did" text NOT NULL,
  "rkey" text NOT NULL,
  "cid" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "nagi_private_space_posts_did_idx" ON "nagi"."private_space_posts" ("did");
