-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- 通報した人が自分にだけ見えなくした対象（MOD-06）と、運営の全体措置（API-19・API-20）。
CREATE TABLE IF NOT EXISTS "nagi"."report_hides" (
  "owner_did" text NOT NULL,
  "subject_type" text NOT NULL,
  "subject" text NOT NULL,
  "reactor_did" text DEFAULT '' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "report_hides_owner_did_subject_type_subject_reactor_did_pk"
    PRIMARY KEY ("owner_did", "subject_type", "subject", "reactor_did"),
  CONSTRAINT "nagi_report_hides_subject_type_check" CHECK ("subject_type" IN ('post', 'reaction', 'emoji'))
);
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
