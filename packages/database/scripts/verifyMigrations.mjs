// drizzle/ のマイグレーションを、使い捨てのDBで2つの経路から確かめる（#348）。
//
//   1. 空DB: migrate で全部適用でき、もう一度流しても何もしない。
//   2. 既存DB（push 時代のDBの模擬）: ベースラインまでを migrate を通さず流したDBへ、
//      printMigrationMarkSql.mjs と同じ印を入れると、migrate はベースラインを飛ばして成功する。
//      印が無ければ失敗すること、ベースラインの行だけでも足りることも確かめる。
//
// 接続先は MIGRATION_VERIFY_ADMIN_URL（作成・削除の権限があるロール）。DATABASE_URL は使わない。
// 自分で作った名前のDBだけを作って消す。既存のDBには触らない。ローカル以外の接続先は断る。
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { buildMarkSql, DRIZZLE_DIR, MIGRATIONS_TABLE, marksThrough, readJournal } from "./migrationMarks.mjs";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const MIGRATE_TIMEOUT_MS = 180_000;

const adminUrl = process.env.MIGRATION_VERIFY_ADMIN_URL;
if (!adminUrl) {
  console.error("MIGRATION_VERIFY_ADMIN_URL が必要（例: postgres://postgres:postgres@127.0.0.1:5432/postgres）");
  process.exit(2);
}
const admin = new URL(adminUrl);
if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(admin.hostname)) {
  console.error(`ローカル以外（${admin.hostname}）では実行しない`);
  process.exit(2);
}

const entries = readJournal();
const baselineMarks = marksThrough(entries);
const lastSnapshot = JSON.parse(
  readFileSync(path.join(DRIZZLE_DIR, "meta", `${String(entries.length - 1).padStart(4, "0")}_snapshot.json`), "utf8"),
);
const expectedTables = Object.keys(lastSnapshot.tables).length;

const suffix = `${process.pid}_${Date.now()}`;
const created = [];
const failures = [];
const adminSql = postgres(adminUrl, { max: 1, onnotice: () => {} });

function dbUrl(name) {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function createDb(label) {
  const name = `bt_migrate_${label}_${suffix}`;
  await adminSql.unsafe(`CREATE DATABASE "${name}"`);
  created.push(name);
  return name;
}

async function withDb(name, fn) {
  const sql = postgres(dbUrl(name), { max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

function migrate(name) {
  const result = spawnSync(path.join(PACKAGE_DIR, "node_modules", ".bin", "drizzle-kit"), ["migrate", "--config=./drizzle.config.cjs"], {
    cwd: PACKAGE_DIR,
    env: { ...process.env, DATABASE_URL: dbUrl(name) },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: MIGRATE_TIMEOUT_MS,
    encoding: "utf8",
  });
  return { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}`, signal: result.signal };
}

async function applyDirectly(name, migrations) {
  await withDb(name, async (sql) => {
    for (const migration of migrations) {
      for (const statement of migration.sql.split("--> statement-breakpoint")) {
        if (statement.trim()) await sql.unsafe(statement);
      }
    }
  });
}

async function state(name) {
  return withDb(name, async (sql) => {
    const [{ tables }] = await sql`
      SELECT count(*)::int AS tables FROM information_schema.tables
      WHERE table_schema IN ('public', 'affirmative_bot', 'nagi') AND table_type = 'BASE TABLE'`;
    const [{ exists }] = await sql`SELECT to_regclass(${MIGRATIONS_TABLE}) IS NOT NULL AS exists`;
    const [{ legacy }] = await sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS legacy`;
    const marks = exists ? await sql.unsafe(`SELECT hash, created_at::text AS created_at FROM ${MIGRATIONS_TABLE} ORDER BY id`) : [];
    const extensions = (await sql`SELECT extname FROM pg_extension ORDER BY extname`).map((row) => row.extname);
    return { tables, marks, extensions, legacy };
  });
}

function check(label, condition, detail = "") {
  if (condition) {
    console.log(`ok   ${label}`);
  } else {
    console.log(`FAIL ${label}${detail ? `\n${detail}` : ""}`);
    failures.push(label);
  }
}

function tail(output) {
  return output.split("\n").filter((line) => line.trim()).slice(-15).join("\n");
}

try {
  // 1. 空DB
  {
    const name = await createDb("fresh");
    const first = migrate(name);
    check("空DB: migrate が成功する", first.ok, tail(first.output));
    const afterFirst = await state(name);
    check(`空DB: テーブルが ${expectedTables} 件できる`, afterFirst.tables === expectedTables, `実際: ${afterFirst.tables}`);
    check("空DB: 拡張 vector・pg_trgm ができる", ["vector", "pg_trgm"].every((ext) => afterFirst.extensions.includes(ext)));
    check(`空DB: 記録は ${MIGRATIONS_TABLE} にあり、既定の drizzle スキーマは使わない`, !afterFirst.legacy);
    check(`空DB: 印が journal と同じ ${entries.length} 行`, afterFirst.marks.length === entries.length);
    check(
      "空DB: 印の hash が SQL ファイルの sha256 と一致する",
      afterFirst.marks.every((mark, index) => mark.hash === entries[index]?.hash),
    );
    const second = migrate(name);
    const afterSecond = await state(name);
    check("空DB: 再実行が成功し、何も増えない（冪等）", second.ok && afterSecond.marks.length === entries.length && afterSecond.tables === expectedTables, tail(second.output));
  }

  // 2. 既存DB（印なし）: ベースラインの作成と衝突して失敗するはず
  {
    const name = await createDb("nomark");
    await applyDirectly(name, baselineMarks);
    const result = migrate(name);
    check("既存DB・印なし: migrate は失敗する（印が必要であることの確認）", !result.ok);
  }

  // 3. 既存DB＋ベースラインの行だけ: created_at の最大値しか見ないので、これでも飛ばせる
  {
    const name = await createDb("baselineonly");
    await applyDirectly(name, baselineMarks);
    await withDb(name, (sql) => sql.unsafe(buildMarkSql(baselineMarks.slice(-1))));
    const result = migrate(name);
    const after = await state(name);
    check(
      "既存DB・ベースラインの行だけ: migrate が成功する",
      result.ok && after.tables === expectedTables && after.marks.length === 1 + entries.length - baselineMarks.length,
      tail(result.output),
    );
  }

  // 4. 既存DB＋手順書どおりの印（拡張 custom ＋ ベースライン）
  {
    const name = await createDb("existing");
    await applyDirectly(name, baselineMarks);
    const markSql = buildMarkSql(baselineMarks);
    await withDb(name, (sql) => sql.unsafe(markSql));
    await withDb(name, (sql) => sql.unsafe(markSql));
    const marked = await state(name);
    check(`既存DB: 印の SQL を2回流しても ${baselineMarks.length} 行のまま`, marked.marks.length === baselineMarks.length);
    const first = migrate(name);
    const afterFirst = await state(name);
    check(
      "既存DB: migrate がベースラインまでを飛ばして成功する（以降のマイグレーションだけ適用）",
      first.ok && afterFirst.tables === expectedTables && afterFirst.marks.length === entries.length,
      tail(first.output),
    );
    const second = migrate(name);
    const afterSecond = await state(name);
    check("既存DB: 再実行も成功し、何も増えない", second.ok && afterSecond.marks.length === entries.length, tail(second.output));
  }

  // 5. 印の SQL はベースライン相当でないDBを断る
  {
    const name = await createDb("empty");
    let refused = false;
    try {
      await withDb(name, (sql) => sql.unsafe(buildMarkSql(baselineMarks)));
    } catch {
      refused = true;
    }
    const after = await state(name);
    check("印の SQL: テーブルの無いDBでは失敗し、何も作らない", refused && after.marks.length === 0);
  }
} catch (error) {
  console.error(error);
  failures.push("予期しない例外");
} finally {
  for (const name of created) {
    await adminSql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch((error) => {
      console.error(`後片付けに失敗: ${name}`, error);
    });
  }
  await adminSql.end();
}

if (failures.length) {
  console.error(`\n${failures.length} 件失敗`);
  process.exit(1);
}
console.log("\nマイグレーションの検証はすべて成功");
