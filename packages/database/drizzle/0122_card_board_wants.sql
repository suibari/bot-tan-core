-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- おすそわけボードの見直し（nagi_client issue #421、docs/zenkatsu.md 13.11〜13.12）。
-- 累計枚数は導入後に引いた分から数えるので、既存の行は 0 のまま埋め戻さない。
ALTER TABLE "nagi"."card_instances" ADD COLUMN IF NOT EXISTS "drawn_total" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nagi"."card_wants" (
  "did" text NOT NULL,
  "card_volume" integer NOT NULL,
  "card_number" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "card_wants_did_card_volume_card_number_pk" PRIMARY KEY("did","card_volume","card_number")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "nagi_card_wants_card_idx" ON "nagi"."card_wants" USING btree ("card_volume","card_number");
