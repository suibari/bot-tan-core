-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- Bluesky の過去投稿から感情グラフの初期表示を作る（nagi_client#365）。
-- 取り込みジョブ（1人1行）と、Bluesky 投稿ごとの採点結果（由来 source=bluesky）。
CREATE TABLE IF NOT EXISTS "nagi"."bluesky_mood_imports" (
  "did" text PRIMARY KEY NOT NULL,
  "state" text NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone,
  "error" text,
  "window_start" timestamp with time zone,
  "window_end" timestamp with time zone,
  "requested_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nagi_bluesky_mood_imports_state_idx" ON "nagi"."bluesky_mood_imports" USING btree ("state","requested_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nagi"."bluesky_post_moods" (
  "post_uri" text PRIMARY KEY NOT NULL,
  "did" text NOT NULL,
  "post_created_at" timestamp with time zone NOT NULL,
  "pending_text" text,
  "valence" smallint,
  "expressive" boolean DEFAULT false NOT NULL,
  "version" text,
  "scored_at" timestamp with time zone,
  CONSTRAINT "nagi_bluesky_post_moods_valence_range" CHECK ("valence" IS NULL OR "valence" BETWEEN -5 AND 5)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nagi_bluesky_post_moods_did_idx" ON "nagi"."bluesky_post_moods" USING btree ("did","post_created_at");
