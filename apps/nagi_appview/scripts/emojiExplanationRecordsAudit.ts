/**
 * 絵文字の解説レコードの全件の突き合わせ（bot-tan-core #384、docs/emoji-explanation-records.md 5節）。
 * **表示だけで、DB も PDS も書き換えない。**
 *
 * DB の公開の列から作ったあるべき状態（調整ワーカーと同じ desiredEmojiExplanations）と、botたんの PDS の
 * com.suibari.nagi.emojiExplanation（listRecords、認証不要）を突き合わせ、件数と食い違いを出す。
 * 段階1で書き終えた後に、一致を確かめるために回す。
 *
 *   pnpm --filter nagi-appview emoji:explanation-records:audit           # 件数と、食い違いの rkey / 絵文字の URI
 *   pnpm --filter nagi-appview emoji:explanation-records:audit --json    # JSON で出す
 */
import { client } from "@bsky-affirmative-bot/database";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { config } from "../src/config.js";
import { compareEmojiExplanationRecords } from "../src/ingest/emojiExplanationPublisher.js";
import { BotRepoClient } from "../src/services/botRepoClient.js";
import { desiredEmojiExplanations } from "../src/services/emojiExplanationRecords.js";

const asJson = process.argv.includes("--json");
if (!config.botDid) throw new Error("NAGI_BOT_DID がありません");

try {
  // 読むだけなのでログインしない（listRecords は認証不要）。
  const repo = new BotRepoClient({ did: config.botDid, password: "" });
  const [records, desired] = await Promise.all([
    repo.listAllRecords(NAGI.emojiExplanation),
    desiredEmojiExplanations(),
  ]);
  const result = compareEmojiExplanationRecords(desired, records);
  const summary = {
    collection: NAGI.emojiExplanation,
    onPds: records.length,
    desired: desired.size,
    matched: result.matched,
    unexpected: result.unexpected,
    missing: result.missing.map((item) => item.emojiUri),
    stale: result.stale.map((item) => item.emojiUri),
  };
  if (asJson) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`PDS のレコード: ${summary.onPds}件 / あるべき状態: ${summary.desired}件 / 一致: ${summary.matched}件`);
    console.log(`あるべきでないのにある: ${summary.unexpected.length}件`);
    for (const rkey of summary.unexpected) console.log(`  rkey ${rkey}`);
    console.log(`あるべきなのに無い: ${summary.missing.length}件`);
    for (const uri of summary.missing) console.log(`  ${uri}`);
    console.log(`中身が違う（書き遅れ）: ${summary.stale.length}件`);
    for (const uri of summary.stale) console.log(`  ${uri}`);
  }
  process.exitCode = summary.unexpected.length || summary.missing.length || summary.stale.length ? 1 : 0;
} finally {
  await client.end();
}
