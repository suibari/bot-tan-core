-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- 閉じたお知らせ（nagi_client UI-20）と、お知らせの Push の送信済み台帳（NOTIFY-13）。
CREATE TABLE IF NOT EXISTS "nagi"."announcement_closures" (
  "did" text NOT NULL,
  "announcement_id" text NOT NULL,
  "closed_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "announcement_closures_did_announcement_id_pk" PRIMARY KEY("did","announcement_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nagi"."announcement_pushes" (
  "announcement_id" text PRIMARY KEY NOT NULL,
  "started_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone
);
