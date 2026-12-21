/**
 * 確認待ちにした絵文字の解説（nagi_client #480）を一覧し、承認・却下・作り直しを選ぶ。
 * ふだんは Discord の通知のボタンで行う。ボタンが無い通知（discord_bot が落ちていた・古い通知）や、
 * 通知の無い絵文字を直すときにここを使う。
 *
 * 使い方:
 *   pnpm --filter nagi-appview emoji:explanations                      # 確認待ちの一覧
 *   pnpm --filter nagi-appview emoji:explanations --all                # 却下・作り直し・承認済みも含める
 *   pnpm --filter nagi-appview emoji:explanations --approve <uri>      # 公開する（止めた解説をそのまま出す）
 *   pnpm --filter nagi-appview emoji:explanations --reject <uri>       # 公開しない（解説なしのまま。同じ画像では作り直さない）
 *   pnpm --filter nagi-appview emoji:explanations --regenerate <uri> [--hint "元ネタ"]
 *                                                                      # 作り直す（Web 検索を最大2回使う）。公開中の解説なら、外して作り直す。
 *                                                                      # --hint は元ネタのヒント（500文字まで）。元の表記は「」で囲む
 *
 * 利用者から報告が届いた解説（公開したまま）:
 *   pnpm --filter nagi-appview emoji:explanations --reported           # 報告の一覧（理由ごとの人数）
 *   pnpm --filter nagi-appview emoji:explanations --dismiss <uri>      # そのままにする（報告を閉じる）
 *   pnpm --filter nagi-appview emoji:explanations --withdraw <uri>     # 取り下げる（解説なしにし、却下として残す。書き直すなら続けて --regenerate）
 */
import { client } from "@bsky-affirmative-bot/database";
import {
  approveHeldExplanation,
  listHeldExplanations,
  regenerateHeldExplanation,
  rejectHeldExplanation,
  type ReviewOutcome,
} from "../src/services/emojiExplanationReview.js";
import {
  dismissExplanationReports,
  listReportedExplanations,
  parseExplanationHint,
  regenerateReportedExplanation,
  withdrawReportedExplanation,
} from "../src/services/emojiExplanationReports.js";

const hintIndex = process.argv.indexOf("--hint");
if (hintIndex >= 0 && !process.argv[hintIndex + 1]) throw new Error('Usage: --regenerate <at://...> --hint "元ネタ"');
const hint = hintIndex >= 0 ? parseExplanationHint(process.argv[hintIndex + 1]) : undefined;

/** 確認待ち・却下のものはそのまま、公開中のものは外して作り直す。 */
async function regenerate(uri: string): Promise<ReviewOutcome> {
  const outcome = await regenerateHeldExplanation(uri, hint);
  if (outcome !== "not-pending") return outcome;
  return (await regenerateReportedExplanation(uri, hint)) === "done" ? "done" : outcome;
}

const ACTIONS = {
  "--approve": approveHeldExplanation,
  "--reject": rejectHeldExplanation,
  "--regenerate": regenerate,
  "--dismiss": dismissExplanationReports,
  "--withdraw": withdrawReportedExplanation,
} as const;

const MESSAGES: Record<ReviewOutcome, string> = {
  done: "done",
  "not-found": "この URI の絵文字はありません",
  "not-pending": "確認待ちではありません（--all で状態を確認してください）",
  stale: "止めたあとで画像が差し替わっています。承認できません（新しい画像はワーカーが書き直します）",
};

try {
  const args = process.argv.filter((_, index) => hintIndex < 0 || index !== hintIndex + 1);
  const flag = Object.keys(ACTIONS).find((name) => args.includes(name)) as
    | keyof typeof ACTIONS
    | undefined;
  if (flag) {
    const uri = args[args.indexOf(flag) + 1];
    if (!uri?.startsWith("at://")) throw new Error(`Usage: ${flag} <at://...>`);
    const outcome = await ACTIONS[flag](uri);
    console.log(`[INFO][emoji-explanations] ${flag.slice(2)} ${uri}: ${MESSAGES[outcome]}`);
    if (outcome !== "done") process.exitCode = 1;
  } else if (process.argv.includes("--reported")) {
    const rows = await listReportedExplanations();
    if (!rows.length) console.log("[INFO][emoji-explanations] 決めていない報告はありません");
    for (const row of rows) {
      const reasons = Object.entries(row.reasons)
        .map(([reason, count]) => `${reason} ${count}人`)
        .join("、");
      console.log(
        [
          `${row.firstReportedAt}\t報告（公開中）\t${row.name}\t${row.uri}`,
          `  理由: ${reasons}`,
          ...row.hints.map((text) => `  記入された元ネタ（未確認）: ${text.replace(/\s+/g, " ")}`),
          `  短い版 ja: ${row.short.ja}`,
          `  短い版 en: ${row.short.en}`,
          `  長い版 ja: ${row.long.ja}`,
          `  長い版 en: ${row.long.en}`,
        ].join("\n"),
      );
    }
  } else {
    const rows = await listHeldExplanations(
      process.argv.includes("--all") ? ["pending", "rejected", "regenerate", "approved"] : ["pending"],
    );
    if (!rows.length) console.log("[INFO][emoji-explanations] 確認待ちはありません");
    for (const row of rows) {
      console.log(
        [
          `${row.heldAt}\t${row.status}${row.stale ? "（画像が差し替わった）" : ""}\t${row.name}\t${row.uri}`,
          ...row.reasons.map((reason) => `  理由: ${reason}`),
          `  短い版 ja: ${row.short.ja}`,
          `  短い版 en: ${row.short.en}`,
          `  長い版 ja: ${row.long.ja}`,
          `  長い版 en: ${row.long.en}`,
        ].join("\n"),
      );
    }
  }
} finally {
  await client.end();
}
