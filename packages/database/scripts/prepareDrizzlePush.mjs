import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import postgres from "postgres";

const envPath = fileURLToPath(new URL("../../../.env", import.meta.url));
dotenv.config({ path: path.resolve(envPath) });

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required");
}

const sql = postgres(process.env.DATABASE_URL, { max: 1 });

try {
  const result = await sql.begin(async (tx) => {
    // デプロイをロック待ちのまま停滞させない。失敗時はトランザクション全体が戻り、
    // drizzle-kit push へ進まないため、利用が落ち着いてから安全に再実行できる。
    await tx`SET LOCAL lock_timeout = '10s'`;

    const [tables] = await tx`
      SELECT
        to_regclass('nagi.bookmark_folders')::text AS folders,
        to_regclass('nagi.bookmarks')::text AS bookmarks
    `;
    if (!tables?.folders || !tables?.bookmarks) return "not-created";

    const primaryKeys = await tx`
      SELECT
        constraint_row.conname,
        constraint_row.contype,
        array_agg(attribute.attname ORDER BY key_column.ordinality) AS columns
      FROM pg_constraint AS constraint_row
      JOIN pg_class AS table_row ON table_row.oid = constraint_row.conrelid
      JOIN pg_namespace AS schema_row ON schema_row.oid = table_row.relnamespace
      JOIN unnest(constraint_row.conkey) WITH ORDINALITY AS key_column(attnum, ordinality)
        ON true
      JOIN pg_attribute AS attribute
        ON attribute.attrelid = table_row.oid
        AND attribute.attnum = key_column.attnum
      WHERE schema_row.nspname = 'nagi'
        AND table_row.relname = 'bookmark_folders'
        AND constraint_row.contype = 'p'
      GROUP BY constraint_row.conname, constraint_row.contype
    `;
    const idPrimaryKey = primaryKeys.find(
      (row) =>
        row.contype === "p" &&
        row.columns.length === 1 &&
        row.columns[0] === "id",
    );
    if (idPrimaryKey) return "already-compatible";

    // drizzle-kit 自身の順序では、外部キーを戻してから参照先PKを削除して失敗する。
    // FKを外した状態で旧キーを削除し、UUIDの単一PKを作ってからFKを戻す。
    // UUID重複があればPK追加が失敗し、トランザクション全体がロールバックされる。
    await tx`LOCK TABLE "nagi"."bookmarks", "nagi"."bookmark_folders" IN ACCESS EXCLUSIVE MODE`;
    await tx`ALTER TABLE "nagi"."bookmarks" DROP CONSTRAINT IF EXISTS "nagi_bookmarks_folder_fk"`;
    for (const key of primaryKeys) {
      await tx`ALTER TABLE "nagi"."bookmark_folders" DROP CONSTRAINT ${tx(key.conname)}`;
    }
    await tx`ALTER TABLE "nagi"."bookmark_folders" DROP CONSTRAINT IF EXISTS "nagi_bookmark_folders_owner_id_unique"`;
    await tx`DROP INDEX IF EXISTS "nagi"."nagi_bookmark_folders_owner_id_idx"`;
    await tx`ALTER TABLE "nagi"."bookmark_folders" ADD CONSTRAINT "bookmark_folders_pkey" PRIMARY KEY ("id")`;
    await tx`
      ALTER TABLE "nagi"."bookmarks"
      ADD CONSTRAINT "nagi_bookmarks_folder_fk"
      FOREIGN KEY ("folder_id")
      REFERENCES "nagi"."bookmark_folders" ("id")
      ON DELETE CASCADE ON UPDATE NO ACTION
    `;
    return "normalized";
  });

  if (result === "normalized") {
    console.log(
      "[drizzle:prepare] Normalized bookmark folder uniqueness for safe schema push.",
    );
  } else {
    console.log("[drizzle:prepare] Bookmark schema is already compatible.");
  }

  const recommendationResult = await sql.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '10s'`;
    const [existing] = await tx`
      SELECT
        to_regclass('nagi.news_reasons')::text AS reasons,
        EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'nagi' AND table_name = 'news_reasons' AND column_name = 'keyword'
        ) AS has_keyword,
        EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'nagi' AND table_name = 'news_reasons' AND column_name = 'genre'
        ) AS has_genre
    `;
    if (!existing?.reasons || existing.has_genre || !existing.has_keyword)
      return "already-compatible";

    // drizzle-kit に drop/add と誤認させず、旧い具体語の判定だけを破棄して列を改名する。
    await tx`LOCK TABLE "nagi"."news_reasons" IN ACCESS EXCLUSIVE MODE`;
    await tx`DELETE FROM "nagi"."news_reasons"`;
    await tx`ALTER TABLE "nagi"."news_reasons" RENAME COLUMN "keyword" TO "genre"`;
    await tx`
      UPDATE "nagi"."actors"
         SET "themes_checked_at" = NULL,
             "news_reasons_checked_at" = NULL
    `;
    return "renamed";
  });
  console.log(
    recommendationResult === "renamed"
      ? "[drizzle:prepare] Reset news recommendations for genre matching."
      : "[drizzle:prepare] News recommendation schema is already compatible.",
  );

  // 利用登録（nagi.registrations）を導入する初回だけ、既存の利用者を登録済みとして移す。
  // drizzle-kit push に作らせると空のテーブルができ、デプロイ直後から全員の書き込みが
  // 取り込まれなくなる。表を作るのと移行を同じトランザクションで行い、2回目以降は触らない
  // （毎回移すと、退会した人や PDS に profile を直接書いただけの人まで登録し直してしまう）。
  const registrationResult = await sql.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '10s'`;
    const [existing] = await tx`
      SELECT
        to_regclass('nagi.registrations')::text AS registrations,
        to_regclass('nagi.profiles')::text AS profiles
    `;
    if (existing?.registrations) return "already-created";
    // 新しい DB（CI など）は drizzle-kit push に作らせる。移す利用者もいない。
    if (!existing?.profiles) return "not-created";
    await tx`
      CREATE TABLE "nagi"."registrations" (
        "did" text PRIMARY KEY NOT NULL,
        "registered_at" timestamp with time zone DEFAULT now() NOT NULL,
        "terms_version" text NOT NULL,
        "profile_uri" text
      )
    `;
    const profiles = await tx`
      INSERT INTO "nagi"."registrations" ("did", "registered_at", "terms_version", "profile_uri")
      SELECT "did", "created_at", 'legacy',
             'at://' || "did" || '/com.suibari.nagi.profile/self'
        FROM "nagi"."profiles"
      ON CONFLICT ("did") DO NOTHING
    `;
    // botたん自身もニュースや返信を書くので、念のため登録しておく。本番の botたん は profile を
    // 持っているので上の移行で入り、ここは何もしない。AppView は NAGI_BOT_DID を判定から外している。
    const botDid = process.env.NAGI_BOT_DID;
    if (botDid) {
      await tx`
        INSERT INTO "nagi"."registrations" ("did", "terms_version")
        VALUES (${botDid}, 'bot')
        ON CONFLICT ("did") DO NOTHING
      `;
    }
    return `created:${profiles.count}`;
  });
  console.log(
    registrationResult.startsWith("created:")
      ? `[drizzle:prepare] Created nagi.registrations with ${registrationResult.slice(8)} existing users.`
      : registrationResult === "already-created"
        ? "[drizzle:prepare] nagi.registrations already exists."
        : "[drizzle:prepare] nagi.registrations will be created by drizzle-kit push.",
  );

  // Push購読の主キーを endpoint から (endpoint, recipient_did) へ広げる。drizzle-kit push は
  // 主キーの付け替えを「データ消失の恐れ」として確認を求め、デプロイが止まる。既存は
  // 1 endpoint 1行なので広げても一意のまま。drizzle-kit と同じ制約名で先に付け替えておく。
  const pushSubscriptionResult = await sql.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '10s'`;
    const [table] = await tx`
      SELECT to_regclass('nagi.push_subscriptions')::text AS push_subscriptions
    `;
    if (!table?.push_subscriptions) return "not-created";
    // 判定から付け替えまで他のスキーマ変更を待たせる。付け替え済みなら通常の読み書きは止めない。
    await tx`LOCK TABLE "nagi"."push_subscriptions" IN SHARE UPDATE EXCLUSIVE MODE`;
    const primaryKeys = await tx`
      SELECT
        constraint_row.conname,
        array_agg(attribute.attname ORDER BY key_column.ordinality) AS columns
      FROM pg_constraint AS constraint_row
      JOIN pg_class AS table_row ON table_row.oid = constraint_row.conrelid
      JOIN pg_namespace AS schema_row ON schema_row.oid = table_row.relnamespace
      JOIN unnest(constraint_row.conkey) WITH ORDINALITY AS key_column(attnum, ordinality)
        ON true
      JOIN pg_attribute AS attribute
        ON attribute.attrelid = table_row.oid
        AND attribute.attnum = key_column.attnum
      WHERE schema_row.nspname = 'nagi'
        AND table_row.relname = 'push_subscriptions'
        AND constraint_row.contype = 'p'
      GROUP BY constraint_row.conname
    `;
    const compatible = primaryKeys.some(
      (row) =>
        row.columns.length === 2 &&
        row.columns[0] === "endpoint" &&
        row.columns[1] === "recipient_did",
    );
    if (compatible) return "already-compatible";

    for (const key of primaryKeys) {
      await tx`ALTER TABLE "nagi"."push_subscriptions" DROP CONSTRAINT ${tx(key.conname)}`;
    }
    await tx`
      ALTER TABLE "nagi"."push_subscriptions"
      ADD CONSTRAINT "push_subscriptions_endpoint_recipient_did_pk"
      PRIMARY KEY ("endpoint", "recipient_did")
    `;
    return "widened";
  });
  console.log(
    pushSubscriptionResult === "widened"
      ? "[drizzle:prepare] Widened push subscription primary key to (endpoint, recipient_did)."
      : pushSubscriptionResult === "already-compatible"
        ? "[drizzle:prepare] Push subscription primary key is already compatible."
        : "[drizzle:prepare] nagi.push_subscriptions will be created by drizzle-kit push.",
  );
} finally {
  await sql.end();
}
