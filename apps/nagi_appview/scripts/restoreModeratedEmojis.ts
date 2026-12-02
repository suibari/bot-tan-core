/**
 * 絵文字の判定を「候補の条件にだけ使う」方式（API-17）へ移すための一度きりの片付け。
 *
 * 1. 以前の判定で reject になり、行ごと消えた絵文字を元の PDS から取り直す。取り直した行は
 *    判定待ちになり、ワーカーが同じ内容の判定を使い回して候補から外す印を書く。使われた
 *    リアクション・本文・通知の表示が戻る。PDS で消えていれば何もしない。
 * 2. 判定導入（2026-09-02）より前に取り込まれ、未判定のまま legacy の印が付いた絵文字を
 *    判定待ちへ戻す。判定が終わるまで、他の人の候補には出ない。
 *
 * 使い方:
 *   pnpm --filter nagi-appview emoji:restore-moderated           # 件数を表示するだけ
 *   pnpm --filter nagi-appview emoji:restore-moderated --apply   # 実行
 */
import {
  client,
  db,
  nagiEmojis,
  nagiModerationDecisions,
} from "@bsky-affirmative-bot/database";
import { BLUEMOJI_ITEM } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, inArray, notExists, sql } from "drizzle-orm";
import { resolveEmoji } from "../src/services/emoji.js";

const apply = process.argv.includes("--apply");

const missing = await db
  .select({ uri: nagiModerationDecisions.uri, decision: nagiModerationDecisions.decision })
  .from(nagiModerationDecisions)
  .where(
    and(
      eq(nagiModerationDecisions.collection, BLUEMOJI_ITEM),
      inArray(nagiModerationDecisions.decision, ["reject-policy", "reject-invalid"]),
      notExists(
        db
          .select({ value: sql`1` })
          .from(nagiEmojis)
          .where(eq(nagiEmojis.uri, nagiModerationDecisions.uri)),
      ),
    ),
  );
const [{ legacy }] = await db
  .select({ legacy: sql<number>`count(*)::int` })
  .from(nagiEmojis)
  .where(eq(nagiEmojis.moderationVersion, "legacy"));

console.log("[INFO][emoji] rejected emojis missing from the index:", missing.length);
console.log("[INFO][emoji] legacy emojis waiting for their first judgement:", legacy);

if (!apply) {
  console.log("[INFO][emoji] dry run. Re-run with --apply to restore and re-queue.");
} else {
  let restored = 0;
  let absent = 0;
  for (const { uri } of missing) {
    const row = await resolveEmoji(uri);
    if (row) restored++;
    else absent++;
  }
  const requeued = await db
    .update(nagiEmojis)
    .set({ moderationVersion: null })
    .where(eq(nagiEmojis.moderationVersion, "legacy"))
    .returning({ uri: nagiEmojis.uri });
  console.log("[INFO][emoji] restored:", restored, "absent in PDS:", absent);
  console.log("[INFO][emoji] legacy re-queued for judgement:", requeued.length);
}
await client.end();
