/**
 * 段階1を戻すときに、botたんの PDS に書いた絵文字の解説の写しを消す（bot-tan-core #384、決定13、
 * docs/emoji-explanation-records.md 5節）。**既定は数えて表示するだけで、何も消さない。**
 *
 * 手順（オーナーが行う。エージェントは本番で --apply を実行しない）:
 *   0. 調整ワーカーを止める（NAGI_EMOJI_EXPLANATION_RECORDS を false にして indexer を再起動）。
 *      動いたままだと、消したそばから書き直される。
 *   1. 段階2に入っていない（PDS がまだ正本でない）ことを確かめる。段階2の後は正本なので消さない。
 *      NAGI_EMOJI_EXPLANATION_SOURCE=pds なら、このスクリプトは止まる。
 *   2. 数える：pnpm --filter nagi-appview emoji:explanation-records:purge
 *      PDS の件数と、DB の公開の列から作ったあるべき状態の件数を出す。大きく違えば止めて調べる。
 *   3. 消す：pnpm --filter nagi-appview emoji:explanation-records:purge --apply --expect <2で数えた件数>
 *      件数が変わっていたら消さずに止まる。1件ずつ1秒あけて deleteRecord し、書いた印（emoji_explanation_records）も外す。
 *      公開の履歴（emoji_explanation_history）は AppView の記録なので残す。
 *   4. 消した後にもう一度 listRecords で数え、0件になったことを表示する。残っていれば件数を出して終了コード1。
 */
import { client, db, nagiEmojiExplanationRecords } from "@bsky-affirmative-bot/database";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { eq } from "drizzle-orm";
import { config } from "../src/config.js";
import { BotRepoClient } from "../src/services/botRepoClient.js";
import { desiredEmojiExplanations } from "../src/services/emojiExplanationRecords.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const expectIndex = args.indexOf("--expect");
const expected = expectIndex >= 0 ? Number(args[expectIndex + 1]) : undefined;
/** PDS とあるべき状態の件数の差がこれを超えたら、--apply でも止める。 */
const MISMATCH_TOLERANCE = (desired: number) => Math.max(5, Math.ceil(desired * 0.05));

if (!config.botDid) throw new Error("NAGI_BOT_DID がありません");
if (process.env.NAGI_EMOJI_EXPLANATION_SOURCE?.trim() === "pds")
  throw new Error("段階2（NAGI_EMOJI_EXPLANATION_SOURCE=pds）では PDS のレコードが正本なので消しません");
if (process.env.NAGI_EMOJI_EXPLANATION_RECORDS?.trim() === "true")
  console.warn("注意：この環境では NAGI_EMOJI_EXPLANATION_RECORDS=true です。調整ワーカーを止めてから消してください。");

const repo = new BotRepoClient({ did: config.botDid, password: process.env.NAGI_BOT_APP_PASSWORD ?? "" });
try {
  const [records, desired] = await Promise.all([
    repo.listAllRecords(NAGI.emojiExplanation),
    desiredEmojiExplanations(),
  ]);
  console.log(`PDS のレコード: ${records.length}件 / DB のあるべき状態: ${desired.size}件`);
  const gap = Math.abs(records.length - desired.size);
  if (gap > MISMATCH_TOLERANCE(desired.size))
    console.warn(`件数の差が ${gap}件あります。消す前に emoji:explanation-records:audit で中身を調べてください。`);
  if (!apply) {
    console.log("表示だけで終わります。消すときは --apply --expect <PDS の件数> を付けてください。");
  } else {
    if (expected === undefined || !Number.isInteger(expected)) throw new Error("--apply には --expect <件数> が要ります");
    if (expected !== records.length)
      throw new Error(`PDS の件数（${records.length}）が --expect（${expected}）と違うので消しません`);
    if (gap > MISMATCH_TOLERANCE(desired.size)) throw new Error("PDS と DB の件数が大きく違うので消しません");
    if (!process.env.NAGI_BOT_APP_PASSWORD) throw new Error("NAGI_BOT_APP_PASSWORD がありません");
    let deleted = 0;
    for (const record of records) {
      if (deleted) await new Promise((resolve) => setTimeout(resolve, 1_000));
      const rkey = record.uri.slice(record.uri.lastIndexOf("/") + 1);
      await repo.deleteRecord(NAGI.emojiExplanation, rkey);
      await db.delete(nagiEmojiExplanationRecords).where(eq(nagiEmojiExplanationRecords.rkey, rkey));
      deleted++;
      if (deleted % 50 === 0) console.log(`  ${deleted}/${records.length}`);
    }
    console.log(`消しました: ${deleted}件`);
    const remaining = await repo.listAllRecords(NAGI.emojiExplanation);
    console.log(`消した後の PDS のレコード: ${remaining.length}件`);
    if (remaining.length) {
      console.error("残っています。件数を記録して調べてください（調整ワーカーが動いていないか）。");
      process.exitCode = 1;
    }
  }
} finally {
  await client.end();
}
