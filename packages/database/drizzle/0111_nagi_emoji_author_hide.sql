-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- 作者単位の措置を「本人以外の候補から外す」から「作者の絵文字すべての全体非表示」に変えた
-- （nagi_client change unify-emoji-moderation、API-20）。既存の exclude の記録も全体非表示として扱う。
ALTER TABLE "nagi"."operator_actions" DROP CONSTRAINT IF EXISTS "nagi_operator_actions_target_check";
--> statement-breakpoint
ALTER TABLE "nagi"."operator_actions" ADD CONSTRAINT "nagi_operator_actions_target_check" CHECK (
  ("target_type" = 'post' AND "action" IN ('blur', 'hide'))
  OR ("target_type" IN ('reaction', 'emoji') AND "action" = 'hide')
  OR ("target_type" = 'emoji_author' AND "action" IN ('hide', 'exclude'))
);
--> statement-breakpoint
UPDATE "nagi"."operator_actions" SET "action" = 'hide' WHERE "target_type" = 'emoji_author' AND "action" = 'exclude';
