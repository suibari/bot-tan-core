-- 通常のデプロイは drizzle-kit push。このSQLは手動適用用の記録。
-- アドカレのカードを書いた人が全データ削除をしたら、日付だけを残して本人の列を消す（nagi_client SEASON-16）。
ALTER TABLE "nagi"."advent_cards" ADD COLUMN IF NOT EXISTS "withdrawn_at" timestamp with time zone;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "did" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "post_uri" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "post_cid" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "title_ja" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "title_en" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "comment_ja" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "comment_en" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "display_name" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" ALTER COLUMN "handle" DROP NOT NULL;
ALTER TABLE "nagi"."advent_cards" DROP CONSTRAINT IF EXISTS "nagi_advent_cards_author_present";
ALTER TABLE "nagi"."advent_cards" ADD CONSTRAINT "nagi_advent_cards_author_present" CHECK (
  "withdrawn_at" IS NOT NULL OR ("did" IS NOT NULL AND "post_uri" IS NOT NULL
    AND "post_cid" IS NOT NULL AND "title_ja" IS NOT NULL AND "title_en" IS NOT NULL
    AND "comment_ja" IS NOT NULL AND "comment_en" IS NOT NULL
    AND "display_name" IS NOT NULL AND "handle" IS NOT NULL)
);

-- スキーマの反映後に1度だけ流す。この変更より前に全データ削除をした人の、公開済みのカードを抜け殻にする。
-- 全データ削除は actors と registrations の行を両方消すので、両方無い DID を退会済みとみなす。
-- 公開前のカードはワーカーの選出が公開の1時間前のため、反映時点では考えなくてよい。
UPDATE "nagi"."advent_cards" AS c
   SET "did" = NULL, "post_uri" = NULL, "post_cid" = NULL,
       "title_ja" = NULL, "title_en" = NULL, "comment_ja" = NULL, "comment_en" = NULL,
       "display_name" = NULL, "handle" = NULL, "avatar_cid" = NULL,
       "withdrawn_at" = now()
 WHERE c."withdrawn_at" IS NULL
   AND c."publish_at" <= now()
   AND NOT EXISTS (SELECT 1 FROM "nagi"."actors" a WHERE a."did" = c."did")
   AND NOT EXISTS (SELECT 1 FROM "nagi"."registrations" r WHERE r."did" = c."did");
DELETE FROM "nagi"."advent_read_states" AS s
 WHERE NOT EXISTS (SELECT 1 FROM "nagi"."actors" a WHERE a."did" = s."did")
   AND NOT EXISTS (SELECT 1 FROM "nagi"."registrations" r WHERE r."did" = s."did");
