import {
  db,
  nagiEmojiComments,
  nagiEmojis,
  nagiMutes,
  nagiOperatorActions,
  nagiTranslations,
} from "@bsky-affirmative-bot/database";
import {
  emojiCommentTextStatus,
  type NagiEmojiExplanationComment,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, exists, gt, inArray, isNotNull, notExists, sql, type SQL } from "drizzle-orm";
import { publishableExplanation } from "../services/emojiExplanations.js";
import { activeAuthorVisibility } from "./postVisibility.js";

/**
 * えもじずかんのコメント（docs/emoji-explanation-records.md 7節、#386）。
 *
 * 表示してよいかの条件は visibleEmojiComment の1か所に置き、一覧（PR-2）・翻訳（PR-2）・
 * 通報の3か所で同じものを使う。出さないコメントも行は消さない。
 */

// drizzle のトランザクションもこの形を満たすので、ingest からは tx を渡せる。
type Executor = Pick<typeof db, "select" | "insert" | "update" | "delete">;

/**
 * その絵文字に今公開している解説がある（決定10、7.2節）。
 *
 * 公開の条件（publishableExplanation。判定が allow で全体非表示でない、今の画像について書いた
 * 解説がある、作者のアカウントが有効）に、今の解説のレコードを取り込んでいることを足したもの
 * （7.2節。段階1 #384・段階2 #385 のマージで足した）。
 *
 * explanation_record_uri・cid は、取り込んだレコードが今の公開の解説と同じ中身のときだけ入り
 * （正本が pds のときは、そのレコードから公開したときに入る）、解説の書き直し・取り下げ・
 * レコードの削除で空になる。だから入っていることが「今公開している解説のレコードがある」と同じ。
 */
export const emojiWithPublishedExplanation: SQL = and(
  publishableExplanation,
  isNotNull(nagiEmojis.explanationRecordUri),
  isNotNull(nagiEmojis.explanationRecordCid),
)!;

/**
 * 表示してよいコメント（7.2節）。viewerDid を渡すと、その人がミュートした人のコメントも除く。
 * 翻訳（未サインインでも呼べる）では viewerDid を渡さない。
 *
 * - 長さが表示できる範囲（150書記素以下、空でない）
 * - 自動判定が済み、問題なし（判定待ち・label・reject は出さない。決定7）
 * - 書いた人のアカウントが有効
 * - 運営が全体非表示にしていない
 * - 絵文字の行があり、今公開している解説がある
 * - コメントの時刻が、絵文字が作られた時刻より後（同じ URI で作り直された絵文字に前のコメントを付けない）
 *
 * 日時は列どうしで比べ、JavaScript の Date をパラメータに渡さない（AGENTS.md）。
 */
export function visibleEmojiComment(viewerDid?: string): SQL {
  return and(
    eq(nagiEmojiComments.textDisplayable, true),
    isNotNull(nagiEmojiComments.moderationVersion),
    eq(nagiEmojiComments.moderationRejected, false),
    sql`cardinality(${nagiEmojiComments.moderationLabels}) = 0`,
    activeAuthorVisibility(nagiEmojiComments.did),
    notExists(
      db
        .select({ one: sql`1` })
        .from(nagiOperatorActions)
        .where(
          and(
            eq(nagiOperatorActions.targetType, "emoji_comment"),
            eq(nagiOperatorActions.action, "hide"),
            eq(nagiOperatorActions.targetKey, nagiEmojiComments.uri),
          ),
        ),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(nagiEmojis)
        .where(
          and(
            eq(nagiEmojis.uri, nagiEmojiComments.subjectUri),
            emojiWithPublishedExplanation,
            gt(
              nagiEmojiComments.sortAt,
              sql`least(${nagiEmojis.createdAt}, ${nagiEmojis.indexedAt})`,
            ),
          ),
        ),
    ),
    viewerDid
      ? notExists(
          db
            .select({ one: sql`1` })
            .from(nagiMutes)
            .where(
              and(
                eq(nagiMutes.muterDid, viewerDid),
                eq(nagiMutes.subjectType, "actor"),
                eq(nagiMutes.subject, nagiEmojiComments.did),
              ),
            ),
        )
      : undefined,
  )!;
}

export type IndexEmojiCommentInput = {
  uri: string;
  cid: string;
  did: string;
  record: NagiEmojiExplanationComment;
  /** null = 判定待ち。判定しない書き手（botたん）は MODERATION_SKIPPED。 */
  moderationVersion: string | null;
  /** 受け取った時刻。テストで差し替える。 */
  now?: Date;
};

/**
 * コメントを索引する（applyMutation の作成・更新）。
 *
 * - 並べる時刻は「createdAt と最初に受け取った時刻の早いほう」で、更新では変えない（7.3節）。
 * - 中身が変わった（cid が変わった）ときだけ判定待ちへ戻し、訳のキャッシュを捨てる。
 *   同じ cid の取り込み直し（照合・ensureRecord）では判定を保つ。
 */
export async function indexEmojiComment(executor: Executor, input: IndexEmojiCommentInput) {
  const { uri, cid, did, record, moderationVersion } = input;
  const now = input.now ?? new Date();
  const createdAt = new Date(record.createdAt);
  const status = emojiCommentTextStatus(record.text);
  const [existing] = await executor
    .select({ cid: nagiEmojiComments.cid })
    .from(nagiEmojiComments)
    .where(eq(nagiEmojiComments.uri, uri))
    .limit(1);
  const changed = !!existing && existing.cid !== cid;
  const values = {
    cid,
    did,
    subjectUri: record.subject,
    text: record.text,
    langs: Array.isArray(record.langs) ? record.langs : null,
    textGraphemes: status.graphemes,
    textDisplayable: status.ok,
    createdAt,
  };
  if (!existing) {
    await executor
      .insert(nagiEmojiComments)
      .values({
        uri,
        ...values,
        indexedAt: now,
        sortAt: new Date(Math.min(createdAt.getTime(), now.getTime())),
        moderationLabels: [],
        moderationVersion,
        moderationRejected: false,
      })
      // 同時に届いた取り込み（Jetstream と ensureRecord）は先着だけを残す。中身は同じレコード。
      .onConflictDoNothing();
    return;
  }
  await executor
    .update(nagiEmojiComments)
    .set({
      ...values,
      ...(changed
        ? { moderationLabels: [], moderationVersion, moderationRejected: false }
        : {}),
    })
    .where(eq(nagiEmojiComments.uri, uri));
  if (changed)
    await executor.delete(nagiTranslations).where(eq(nagiTranslations.postUri, uri));
}

/** 本人がコメントを消した。行と訳を消す。 */
export async function removeEmojiComment(executor: Executor, uri: string) {
  await executor.delete(nagiTranslations).where(eq(nagiTranslations.postUri, uri));
  await executor.delete(nagiEmojiComments).where(eq(nagiEmojiComments.uri, uri));
}

/**
 * 絵文字が消えた。その絵文字へのコメントの行と訳を消す（7.2節）。書いた人の PDS のレコードは残るので、
 * 照合で取り込み直されることはあるが、同じ URI で作り直された絵文字には時刻の条件で付かない。
 */
export async function removeCommentsOnEmojis(executor: Executor, emojiUris: string[]) {
  if (!emojiUris.length) return;
  const comments = executor
    .select({ uri: nagiEmojiComments.uri })
    .from(nagiEmojiComments)
    .where(inArray(nagiEmojiComments.subjectUri, emojiUris));
  await executor.delete(nagiTranslations).where(inArray(nagiTranslations.postUri, comments));
  await executor
    .delete(nagiEmojiComments)
    .where(inArray(nagiEmojiComments.subjectUri, emojiUris));
}

/** 通報の対象にできるコメント。いま表示しているもの（ミュートは見ない）だけ。 */
export async function reportableEmojiComment(uri: string) {
  const [row] = await db
    .select({
      uri: nagiEmojiComments.uri,
      did: nagiEmojiComments.did,
      text: nagiEmojiComments.text,
      subjectUri: nagiEmojiComments.subjectUri,
      emojiName: nagiEmojis.name,
    })
    .from(nagiEmojiComments)
    .innerJoin(nagiEmojis, eq(nagiEmojis.uri, nagiEmojiComments.subjectUri))
    .where(and(eq(nagiEmojiComments.uri, uri), visibleEmojiComment()))
    .limit(1);
  return row;
}
