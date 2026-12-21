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
 *                                                                      # --hint は元ネタのヒント（言葉と合わせて500文字まで）
 *                                                                      # --words は絵文字の言葉の元の表記（40文字まで）。表記ゆれとして照合に使う
 *
 * 解説を書けなかった絵文字（解説なし）:
 *   pnpm --filter nagi-appview emoji:explanations --unexplained        # 自動ではもう書かないものの一覧（通知より前に打ち切ったものも出る）
 *   pnpm --filter nagi-appview emoji:explanations --unexplained --all  # 順番待ち・再試行待ち・画像の読み取り待ちも含める
 *   pnpm --filter nagi-appview emoji:explanations --regenerate <uri> [--words "元の表記"] [--hint "元ネタ"]
 *
 * 利用者から報告が届いた解説（公開したまま）:
 *   pnpm --filter nagi-appview emoji:explanations --reported           # 報告の一覧（理由ごとの人数）
 *   pnpm --filter nagi-appview emoji:explanations --dismiss <uri>      # そのままにする（報告を閉じる）
 *   pnpm --filter nagi-appview emoji:explanations --withdraw <uri>     # 取り下げる（解説なしにし、却下として残す。書き直すなら続けて --regenerate）
 */
import { client } from "@bsky-affirmative-bot/database";
import { composeExplanationHint, EMOJI_EXPLANATION_WORDS_MAX } from "@bsky-affirmative-bot/shared-configs";
import {
  approveHeldExplanation,
  listHeldExplanations,
  listUnexplainedEmojis,
  regenerateHeldExplanation,
  regenerateUnexplainedEmoji,
  rejectHeldExplanation,
  totalSearchBudget,
  type ReviewOutcome,
} from "../src/services/emojiExplanationReview.js";
import {
  dismissExplanationReports,
  listReportedExplanations,
  parseExplanationHint,
  regenerateReportedExplanation,
  withdrawReportedExplanation,
} from "../src/services/emojiExplanationReports.js";

/** 値を取るフラグを args から抜き取る（値がほかのフラグや URI と混ざらないように）。 */
const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const [, value] = args.splice(index, 2);
  if (!value) throw new Error('Usage: --regenerate <at://...> [--words "元の表記"] [--hint "元ネタ"]');
  return value;
}
const words = option("--words");
if (words && words.length > EMOJI_EXPLANATION_WORDS_MAX)
  throw new Error(`--words は${EMOJI_EXPLANATION_WORDS_MAX}文字までです`);
const hint = parseExplanationHint(composeExplanationHint({ words, origin: option("--hint") }));

async function warnIfSearchesExhausted(): Promise<void> {
  const { used, limit, exhausted } = await totalSearchBudget();
  if (exhausted)
    console.log(
      `[WARN][emoji-explanations] 検索の累計が上限です（${used}/${limit}回）。上限を上げるまで、作り直しも順番待ちも進みません`,
    );
}

/** 解説なし・確認待ち・却下のものはそのまま、公開中のものは外して作り直す。 */
async function regenerate(uri: string): Promise<ReviewOutcome> {
  if ((await regenerateUnexplainedEmoji(uri, hint)) === "done") return "done";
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
  "not-pending": "この操作ができる状態ではありません（--all・--unexplained で状態を確認してください）",
  stale: "止めたあとで画像が差し替わっています。承認できません（新しい画像はワーカーが書き直します）",
};

try {
  const flag = Object.keys(ACTIONS).find((name) => args.includes(name)) as
    | keyof typeof ACTIONS
    | undefined;
  if (flag) {
    const uri = args[args.indexOf(flag) + 1];
    if (!uri?.startsWith("at://")) throw new Error(`Usage: ${flag} <at://...>`);
    const outcome = await ACTIONS[flag](uri);
    console.log(`[INFO][emoji-explanations] ${flag.slice(2)} ${uri}: ${MESSAGES[outcome]}`);
    if (outcome !== "done") process.exitCode = 1;
    else if (flag === "--regenerate") await warnIfSearchesExhausted();
  } else if (args.includes("--unexplained")) {
    const STATES = { failed: "解説なし", waiting: "順番待ち・再試行待ち", uncaptioned: "画像の読み取り待ち" } as const;
    const rows = await listUnexplainedEmojis();
    const count = (state: keyof typeof STATES) => rows.filter((row) => row.state === state).length;
    for (const row of rows) {
      if (row.state !== "failed" && !args.includes("--all")) continue;
      console.log(
        [
          `${STATES[row.state]}\t${row.name}\t${row.uri}\t検索 ${row.searches}回${row.failedAt ? `\t${row.failedAt}` : ""}`,
          ...row.reasons.map((reason) => `  理由: ${reason}`),
          ...(row.hint ? [`  添えたヒント: ${row.hint.replace(/\s+/g, " ")}`] : []),
        ].join("\n"),
      );
    }
    console.log(
      `[INFO][emoji-explanations] ${(["failed", "waiting", "uncaptioned"] as const)
        .map((state) => `${STATES[state]} ${count(state)}件`)
        .join("、")}`,
    );
    await warnIfSearchesExhausted();
  } else if (args.includes("--reported")) {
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
      args.includes("--all") ? ["pending", "rejected", "regenerate", "approved"] : ["pending"],
    );
    if (!rows.length) console.log("[INFO][emoji-explanations] 確認待ちはありません");
    for (const row of rows) {
      console.log(
        [
          `${row.heldAt}\t${row.status}${row.stale ? "（画像が差し替わった）" : ""}\t${row.name}\t${row.uri}`,
          ...row.reasons.map((reason) => `  理由: ${reason}`),
          ...(row.short && row.long
            ? [
                `  短い版 ja: ${row.short.ja}`,
                `  短い版 en: ${row.short.en}`,
                `  長い版 ja: ${row.long.ja}`,
                `  長い版 en: ${row.long.en}`,
              ]
            : []),
        ].join("\n"),
      );
    }
  }
} finally {
  await client.end();
}
