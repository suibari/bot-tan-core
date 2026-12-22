import { db, nagiEmojis } from "@bsky-affirmative-bot/database";
import type { EmojiExplanationVersions } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, isNotNull, isNull, sql } from "drizzle-orm";
import { config } from "../config.js";
import { STALE_EMOJI_EMBEDDING } from "./emojiSearchText.js";

/**
 * 絵文字の解説の書き先（#385、docs/emoji-explanation-records.md 5節）。
 *
 * 生成・承認の結果は「公開したい解説」（desired_*）に書き、調整ワーカー（#384 の emojiExplanationPublisher）が
 * そこから botたんの解説レコードを作る。公開の列（explanation_short_* など）を書くのは:
 *
 * - `db`（既定、段階1の動き）: 生成・承認のときに、ここで公開の列にも直に書く。
 * - `pds`（段階2）: botたんのレコードを取り込んだときだけ（ingest/emojiExplanationIngest.ts）。
 *
 * 隠す方向（取り下げ・作り直しで外す）は、どちらのモードでも公開の列をその場で空にする
 * （2026-12-22 オーナー決定。PDS の削除の取り込みを待たない）。
 *
 * 埋め込み文の材料は公開の列の解説の短い版（#380）なので、公開の列を書き換える UPDATE では
 * 同じ UPDATE で埋め込みの版を古くする（STALE_EMOJI_EMBEDDING）。pds モードで公開したい解説
 * だけを書くときは公開の列がまだ変わらないので古くせず、取り込んで公開の列が変わったときに
 * onExplanationTextChanged（ingest/emojiExplanationIngest.ts）が古くする。
 *
 * 公開の列を書くのはこのファイルと取り込みだけにする（test/emojiExplanationWrites.test.ts で固定）。
 */

export const emojiExplanationSource = () => config.emojiExplanationSource;

type ExplanationWrite = EmojiExplanationVersions & {
  /** 解説を書いたときの画像の cid。 */
  cid: string;
  /** 解説を書いた時刻（レコードの createdAt）。承認したものは生成した時刻。 */
  writtenAt: Date;
};

/** 生成・承認の結果を書く列。公開したい解説は常に、db モードなら公開の列にも。 */
export function explanationWriteSet({ short, long, cid, writtenAt }: ExplanationWrite) {
  const desired = {
    desiredShortJa: short.ja,
    desiredShortEn: short.en,
    desiredLongJa: long.ja,
    desiredLongEn: long.en,
    desiredCid: cid,
    desiredWrittenAt: writtenAt,
  };
  if (emojiExplanationSource() === "pds") return desired;
  return {
    ...desired,
    // 公開の列を直に書き換えるので、埋め込みを作り直させる（#380）。
    ...STALE_EMOJI_EMBEDDING,
    explanationShortJa: short.ja,
    explanationShortEn: short.en,
    explanationLongJa: long.ja,
    explanationLongEn: long.en,
    explanationCid: cid,
    explanationWrittenAt: writtenAt,
    // 取り込んだレコードは前の文のもの。新しい文のレコードを取り込んだときに付け直す。
    explanationRecordUri: null,
    explanationRecordCid: null,
  };
}

/** 取り下げ・作り直しで外す列。公開したい解説も公開の列も、モードによらずその場で空にする。 */
export const hiddenExplanationSet = () => ({
  // 外した解説を意味検索に残さない（埋め込みは消さずに版だけを古くする、#380）。
  ...STALE_EMOJI_EMBEDDING,
  desiredShortJa: null,
  desiredShortEn: null,
  desiredLongJa: null,
  desiredLongEn: null,
  desiredCid: null,
  desiredWrittenAt: null,
  explanationShortJa: null,
  explanationShortEn: null,
  explanationLongJa: null,
  explanationLongEn: null,
  explanationCid: null,
  explanationWrittenAt: null,
  explanationRecordUri: null,
  explanationRecordCid: null,
});

/**
 * いまの画像について、公開したい解説か公開中の解説がある（生成ワーカーはもう拾わない）。
 * pds モードでは、公開したい解説を書いてから取り込まれるまで公開の列が古いままなので、
 * 公開の列だけを見ると同じ解説を作り直し続ける。
 */
export const hasCurrentExplanation = sql<boolean>`(
  coalesce(${nagiEmojis.desiredCid} = ${nagiEmojis.cid}, false)
  or coalesce(${nagiEmojis.explanationCid} = ${nagiEmojis.cid}, false)
)`;

/**
 * 公開したい解説が空で、公開の列に解説がある行へ、公開の列を写す。何度呼んでも同じ結果になる。
 *
 * 列を足す前から公開している解説（段階1までの全件）と、デプロイで再起動するまでに古いコードが
 * 公開の列だけへ書いた解説を拾う。取り下げ・作り直しでは両方を空にするので、ここで蘇ることはない。
 * 書いた時刻は、段階1の「書いた時刻」（explanation_written_at）、無ければ登録時刻。
 * indexer の起動時に、ワーカーより先に呼ぶ。
 */
export async function backfillDesiredExplanations(): Promise<number> {
  const rows = await db
    .update(nagiEmojis)
    .set({
      desiredShortJa: sql`${nagiEmojis.explanationShortJa}`,
      desiredShortEn: sql`${nagiEmojis.explanationShortEn}`,
      desiredLongJa: sql`${nagiEmojis.explanationLongJa}`,
      desiredLongEn: sql`${nagiEmojis.explanationLongEn}`,
      desiredCid: sql`${nagiEmojis.explanationCid}`,
      desiredWrittenAt: sql`coalesce(${nagiEmojis.explanationWrittenAt}, ${nagiEmojis.indexedAt})`,
    })
    .where(
      and(
        isNull(nagiEmojis.desiredCid),
        isNotNull(nagiEmojis.explanationCid),
        isNotNull(nagiEmojis.explanationShortJa),
        isNotNull(nagiEmojis.explanationShortEn),
        isNotNull(nagiEmojis.explanationLongJa),
        isNotNull(nagiEmojis.explanationLongEn),
      ),
    )
    .returning({ uri: nagiEmojis.uri });
  return rows.length;
}
