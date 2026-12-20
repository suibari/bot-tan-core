-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- 投稿・リアクション・絵文字のミュート（MOD-06）と、運営の全体措置（API-19・API-20）。
-- 通報時に「自分には表示しない」を選んだ投稿・リアクション・絵文字は、ミュートの種類として持つ（MOD-06）。
ALTER TYPE "nagi"."mute_subject_type" ADD VALUE IF NOT EXISTS 'post';
--> statement-breakpoint
ALTER TYPE "nagi"."mute_subject_type" ADD VALUE IF NOT EXISTS 'reaction';
--> statement-breakpoint
ALTER TYPE "nagi"."mute_subject_type" ADD VALUE IF NOT EXISTS 'emoji';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "nagi"."operator_actions" (
  "target_type" text NOT NULL,
  "target_key" text NOT NULL,
  "action" text NOT NULL,
  "actor" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "operator_actions_target_type_target_key_pk" PRIMARY KEY ("target_type", "target_key"),
  CONSTRAINT "nagi_operator_actions_target_check" CHECK (
    ("target_type" = 'post' AND "action" IN ('blur', 'hide'))
    OR ("target_type" IN ('reaction', 'emoji') AND "action" = 'hide')
    OR ("target_type" = 'emoji_author' AND "action" = 'exclude')
  )
);
