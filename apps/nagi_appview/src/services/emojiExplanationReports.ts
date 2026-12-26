import { db, nagiEmojiExplanationReports, nagiEmojis } from "@bsky-affirmative-bot/database";
import { BLUEMOJI_ITEM, type EmojiExplanationText } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  EMOJI_EXPLANATION_DESCRIPTION_MAX,
  EMOJI_EXPLANATION_HINT_MAX,
  EMOJI_EXPLANATION_PHRASE_MAX,
} from "@bsky-affirmative-bot/shared-configs";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { ApiError, rateLimitedError } from "../middleware/errors.js";
import { reportRetryAfterMs, takeReportSlot } from "../queries/reports.js";
import { suggestableEmoji } from "./emoji.js";
import {
  extraSearchAllowance,
  previousDescription,
  REGENERATE_EXTRA_SEARCHES,
  type ExplanationReview,
  type RegenerationNotes,
} from "./emojiExplanationReview.js";
import { notifyEmojiExplanationReported } from "./moderation/notify.js";
import {
  emojiExplanationRecordCid,
  explanationWrittenAt,
  markExplanationWithdrawn,
} from "./emojiExplanationRecords.js";
import { hiddenExplanationSet } from "./emojiExplanationSource.js";

/**
 * 利用者からの絵文字の解説の報告（nagi_client #480、2026-12-21 オーナー決定）。
 *
 * - 報告で解説は消さない。公開中の解説はそのまま返し、運営の確認の一覧（scripts/emojiExplanationReview.ts）に載せる。
 * - ログインが要る（requiredServiceAuth）。1人が同じ絵文字の同じ解説に送れるのは1件で、送り直すと理由と元ネタの記入を置き換える。
 *   運営が「そのまま」と決めた報告は、同じ人が送り直しても開き直さない。
 * - 送信の枠は通報（createReport）と共通で、1人1時間10件まで。
 * - 正しい元ネタを任意で書ける（hint、500文字まで）。運営が見て、作り直しのヒントに使うかを決める。
 *   記入だけでは何も作り直さない。
 * - Discord へは、その解説に最初の報告が届いたときと、2件目以降でもまだ届いていない元ネタが書かれたときに
 *   知らせる。決めていない報告に同じ内容があれば知らせない。連投は上の送信の枠で止める。
 */
export const EXPLANATION_REPORT_REASONS = ["wrongOrigin", "hurtful", "other"] as const;
export type ExplanationReportReason = (typeof EXPLANATION_REPORT_REASONS)[number];

export function parseExplanationReportInput(body: unknown): {
  emoji: string;
  reason: ExplanationReportReason;
  hint?: string;
} {
  const value = (body ?? {}) as { emoji?: unknown; reason?: unknown; hint?: unknown };
  const emoji = value.emoji;
  const match = typeof emoji === "string" ? /^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/.exec(emoji) : null;
  if (match?.[2] !== BLUEMOJI_ITEM)
    throw new ApiError(400, "invalid_request", "emoji must be a Bluemoji URI");
  if (!EXPLANATION_REPORT_REASONS.includes(value.reason as ExplanationReportReason))
    throw new ApiError(400, "invalid_request", "reason is invalid");
  const hint = parseExplanationHint(value.hint);
  return {
    emoji: emoji as string,
    reason: value.reason as ExplanationReportReason,
    ...(hint ? { hint } : {}),
  };
}

/** 元ネタのヒント。前後の空白を落とし、空なら無いものとして扱う。長すぎれば切らずに断る。 */
export const parseExplanationHint = (value: unknown) => optionalText("hint", value, EMOJI_EXPLANATION_HINT_MAX);

/**
 * 作り直しで運営が書く正しい言葉。利用者の報告には無い欄で、報告の記入（hint）から自動で入れない。
 * 1行の言葉なので、改行は空白にする。
 */
export const parseExplanationPhrase = (value: unknown) =>
  optionalText("phrase", value, EMOJI_EXPLANATION_PHRASE_MAX)?.replace(/\s+/g, " ");

/** 作り直しで運営が書く描写・使う場面。正しい言葉と同じく、報告の記入から自動で入れない。 */
export const parseExplanationDescription = (value: unknown) =>
  optionalText("description", value, EMOJI_EXPLANATION_DESCRIPTION_MAX)?.replace(/\s+/g, " ");

function optionalText(name: string, value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ApiError(400, "invalid_request", `${name} must be a string`);
  const text = value.trim();
  if ([...text].length > max)
    throw new ApiError(400, "invalid_request", `${name} must be ${max} characters or fewer`);
  return text || undefined;
}

/** 全角半角・大小・空白だけの違いは同じ内容とみなす。 */
const sameHint = (a: string, b: string) => {
  const fold = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  return fold(a) === fold(b);
};

/** 公開中の解説（いまの画像について書いたもの）。報告できるのはこれだけ。 */
async function publishedExplanation(uri: string) {
  const [row] = await db
    .select({
      uri: nagiEmojis.uri,
      name: nagiEmojis.name,
      cid: nagiEmojis.cid,
      shortJa: nagiEmojis.explanationShortJa,
      shortEn: nagiEmojis.explanationShortEn,
      longJa: nagiEmojis.explanationLongJa,
      longEn: nagiEmojis.explanationLongEn,
      sources: nagiEmojis.explanationSources,
      writtenAt: explanationWrittenAt,
    })
    .from(nagiEmojis)
    .where(
      and(
        eq(nagiEmojis.uri, uri),
        suggestableEmoji,
        eq(nagiEmojis.explanationCid, nagiEmojis.cid),
        sql`${nagiEmojis.explanationShortJa} is not null and ${nagiEmojis.explanationLongJa} is not null`,
      ),
    )
    .limit(1);
  return row;
}

export async function reportEmojiExplanation(
  viewerDid: string,
  body: unknown,
): Promise<Record<string, never>> {
  const input = parseExplanationReportInput(body);
  const explanation = await publishedExplanation(input.emoji);
  if (!explanation) throw new ApiError(404, "not_found", "Explanation not found");
  if (!takeReportSlot(viewerDid))
    throw rateLimitedError(
      "rate_limited",
      "Too many reports. Please try again later.",
      reportRetryAfterMs(viewerDid),
    );

  const open = and(
    eq(nagiEmojiExplanationReports.emojiUri, input.emoji),
    eq(nagiEmojiExplanationReports.explanationCid, explanation.cid),
    isNull(nagiEmojiExplanationReports.dismissedAt),
  );
  const notify = await db.transaction(async (tx) => {
    // 同じ解説への報告を直列にし、「最初の1件」を1度だけ数える。
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${input.emoji} ${explanation.cid}`}))`);
    const before = await tx
      .select({ hint: nagiEmojiExplanationReports.hint })
      .from(nagiEmojiExplanationReports)
      .where(open);
    const written = await tx
      .insert(nagiEmojiExplanationReports)
      .values({
        emojiUri: input.emoji,
        reporterDid: viewerDid,
        explanationCid: explanation.cid,
        reason: input.reason,
        hint: input.hint,
      })
      .onConflictDoUpdate({
        target: [
          nagiEmojiExplanationReports.emojiUri,
          nagiEmojiExplanationReports.reporterDid,
          nagiEmojiExplanationReports.explanationCid,
        ],
        // 元ネタを書かずに送り直しても、前に書いたものは残す。
        set: { reason: input.reason, ...(input.hint ? { hint: input.hint } : {}), updatedAt: sql`now()` },
        // 運営が「そのまま」と決めた報告は開き直さない。
        setWhere: isNull(nagiEmojiExplanationReports.dismissedAt),
      })
      .returning({ uri: nagiEmojiExplanationReports.emojiUri });
    // 閉じた報告への送り直しは書き込まれず、知らせもしない。
    const newHint =
      !!input.hint && !before.some((row) => row.hint && sameHint(row.hint, input.hint!));
    return written.length > 0 && (before.length === 0 || newHint);
  });
  if (notify) {
    await notifyEmojiExplanationReported({
      uri: explanation.uri,
      name: explanation.name,
      cid: explanation.cid,
      reason: input.reason,
      hint: input.hint,
      short: { ja: explanation.shortJa!, en: explanation.shortEn! },
      long: { ja: explanation.longJa!, en: explanation.longEn! },
    }).catch((error) => console.error("[ERROR][emoji-explanation-report] notify failed", error));
  }
  return {};
}

export type ReportedExplanation = {
  uri: string;
  name: string;
  cid: string;
  short: EmojiExplanationText;
  long: EmojiExplanationText;
  /** 理由ごとの、報告した人の数。運営の確認用で、API には出さない。 */
  reasons: Partial<Record<ExplanationReportReason, number>>;
  /** 報告した人が書いた元ネタ（重複は1つにまとめる）。 */
  hints: string[];
  firstReportedAt: string;
};

/** 運営の確認の一覧：公開中の解説のうち、まだ決めていない報告があるもの。 */
export async function listReportedExplanations(): Promise<ReportedExplanation[]> {
  const rows = await db
    .select({
      uri: nagiEmojis.uri,
      name: nagiEmojis.name,
      cid: nagiEmojis.cid,
      shortJa: nagiEmojis.explanationShortJa,
      shortEn: nagiEmojis.explanationShortEn,
      longJa: nagiEmojis.explanationLongJa,
      longEn: nagiEmojis.explanationLongEn,
      reason: nagiEmojiExplanationReports.reason,
      reporters: sql<number>`count(*)::int`,
      hints: sql<string[] | null>`array_agg(distinct ${nagiEmojiExplanationReports.hint}) filter (where ${nagiEmojiExplanationReports.hint} is not null)`,
      firstReportedAt: sql<string>`min(${nagiEmojiExplanationReports.createdAt})::text`,
    })
    .from(nagiEmojiExplanationReports)
    .innerJoin(
      nagiEmojis,
      and(
        eq(nagiEmojis.uri, nagiEmojiExplanationReports.emojiUri),
        eq(nagiEmojis.explanationCid, nagiEmojiExplanationReports.explanationCid),
        eq(nagiEmojis.cid, nagiEmojiExplanationReports.explanationCid),
      ),
    )
    .where(isNull(nagiEmojiExplanationReports.dismissedAt))
    .groupBy(nagiEmojis.uri, nagiEmojiExplanationReports.reason)
    .orderBy(desc(sql`min(${nagiEmojiExplanationReports.createdAt})`));
  const byUri = new Map<string, ReportedExplanation>();
  for (const row of rows) {
    if (!row.shortJa || !row.shortEn || !row.longJa || !row.longEn) continue;
    const entry = byUri.get(row.uri) ?? {
      uri: row.uri,
      name: row.name,
      cid: row.cid,
      short: { ja: row.shortJa, en: row.shortEn },
      long: { ja: row.longJa, en: row.longEn },
      reasons: {},
      hints: [],
      firstReportedAt: row.firstReportedAt,
    };
    entry.reasons[row.reason as ExplanationReportReason] = row.reporters;
    entry.hints = [...new Set([...entry.hints, ...(row.hints ?? [])])];
    if (row.firstReportedAt < entry.firstReportedAt) entry.firstReportedAt = row.firstReportedAt;
    byUri.set(row.uri, entry);
  }
  return [...byUri.values()];
}

export type ReportOutcome = "done" | "not-found";

async function closeReports(uri: string, cid: string) {
  await db
    .update(nagiEmojiExplanationReports)
    .set({ dismissedAt: sql`now()` })
    .where(
      and(
        eq(nagiEmojiExplanationReports.emojiUri, uri),
        eq(nagiEmojiExplanationReports.explanationCid, cid),
        isNull(nagiEmojiExplanationReports.dismissedAt),
      ),
    );
}

/** そのまま：解説は公開のまま、いまの報告を閉じる。 */
export async function dismissExplanationReports(uri: string): Promise<ReportOutcome> {
  const explanation = await publishedExplanation(uri);
  if (!explanation) return "not-found";
  await closeReports(uri, explanation.cid);
  return "done";
}

/** 公開中の解説を外し、確認の記録に status で残す。報告は閉じる。 */
async function takeDown(
  uri: string,
  review: Pick<ExplanationReview, "status" | "reasons" | "hint" | "phrase" | "description">,
  extraSearches: number,
): Promise<ReportOutcome> {
  const explanation = await publishedExplanation(uri);
  if (!explanation) return "not-found";
  const now = new Date().toISOString();
  const record: Omit<ExplanationReview, "extraSearches"> = {
    ...review,
    cid: explanation.cid,
    short: { ja: explanation.shortJa!, en: explanation.shortEn! },
    long: { ja: explanation.longJa!, en: explanation.longEn! },
    sources: explanation.sources,
    heldAt: now,
    decidedAt: now,
  };
  // 取り下げなら、公開の履歴の今の版に印を付ける（決定12）。調整ワーカーが履歴へ足すときもこの絵文字の行を
  // 読み直すので、行の更新と同じトランザクションで付ければ、印の付け漏れは起きない。
  const withdrawn = review.status === "rejected";
  const recordCid = withdrawn
    ? await emojiExplanationRecordCid({
        emojiUri: uri,
        subjectCid: explanation.cid,
        short: record.short!,
        long: record.long!,
        writtenAt: explanation.writtenAt,
      })
    : undefined;
  const rows = await db.transaction(async (tx) => {
    const updated = await tx
      .update(nagiEmojis)
      .set({
        // 隠す方向は、正本が pds でも PDS の削除の取り込みを待たず、公開の列もその場で空にする
        // （#385、2026-12-22 オーナー決定）。公開したい解説も空にするので、調整ワーカーがレコードを消す。
        // ワーカーはいまの画像の解説が無い絵文字を拾う。却下の間は explanationOnHold が止め、
        // 作り直し（regenerate）なら次の tick 以降に書き直す。
        ...hiddenExplanationSet(),
        // これまでの作り直しで足した検索の上限は引き継ぐ。
        explanationReview: sql`${JSON.stringify(record)}::jsonb
          || jsonb_build_object('extraSearches', ${extraSearchAllowance} + ${extraSearches}::int)`,
      })
      .where(
        and(
          eq(nagiEmojis.uri, uri),
          eq(nagiEmojis.cid, explanation.cid),
          // 同時に押されたら、先に外したほうだけを効かせる。
          eq(nagiEmojis.explanationCid, explanation.cid),
        ),
      )
      .returning({ uri: nagiEmojis.uri });
    if (updated.length && recordCid) await markExplanationWithdrawn(tx, uri, recordCid);
    return updated;
  });
  if (!rows.length) return "not-found";
  await closeReports(uri, explanation.cid);
  return "done";
}

/**
 * 取り下げ：公開中の解説を外し、却下（rejected）として確認の記録に残す。同じ画像では作り直さず、
 * 書き直すときは作り直し（`--regenerate`、Discord の「作り直す」）を選ぶ。報告は閉じる。
 */
export async function withdrawReportedExplanation(uri: string): Promise<ReportOutcome> {
  const explanation = await publishedExplanation(uri);
  // 取り下げてから作り直すときの初期値にするため、前回の描写は残す（通知には中身が無い）。
  const description = explanation && (await previousDescription(uri, explanation.cid));
  return takeDown(
    uri,
    {
      status: "rejected",
      reasons: ["利用者の報告を受けて運営が取り下げた"],
      ...(description ? { description } : {}),
    },
    0,
  );
}

/**
 * 公開中の解説の作り直し：取り下げと作り直しを一度に行う。書き直せるまで解説は出ない
 * （間違いと分かった解説を出し続けない）。notes は運営が確かめて添えた元ネタのヒントと正しい言葉。
 */
export const regenerateReportedExplanation = (uri: string, notes: RegenerationNotes = {}): Promise<ReportOutcome> =>
  takeDown(
    uri,
    {
      status: "regenerate",
      reasons: ["運営が公開中の解説の作り直しを選んだ"],
      ...(notes.hint ? { hint: notes.hint } : {}),
      ...(notes.phrase ? { phrase: notes.phrase } : {}),
      ...(notes.description ? { description: notes.description } : {}),
    },
    REGENERATE_EXTRA_SEARCHES,
  );
