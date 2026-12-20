// 既存DB（push 時代に作った本番・開発DB）へ「ここまで適用済み」の印を入れるための共通処理。
//
// drizzle の migrate は記録表（drizzle.config.cjs の migrations、bot_tan_drizzle.__drizzle_migrations）の created_at の最大値だけを見て、
// それより journal の when が新しいマイグレーションを適用する（hash は照合しない）。
// そのため、ベースラインまでの行を入れておけば、ベースラインの CREATE TABLE は走らない。
// hash は記録として drizzle と同じ方法（SQL ファイル全体の sha256）で入れる。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DRIZZLE_DIR = fileURLToPath(new URL("../drizzle/", import.meta.url));

// 記録表の場所は drizzle.config.cjs の migrations が正本。
const { migrations } = createRequire(import.meta.url)("../drizzle.config.cjs");
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
if (!IDENTIFIER.test(migrations?.schema ?? "") || !IDENTIFIER.test(migrations?.table ?? "")) {
  throw new Error("drizzle.config.cjs の migrations.schema / migrations.table が不正");
}
export const MIGRATIONS_SCHEMA = migrations.schema;
export const MIGRATIONS_TABLE = `${migrations.schema}.${migrations.table}`;

/** 印を入れる前に、そのDBがベースライン相当であることを確かめる目印。 */
const REQUIRED_RELATIONS = [
  "affirmative_bot.followers",
  "affirmative_bot.bot_memory_documents",
  "nagi.posts",
  "nagi.registrations",
];
const REQUIRED_EXTENSIONS = ["vector", "pg_trgm"];

export function readJournal(drizzleDir = DRIZZLE_DIR) {
  const journal = JSON.parse(readFileSync(path.join(drizzleDir, "meta", "_journal.json"), "utf8"));
  return journal.entries.map((entry) => {
    const sqlText = readFileSync(path.join(drizzleDir, `${entry.tag}.sql`)).toString();
    return {
      tag: entry.tag,
      when: entry.when,
      hash: createHash("sha256").update(sqlText).digest("hex"),
      sql: sqlText,
    };
  });
}

/** 印を入れる対象。既定は名前が `_baseline` で終わるマイグレーションまで（拡張の custom を含む）。 */
export function marksThrough(entries, throughTag) {
  const target = throughTag ?? entries.find((entry) => entry.tag.endsWith("_baseline"))?.tag;
  const index = entries.findIndex((entry) => entry.tag === target);
  if (index < 0) throw new Error(`journal に ${target ?? "_baseline"} が見つからない`);
  return entries.slice(0, index + 1);
}

/**
 * 印を入れる SQL。1トランザクションで、何度流しても同じ結果になる。
 * 目印のテーブル・拡張が無いDB、すでにベースラインより新しい印があるDBでは何もせず失敗する。
 */
export function buildMarkSql(marks) {
  for (const mark of marks) {
    if (!/^[0-9a-f]{64}$/.test(mark.hash) || !Number.isSafeInteger(mark.when)) {
      throw new Error(`不正な印: ${mark.tag}`);
    }
  }
  const last = marks.at(-1);
  const relationChecks = REQUIRED_RELATIONS.map(
    (name) =>
      `  IF to_regclass('${name}') IS NULL THEN RAISE EXCEPTION 'ベースライン相当ではない: ${name} が無い'; END IF;`,
  ).join("\n");
  const extensionChecks = REQUIRED_EXTENSIONS.map(
    (name) =>
      `  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = '${name}') THEN RAISE EXCEPTION '拡張 ${name} が無い'; END IF;`,
  ).join("\n");
  const inserts = marks
    .map(
      (mark) =>
        `-- ${mark.tag}\n` +
        `INSERT INTO ${MIGRATIONS_TABLE} (hash, created_at)\n` +
        `SELECT '${mark.hash}', ${mark.when}\n` +
        `WHERE NOT EXISTS (SELECT 1 FROM ${MIGRATIONS_TABLE} WHERE hash = '${mark.hash}');`,
    )
    .join("\n");
  return `BEGIN;
SET LOCAL lock_timeout = '10s';
DO $$
BEGIN
${relationChecks}
${extensionChecks}
END $$;
CREATE SCHEMA IF NOT EXISTS ${MIGRATIONS_SCHEMA};
CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
  id SERIAL PRIMARY KEY,
  hash text NOT NULL,
  created_at bigint
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ${MIGRATIONS_TABLE} WHERE created_at > ${last.when}) THEN
    RAISE EXCEPTION 'ベースラインより新しい印がすでにある。手順を確認すること';
  END IF;
END $$;
${inserts}
COMMIT;
`;
}
