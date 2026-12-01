-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- Fediverse（Misskey）版botたんのフォロワー（docs/fedi-bot.md）。
CREATE TABLE IF NOT EXISTS "affirmative_bot"."fedi_followers" (
  "user_id" text PRIMARY KEY NOT NULL,
  "acct" text NOT NULL,
  "reply_freq" integer DEFAULT 100 NOT NULL,
  "last_replied_at" timestamp with time zone,
  "last_fortune_at" timestamp with time zone,
  "last_analyze_at" timestamp with time zone,
  "question_note_id" text,
  "last_whimsical_note_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
