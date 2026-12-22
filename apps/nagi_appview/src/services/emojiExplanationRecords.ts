import { cidForCbor } from "@atproto/common";
import {
  db,
  nagiEmojiExplanationHistory,
  nagiEmojis,
} from "@bsky-affirmative-bot/database";
import {
  NAGI,
  emojiExplanationRkey,
  type EmojiExplanationText,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { activeAuthorVisibility } from "../queries/postVisibility.js";
import { suggestableEmoji } from "./emoji.js";

/**
 * botたんの PDS に置く絵文字の解説レコード（com.suibari.nagi.emojiExplanation）の「あるべき状態」と中身
 * （bot-tan-core #384、docs/emoji-explanation-records.md 3〜4節）。
 *
 * あるべき状態を作るのは desiredEmojiExplanations の1か所だけ。作り元は「公開したい解説」（desired_*、#385）で、
 * 条件は API（getEmojiExplanations の publishableExplanation）と同じものを、公開したい解説の列に当てる。
 * 正本が db のときは公開したい解説と公開の列は同じ中身なので、段階1の写しと同じレコードになる。
 */

// drizzle のトランザクションもこの形を満たす。
type Executor = Pick<typeof db, "select" | "insert" | "update" | "delete">;

export type EmojiExplanationRecord = {
  $type: typeof NAGI.emojiExplanation;
  subject: { uri: string; cid: string };
  short: EmojiExplanationText;
  long: EmojiExplanationText;
  createdAt: string;
};

export type ExplanationContent = {
  emojiUri: string;
  /** 解説を書いたときの画像の cid。 */
  subjectCid: string;
  short: EmojiExplanationText;
  long: EmojiExplanationText;
  /** 解説を書いた時刻（書き込んだ時刻ではない）。同じ解説なら同じ cid になるように。 */
  writtenAt: Date;
};

export type DesiredExplanation = ExplanationContent & {
  rkey: string;
  record: EmojiExplanationRecord;
  /** record の cid。PDS が返す cid と同じになる。 */
  cid: string;
};

/** レコードの中身。根拠・検索回数・確認の記録・生成器の版・更新時刻は入れない（3節）。 */
export function emojiExplanationRecord(content: ExplanationContent): EmojiExplanationRecord {
  return {
    $type: NAGI.emojiExplanation,
    subject: { uri: content.emojiUri, cid: content.subjectCid },
    short: { ja: content.short.ja, en: content.short.en },
    long: { ja: content.long.ja, en: content.long.en },
    createdAt: content.writtenAt.toISOString(),
  };
}

export async function emojiExplanationRecordCid(content: ExplanationContent): Promise<string> {
  return (await cidForCbor(emojiExplanationRecord(content))).toString();
}

/**
 * 解説を書いた時刻。この列を足す前に書いた解説は、各行の登録時刻（indexed_at）にする（2026-12-22 オーナー決定）。
 * indexed_at は取り込み直しでも変わらないので、cid は安定する。
 */
export const explanationWrittenAt = sql<Date>`coalesce(${nagiEmojis.explanationWrittenAt}, ${nagiEmojis.indexedAt})`.mapWith(
  nagiEmojis.indexedAt,
);

/** 公開したい解説を書いた時刻。列を足す前の解説は、公開の列の書いた時刻（無ければ登録時刻）と同じにする。 */
const desiredWrittenAt = sql<Date>`coalesce(${nagiEmojis.desiredWrittenAt}, ${nagiEmojis.explanationWrittenAt}, ${nagiEmojis.indexedAt})`.mapWith(
  nagiEmojis.indexedAt,
);

/**
 * レコードを置いてよい（4節の条件）。publishableExplanation と同じ条件を、公開の列ではなく公開したい解説に当てる。
 * 正本が pds のときは公開の列が取り込みを待っているので、公開の列を見るとレコードを作れない。
 */
const wantedExplanation = and(
  suggestableEmoji,
  isNotNull(nagiEmojis.desiredShortJa),
  isNotNull(nagiEmojis.desiredShortEn),
  isNotNull(nagiEmojis.desiredLongJa),
  isNotNull(nagiEmojis.desiredLongEn),
  eq(nagiEmojis.desiredCid, nagiEmojis.cid),
  activeAuthorVisibility(nagiEmojis.did),
)!;

/**
 * あるべき状態（4節）。返すのは、レコードを置いてよい絵文字だけ（1つでも条件から外れたものは含めない＝消す）。
 * 条件：行がある・判定が allow・作者のアカウントが有効・公開したい解説がある・その解説の cid が今の画像の cid と同じ。
 * uris を渡すとその絵文字だけを調べる。
 */
export async function desiredEmojiExplanations(
  executor: Executor = db,
  uris?: readonly string[],
): Promise<Map<string, DesiredExplanation>> {
  if (uris && !uris.length) return new Map();
  const rows = await executor
    .select({
      uri: nagiEmojis.uri,
      subjectCid: nagiEmojis.desiredCid,
      shortJa: nagiEmojis.desiredShortJa,
      shortEn: nagiEmojis.desiredShortEn,
      longJa: nagiEmojis.desiredLongJa,
      longEn: nagiEmojis.desiredLongEn,
      writtenAt: desiredWrittenAt,
    })
    .from(nagiEmojis)
    .where(and(wantedExplanation, uris ? inArray(nagiEmojis.uri, [...uris]) : undefined));
  const desired = new Map<string, DesiredExplanation>();
  for (const row of rows) {
    if (!row.subjectCid || !row.shortJa || !row.shortEn || !row.longJa || !row.longEn) continue;
    const content: ExplanationContent = {
      emojiUri: row.uri,
      subjectCid: row.subjectCid,
      short: { ja: row.shortJa, en: row.shortEn },
      long: { ja: row.longJa, en: row.longEn },
      writtenAt: row.writtenAt,
    };
    desired.set(row.uri, {
      ...content,
      rkey: emojiExplanationRkey(row.uri),
      record: emojiExplanationRecord(content),
      cid: await emojiExplanationRecordCid(content),
    });
  }
  return desired;
}

/**
 * 公開の履歴へ1行足す（4節）。その絵文字で直前に公開した版と record_cid が同じなら足さない
 * （判定の一時的な変更・作者の一時停止からの復帰で同じ cid に戻っただけ）。足すときは、前の版の replaced_at を埋める。
 * 足したら true。
 */
export async function appendExplanationHistory(
  executor: Executor,
  input: {
    emojiUri: string;
    recordCid: string;
    subjectCid: string;
    short: EmojiExplanationText;
    long: EmojiExplanationText;
    now?: Date;
  },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const [latest] = await executor
    .select({ recordCid: nagiEmojiExplanationHistory.recordCid })
    .from(nagiEmojiExplanationHistory)
    .where(eq(nagiEmojiExplanationHistory.emojiUri, input.emojiUri))
    .orderBy(desc(nagiEmojiExplanationHistory.publishedAt), desc(nagiEmojiExplanationHistory.id))
    .limit(1);
  if (latest?.recordCid === input.recordCid) return false;
  await executor
    .update(nagiEmojiExplanationHistory)
    .set({ replacedAt: now })
    .where(
      and(
        eq(nagiEmojiExplanationHistory.emojiUri, input.emojiUri),
        isNull(nagiEmojiExplanationHistory.replacedAt),
      ),
    );
  await executor.insert(nagiEmojiExplanationHistory).values({
    emojiUri: input.emojiUri,
    recordCid: input.recordCid,
    subjectCid: input.subjectCid,
    shortJa: input.short.ja,
    shortEn: input.short.en,
    longJa: input.long.ja,
    longEn: input.long.en,
    publishedAt: now,
  });
  return true;
}

/**
 * 運営が取り下げた版に印を付ける（決定12）。前の解説として本文を返さなくするため。
 * withdrawReportedExplanation が、公開の列を外すのと同じトランザクションで呼ぶ。印を付けた行数を返す
 * （まだ PDS に書いていなかった版は履歴に無いので0。調整ワーカーは取り下げ後の状態を見て履歴に足さない）。
 */
export async function markExplanationWithdrawn(
  executor: Executor,
  emojiUri: string,
  recordCid: string,
  now = new Date(),
): Promise<number> {
  const rows = await executor
    .update(nagiEmojiExplanationHistory)
    .set({ withdrawnAt: now })
    .where(
      and(
        eq(nagiEmojiExplanationHistory.emojiUri, emojiUri),
        eq(nagiEmojiExplanationHistory.recordCid, recordCid),
        isNull(nagiEmojiExplanationHistory.withdrawnAt),
      ),
    )
    .returning({ id: nagiEmojiExplanationHistory.id });
  return rows.length;
}
