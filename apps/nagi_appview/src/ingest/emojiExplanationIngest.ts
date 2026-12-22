import { db, nagiEmojis } from "@bsky-affirmative-bot/database";
import {
  NAGI,
  emojiExplanationRkey,
  type EmojiExplanationText,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { eq, sql } from "drizzle-orm";
import { config } from "../config.js";
import { suggestableEmoji } from "../services/emoji.js";
import { appendExplanationHistory } from "../services/emojiExplanationRecords.js";
import { emojiExplanationSource } from "../services/emojiExplanationSource.js";
import { STALE_EMOJI_EMBEDDING } from "../services/emojiSearchText.js";

/**
 * botたんの解説レコード（com.suibari.nagi.emojiExplanation）の取り込み（#385、docs/emoji-explanation-records.md 5節）。
 * Jetstream・ensurePdsRecord・照合（reconcileRepo）のどれから届いても applyMutation がここを呼ぶ。
 *
 * - 取り込むのは botたん（NAGI_BOT_DID）のリポジトリのものだけ（applyMutation の入口で捨てる）。
 * - 正本が pds のときは、ここだけが公開の列を書く。次を全部満たすときだけ公開する。
 *   - rkey が subject の絵文字から決まる値と同じ（同じ絵文字に2件目のレコードを作らせない）。
 *   - 絵文字の行があり、判定が allow（suggestableEmoji）で、subject.cid が今の画像の cid と同じ。
 *   - 公開したい解説と中身が同じ。公開したい解説が空なら、運営の確認がいまの画像に何も決めていない
 *     （DB を失って PDS から作り直すとき）。取り下げ・作り直しの後に遅れて届いた古いレコードで、
 *     解説を蘇らせないため。
 *   満たさないレコードが今の公開の元なら、公開の列を空にする（隠す方向は待たない）。
 *   公開したら、cid が変わったときだけ公開の履歴に1行足す（appendExplanationHistory）。
 * - 正本が db のときは公開の列を書かない。公開の列と中身が同じレコードだけを出典（uri・cid）として覚える。
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type EmojiExplanationRecord = {
  subject: { uri: string; cid: string };
  short: EmojiExplanationText;
  long: EmojiExplanationText;
  createdAt: string;
};

/**
 * 公開の解説の文が変わった（空になったときも含む）。埋め込み文の材料は公開の列の解説の
 * 短い版（#380）なので、埋め込みは消さずに版だけを古くし、EmbeddingWorker に作り直させる
 * （作り直すまでは前の埋め込みで意味検索に出続ける）。公開の列を書いたのと同じ
 * トランザクションで呼ぶこと。
 */
export async function onExplanationTextChanged(tx: Tx, emojiUri: string): Promise<void> {
  await tx.update(nagiEmojis).set({ ...STALE_EMOJI_EMBEDDING }).where(eq(nagiEmojis.uri, emojiUri));
}

const sameText = (
  a: { shortJa: string | null; shortEn: string | null; longJa: string | null; longEn: string | null },
  record: Pick<EmojiExplanationRecord, "short" | "long">,
) =>
  a.shortJa === record.short.ja &&
  a.shortEn === record.short.en &&
  a.longJa === record.long.ja &&
  a.longEn === record.long.en;

const clearedPublic = {
  explanationShortJa: null,
  explanationShortEn: null,
  explanationLongJa: null,
  explanationLongEn: null,
  explanationCid: null,
  explanationWrittenAt: null,
  explanationRecordUri: null,
  explanationRecordCid: null,
};

/** このレコードが今の公開の元になっている絵文字から外す。pds なら公開の列も空にする。 */
async function detachRecord(tx: Tx, uri: string): Promise<void> {
  const pds = emojiExplanationSource() === "pds";
  const rows = await tx
    .update(nagiEmojis)
    .set(pds ? clearedPublic : { explanationRecordUri: null, explanationRecordCid: null })
    .where(eq(nagiEmojis.explanationRecordUri, uri))
    .returning({ uri: nagiEmojis.uri });
  if (pds) for (const row of rows) await onExplanationTextChanged(tx, row.uri);
}

export async function removeEmojiExplanationRecord(tx: Tx, uri: string): Promise<void> {
  await detachRecord(tx, uri);
}

export async function indexEmojiExplanationRecord(
  tx: Tx,
  { uri, cid, record }: { uri: string; cid: string; record: EmojiExplanationRecord },
): Promise<void> {
  const emojiUri = record.subject.uri;
  if (uri !== `at://${config.botDid}/${NAGI.emojiExplanation}/${emojiExplanationRkey(emojiUri)}`) {
    await detachRecord(tx, uri);
    return;
  }
  const [row] = await tx
    .select({
      cid: nagiEmojis.cid,
      suggestable: sql<boolean>`coalesce(${suggestableEmoji}, false)`,
      shortJa: nagiEmojis.explanationShortJa,
      shortEn: nagiEmojis.explanationShortEn,
      longJa: nagiEmojis.explanationLongJa,
      longEn: nagiEmojis.explanationLongEn,
      explanationCid: nagiEmojis.explanationCid,
      desiredShortJa: nagiEmojis.desiredShortJa,
      desiredShortEn: nagiEmojis.desiredShortEn,
      desiredLongJa: nagiEmojis.desiredLongJa,
      desiredLongEn: nagiEmojis.desiredLongEn,
      desiredCid: nagiEmojis.desiredCid,
      review: nagiEmojis.explanationReview,
    })
    .from(nagiEmojis)
    .where(eq(nagiEmojis.uri, emojiUri))
    .for("update");

  if (emojiExplanationSource() === "db") {
    const matches =
      !!row && row.explanationCid === row.cid && record.subject.cid === row.cid && sameText(row, record);
    if (matches)
      await tx
        .update(nagiEmojis)
        .set({ explanationRecordUri: uri, explanationRecordCid: cid })
        .where(eq(nagiEmojis.uri, emojiUri));
    else await detachRecord(tx, uri);
    return;
  }

  const desired = row && {
    shortJa: row.desiredShortJa,
    shortEn: row.desiredShortEn,
    longJa: row.desiredLongJa,
    longEn: row.desiredLongEn,
  };
  const reviewCid = (row?.review as { cid?: unknown } | null)?.cid;
  const wanted =
    !!row &&
    (row.desiredCid === null
      ? reviewCid !== row.cid
      : row.desiredCid === record.subject.cid && sameText(desired!, record));
  if (!row || !row.suggestable || record.subject.cid !== row.cid || !wanted) {
    await detachRecord(tx, uri);
    return;
  }
  const writtenAt = new Date(record.createdAt);
  await tx
    .update(nagiEmojis)
    .set({
      explanationShortJa: record.short.ja,
      explanationShortEn: record.short.en,
      explanationLongJa: record.long.ja,
      explanationLongEn: record.long.en,
      explanationCid: record.subject.cid,
      explanationWrittenAt: writtenAt,
      explanationRecordUri: uri,
      explanationRecordCid: cid,
      // PDS から作り直したときは、公開したい解説も取り込んだ中身にする（調整ワーカーが消さないように）。
      ...(row.desiredCid === null
        ? {
            desiredShortJa: record.short.ja,
            desiredShortEn: record.short.en,
            desiredLongJa: record.long.ja,
            desiredLongEn: record.long.en,
            desiredCid: record.subject.cid,
            desiredWrittenAt: writtenAt,
          }
        : {}),
    })
    .where(eq(nagiEmojis.uri, emojiUri));
  await appendExplanationHistory(tx, {
    emojiUri,
    recordCid: cid,
    subjectCid: record.subject.cid,
    short: record.short,
    long: record.long,
  });
  if (!(row.explanationCid === row.cid && sameText(row, record))) await onExplanationTextChanged(tx, emojiUri);
}
