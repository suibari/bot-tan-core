import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/nagi_activity_unit";
const { PgDialect } = await import("drizzle-orm/pg-core");
const { sql } = await import("drizzle-orm");
const { NAGI_ACTIVITY_WINDOW, nagiRecentlyActive } = await import("../src/nagiActivity.js");

const dialect = new PgDialect();

test("活動期間は暦の1ヶ月で、テーマ抽出（#408）とアプリ判定（#411）が同じ定義を引く", () => {
  assert.equal(NAGI_ACTIVITY_WINDOW, "1 month");
});

test("基準時刻を渡すと、Date ではなく ISO 文字列を timestamptz として送る", () => {
  const now = new Date("2026-12-16T00:00:00Z");
  const query = dialect.sqlToQuery(nagiRecentlyActive(sql`a.did`, now));
  assert.ok(query.params.length > 0);
  assert.ok(query.params.every((param) => !(param instanceof Date)), "params に Date が残っている");
  assert.ok(query.params.includes(now.toISOString()));
  assert.match(query.sql, /::timestamptz - interval '1 month'/);
  // 投稿・リアクションの両方で、取り込み時刻と作成日時の両方を見る。
  for (const column of ['"posts"."indexed_at"', '"posts"."record_created_at"', '"reactions"."indexed_at"', '"reactions"."created_at"'])
    assert.ok(query.sql.includes(column), column);
});

test("基準時刻を渡さなければ DB の now() を基準にし、パラメータを持たない", () => {
  const query = dialect.sqlToQuery(nagiRecentlyActive(sql`a.did`));
  assert.deepEqual(query.params, []);
  assert.match(query.sql, /now\(\) - interval '1 month'/);
});
