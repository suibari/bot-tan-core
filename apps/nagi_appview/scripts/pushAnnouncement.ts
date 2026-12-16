/**
 * 重要なお知らせを Push する（NOTIFY-13）。クライアントのデプロイを確かめてから、手で1回だけ実行する。
 *
 *   pnpm --filter nagi-appview announcement:push <id>                     文面と対象の端末数を見る（送らない）
 *   pnpm --filter nagi-appview announcement:push <id> --only did:plc:xxx  自分の端末で確かめる
 *   pnpm --filter nagi-appview announcement:push <id> --send              全員へ送る（取り消せない）
 *
 * --send は、オーナーが端末で文面を読み、id を打ち込んだときだけ送る。自動処理やエージェントからは送れない。
 * 文面は公開中の https://nagi.suibari.com/announcements.json から読む。--origin で変えられる。
 */
import { initializeDatabases } from "@bsky-affirmative-bot/database";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fetchPushable, pushAnnouncement } from "../src/services/announcementPush.js";
import { buildAnnouncementPushPayload } from "../src/services/pushPayload.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    send: { type: "boolean", default: false },
    only: { type: "string" },
    origin: { type: "string", default: "https://nagi.suibari.com" },
  },
});
const [id] = positionals;
if (
  positionals.length !== 1 ||
  (values.send && values.only !== undefined) ||
  (values.only !== undefined && !values.only.startsWith("did:"))
) {
  console.error("usage: announcement:push <id> [--only <did> | --send] [--origin <url>]");
  process.exit(1);
}

// 確認を飛ばすオプションは作らない。
async function confirmSend(): Promise<void> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(
    "この文面で全員へ送ります。取り消せません。送るならお知らせの id を入力してください: ",
  );
  prompt.close();
  if (answer.trim() !== id) throw new Error("id が違うので、送りませんでした");
}

try {
  if (values.send && !(process.stdin.isTTY && process.stdout.isTTY))
    throw new Error("--send は、オーナーが端末で直接実行したときだけ使えます");
  const announcement = await fetchPushable(values.origin, id!);
  for (const locale of ["ja", "en"] as const)
    console.log(locale, buildAnnouncementPushPayload(announcement, locale));
  if (values.send) await confirmSend();
  await initializeDatabases();
  const result = await pushAnnouncement(
    announcement,
    values.send
      ? { mode: "send" }
      : values.only
        ? { mode: "test", onlyDid: values.only }
        : { mode: "dry-run" },
  );
  console.log(result);
  if (!values.send && !values.only) console.log("送っていません。全員へ送るには --send を付けます。");
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
