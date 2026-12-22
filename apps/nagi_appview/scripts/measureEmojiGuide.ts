// えもじずかん（getEmojiGuide）の API を手元で待ち受け、読み取り専用の DB 接続で何回か呼んで時間を測る（nagi_client #481）。
//
//   NAGI_MEASURE_DATABASE_URL=postgres://... pnpm --filter nagi-appview exec tsx scripts/measureEmojiGuide.ts [回数] [popularLimit]
//
// 本番 DB に向けてもよいように、接続そのものを読み取り専用にする（default_transaction_read_only=on を
// 接続パラメータで送り、効いていることを確かめてから呼ぶ）。書き込みが紛れ込めばエラーで止まる。
// 公開 API の app だけを 127.0.0.1 で待ち受ける（Jetstream やワーカーは起動しない）。1回目は集計を
// 数えるところから、2回目からは持っている集計で返す。インターネット越しの往復は含まない。
const raw = process.env.NAGI_MEASURE_DATABASE_URL;
if (!raw) {
  console.error("NAGI_MEASURE_DATABASE_URL を指定してください");
  process.exit(1);
}
const url = new URL(raw);
url.searchParams.set("default_transaction_read_only", "on");
url.searchParams.set("statement_timeout", "60000");
process.env.DATABASE_URL = url.toString();
const runs = Number(process.argv[2] ?? 5);
const popularLimit = Number(process.argv[3] ?? 30);

const { client } = await import("@bsky-affirmative-bot/database");
const { createPublicApp } = await import("../src/app.js");
const server = createPublicApp().listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const { port } = server.address() as { port: number };
const endpoint = `http://127.0.0.1:${port}/xrpc/com.suibari.nagi.getEmojiGuide?recentLimit=6&popularLimit=${popularLimit}`;
try {
  const [mode] = await client`show default_transaction_read_only`;
  if (mode?.default_transaction_read_only !== "on") throw new Error("読み取り専用の接続になっていません");
  for (let i = 1; i <= runs; i++) {
    const started = performance.now();
    const response = await fetch(endpoint);
    const body = await response.text();
    const ms = performance.now() - started;
    if (!response.ok) throw new Error(`${response.status}: ${body}`);
    const guide = JSON.parse(body) as { recent: unknown[]; popular: unknown[] };
    console.log(
      `run ${i}: ${response.status} ${ms.toFixed(1)}ms recent=${guide.recent.length} popular=${guide.popular.length} ${Buffer.byteLength(body)}B`,
    );
  }
} finally {
  server.close();
  await client.end();
}
