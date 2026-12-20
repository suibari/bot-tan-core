-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- アドカレのみんなの飾りとプレゼントカード（nagi_client SEASON-18〜21）。
CREATE TABLE IF NOT EXISTS "nagi"."advent_ornaments" (
  "year" integer NOT NULL,
  "did" text NOT NULL,
  "x" integer NOT NULL,
  "y" integer NOT NULL,
  "present_token" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "advent_ornaments_year_did_pk" PRIMARY KEY ("year", "did")
);
CREATE UNIQUE INDEX IF NOT EXISTS "nagi_advent_ornaments_present_token_idx" ON "nagi"."advent_ornaments" ("present_token");
CREATE INDEX IF NOT EXISTS "nagi_advent_ornaments_did_idx" ON "nagi"."advent_ornaments" ("did");
