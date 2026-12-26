import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test, { after } from "node:test";

/**
 * fedi-bot が書くハートビートが、Drizzle と postgres.js の実ドライバを通って bot_state に入り、
 * biorhythm_server の公開 /health に fedi-bot / misskey-stream として出ることを確かめる。
 * bot-tan.com の Worker はこの /health を毎分読む（部品は ID で平らに読む）。
 */
const databaseUrl = process.env.BOT_MEMORY_TEST_DATABASE_URL;
if (databaseUrl) {
  assert.equal(new URL(databaseUrl).pathname, "/bot_memory_phase1_test");
  process.env.DATABASE_URL = databaseUrl;
  // 本番と同じく、URL は書かずに定期ポストの送り先で fedi を有効にする
  delete process.env.FEDI_BOT_SERVER_URL;
  process.env.SCHEDULED_POST_TARGETS = "bsky,nagi,fedi";
}

const database = databaseUrl ? await import("@bsky-affirmative-bot/database") : null;

const KEYS = ["health:fedi-bot", "health:misskey-stream"];
const removeKeys = async () => {
  const sql = database!.client;
  await sql`delete from affirmative_bot.bot_state where key in ${sql(KEYS)}`;
};

after(async () => {
  if (!database) return;
  await removeKeys();
  await database.client.end();
});

interface WirePart {
  id: string;
  state: string;
  lastError?: string;
}
interface WireTile {
  state: string;
  parts: WirePart[];
}

test("fedi-bot のハートビートと Misskey の切断が /health の部品に出る", { skip: !databaseUrl }, async () => {
  await removeKeys();
  const sql = database!.client;

  // fedi_bot_server が書くのと同じ呼び出し
  await database!.reportHeartbeat("fedi-bot");
  await database!.reportHealthFailure("misskey-stream", new Error("Misskey stream closed (code 1006)"));

  const rows = await sql<{ key: string }[]>`
    select key from affirmative_bot.bot_state where key in ${sql(KEYS)} order by key`;
  assert.deepEqual(rows.map((row) => row.key), KEYS);

  const express = (await import("express")).default;
  const { publicApi } = await import("../src/publicApi.js");
  const app = express();
  app.use(publicApi);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;

    const fedi = body.fedi as WireTile;
    assert.deepEqual(
      fedi.parts.map((part) => [part.id, part.state]),
      [
        ["fedi-bot", "ok"],
        ["misskey-stream", "down"],
      ],
    );
    assert.equal(fedi.parts[1]!.lastError, "Misskey stream closed (code 1006)");
    // 上流（Misskey）の切断で fedi タイル自体は悪くしない
    assert.equal(fedi.state, "ok");

    // Worker と同じく、全タイルの部品を ID で平らに読んでも重ならない
    const ids = Object.values(body)
      .filter((tile): tile is WireTile => Boolean(tile) && typeof tile === "object" && Array.isArray((tile as WireTile).parts))
      .flatMap((tile) => tile.parts.map((part) => part.id));
    assert.equal(ids.filter((id) => id === "fedi-bot").length, 1);
    assert.equal(ids.filter((id) => id === "misskey-stream").length, 1);
    assert.equal(new Set(ids).size, ids.length);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
