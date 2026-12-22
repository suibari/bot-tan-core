import {
  db,
  nagiActors,
  nagiEmojiComments,
  nagiEmojiExplanationHistory,
  nagiEmojis,
  nagiMutes,
  nagiOperatorActions,
  nagiProfiles,
  nagiTranslations,
} from "@bsky-affirmative-bot/database";
import {
  BLUEMOJI_ITEM,
  emojiCommentTextStatus,
  type EmojiCommentView,
  type EmojiCommentsView,
  type EmojiExplanationHistoryView,
  type EmojiExplanationUpdateView,
  type NagiEmojiExplanationComment,
  type ReplacedEmojiExplanation,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { config } from "../config.js";
import { ApiError } from "../middleware/errors.js";
import { publishableExplanation } from "../services/emojiExplanations.js";
import { activeAuthorVisibility } from "./postVisibility.js";
import { decodeCursor, encodeCursor } from "./timeline.js";

/**
 * えもじずかんのコメント（docs/emoji-explanation-records.md 7節、#386）。
 *
 * 表示してよいかの条件は visibleEmojiComment の1か所に置き、一覧（getEmojiComments）・
 * 翻訳（translatePosts）・通報の3か所で同じものを使う。出さないコメントも行は消さない。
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

// ---------------------------------------------------------------------------
// 一覧（getEmojiComments）と前の解説（getEmojiExplanationHistory）。7.3節、#386 PR-2。

export const EMOJI_COMMENTS_DEFAULT_LIMIT = 50;
/** lexicon の limit の maximum と同じ。 */
export const EMOJI_COMMENTS_MAX_LIMIT = 100;

const COMMENT_VIEW_TYPE = "com.suibari.nagi.getEmojiComments#commentView" as const;
const UPDATE_VIEW_TYPE = "com.suibari.nagi.getEmojiComments#explanationUpdate" as const;

function emojiUriParam(raw: unknown): string {
  const uri = typeof raw === "string" ? raw : "";
  const parts = uri.split("/");
  if (!uri.startsWith("at://") || parts.length !== 5 || parts[3] !== BLUEMOJI_ITEM || !parts[4])
    throw new ApiError(400, "invalid_request", "Invalid Bluemoji URI");
  return uri;
}

export function parseEmojiCommentsLimit(raw: unknown): number {
  if (raw === undefined || raw === "") return EMOJI_COMMENTS_DEFAULT_LIMIT;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > EMOJI_COMMENTS_MAX_LIMIT)
    throw new ApiError(400, "invalid_request", `limit must be 1-${EMOJI_COMMENTS_MAX_LIMIT}`);
  return limit;
}

function cursorParam(raw: unknown): [Date, string] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const cursor = typeof raw === "string" ? decodeCursor(raw) : undefined;
  if (!cursor || Number.isNaN(cursor[0].getTime()) || typeof cursor[1] !== "string")
    throw new ApiError(400, "invalid_request", "Invalid cursor");
  return cursor;
}

/**
 * カーソルより後のコメント（古い順の続き）。日時は型付きの演算子で比べ、列のエンコーダで文字列にする
 * （AGENTS.md「Database timestamp parameters」）。
 */
export function emojiCommentsAfter([sortAt, uri]: [Date, string]): SQL {
  return or(
    gt(nagiEmojiComments.sortAt, sortAt),
    and(eq(nagiEmojiComments.sortAt, sortAt), gt(nagiEmojiComments.uri, uri)),
  )!;
}

/** 公開の履歴の1行（emoji_explanation_history）。区切りを作るのに要る列だけ。 */
export type ExplanationHistoryRow = {
  recordCid: string;
  subjectCid: string;
  publishedAt: Date;
  replacedAt: Date | null;
  withdrawnAt: Date | null;
};

/** 1回の更新（2回目以降の公開）。at はその公開の時刻、replaced はそこで置き換わった版。 */
export type ExplanationUpdate = { at: Date; replaced: ReplacedEmojiExplanation };

/**
 * 公開の履歴（公開の古い順）から、2回目以降の公開＝「解説の更新」を作る（7.3節）。
 *
 * - 最初の公開は更新ではない。
 * - 同じ cid に戻っただけ（判定の一時的な変更・作者の一時停止からの復帰）と画像の差し替えで消えただけは、
 *   履歴に行が足されない（appendExplanationHistory）ので、ここにも出てこない。
 * - 取り下げは cid 単位で見る。同じ cid が履歴に2回出る（A→B→A）ことがあり、どれか1つでも取り下げなら本文を返さない。
 */
export function explanationUpdates(
  history: ExplanationHistoryRow[],
  currentImageCid: string,
): ExplanationUpdate[] {
  const withdrawnCids = new Set(history.filter((row) => row.withdrawnAt).map((row) => row.recordCid));
  return history.slice(1).map((row, index) => {
    const previous = history[index]!;
    return {
      at: row.publishedAt,
      replaced: {
        cid: previous.recordCid,
        publishedAt: previous.publishedAt.toISOString(),
        replacedAt: (previous.replacedAt ?? row.publishedAt).toISOString(),
        withdrawn: withdrawnCids.has(previous.recordCid),
        previousImage: previous.subjectCid !== currentImageCid,
      },
    };
  });
}

function updateView(updates: ExplanationUpdate[]): EmojiExplanationUpdateView {
  const newestFirst = [...updates].sort((a, b) => b.at.getTime() - a.at.getTime());
  return {
    $type: UPDATE_VIEW_TYPE,
    updatedAt: newestFirst[0]!.at.toISOString(),
    replaced: newestFirst.map((update) => update.replaced),
  };
}

/**
 * コメント（古い順）のあいだに「解説が更新されました」の区切りを挟む（7.3節）。
 *
 * - コメントとコメントのあいだの更新は、そのあいだに1つにまとめて入れる。
 * - 最後のコメントより後の更新は、最後のページ（lastPage）の末尾にだけ入れる。
 * - 最初のコメントより前の更新には入れない。そこで置き換わった版を見て書かれたコメントは無い。
 *   続きのページでは、前のページの最後のコメントの時刻（after）から数える。
 * - コメントと同じ時刻の更新は、そのコメントの後に置く（区間は [前のコメント, 次のコメント)）。
 *   ページの切れ目でも同じ区間になるので、同じ区切りが2つのページに出ることはない。
 */
export function interleaveExplanationUpdates<C extends { at: Date }>(
  comments: C[],
  updates: ExplanationUpdate[],
  opts: { after?: Date; lastPage: boolean },
): (C | EmojiExplanationUpdateView)[] {
  const items: (C | EmojiExplanationUpdateView)[] = [];
  const between = (from: Date | undefined, to: Date | undefined) =>
    from === undefined
      ? []
      : updates.filter(
          (update) =>
            update.at.getTime() >= from.getTime() &&
            (to === undefined || update.at.getTime() < to.getTime()),
        );
  let previous = opts.after;
  for (const comment of comments) {
    const group = between(previous, comment.at);
    if (group.length) items.push(updateView(group));
    items.push(comment);
    previous = comment.at;
  }
  if (opts.lastPage) {
    const group = between(previous, undefined);
    if (group.length) items.push(updateView(group));
  }
  return items;
}

async function loadExplanationHistory(emojiUri: string): Promise<ExplanationHistoryRow[]> {
  return db
    .select({
      recordCid: nagiEmojiExplanationHistory.recordCid,
      subjectCid: nagiEmojiExplanationHistory.subjectCid,
      publishedAt: nagiEmojiExplanationHistory.publishedAt,
      replacedAt: nagiEmojiExplanationHistory.replacedAt,
      withdrawnAt: nagiEmojiExplanationHistory.withdrawnAt,
    })
    .from(nagiEmojiExplanationHistory)
    .where(eq(nagiEmojiExplanationHistory.emojiUri, emojiUri))
    .orderBy(asc(nagiEmojiExplanationHistory.publishedAt), asc(nagiEmojiExplanationHistory.id));
}

/**
 * えもじずかんのコメントの一覧（getEmojiComments、7.3節）。書かれた順（古い順）だけで、件数・順位は返さない。
 * 出すコメントは visibleEmojiComment で決める（今公開している解説が無い絵文字では1件も通らないので、区切りも出ない）。
 */
export async function getEmojiComments(opts: {
  uri: unknown;
  limit?: unknown;
  cursor?: unknown;
  viewerDid?: string;
}): Promise<EmojiCommentsView> {
  const uri = emojiUriParam(opts.uri);
  const limit = parseEmojiCommentsLimit(opts.limit);
  const cursor = cursorParam(opts.cursor);
  const rows = await db
    .select({
      uri: nagiEmojiComments.uri,
      cid: nagiEmojiComments.cid,
      did: nagiEmojiComments.did,
      text: nagiEmojiComments.text,
      langs: nagiEmojiComments.langs,
      sortAt: nagiEmojiComments.sortAt,
      handle: nagiActors.handle,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
    })
    .from(nagiEmojiComments)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiEmojiComments.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiEmojiComments.did))
    .where(
      and(
        eq(nagiEmojiComments.subjectUri, uri),
        visibleEmojiComment(opts.viewerDid),
        cursor ? emojiCommentsAfter(cursor) : undefined,
      ),
    )
    .orderBy(asc(nagiEmojiComments.sortAt), asc(nagiEmojiComments.uri))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const lastPage = rows.length <= limit;
  // コメントが1件も無いページでは区切りだけを出すことはない（最初のページ）。続きのページが
  // 削除などで空になったときは、前のページの最後から後の更新を末尾として出す。
  if (!page.length && !cursor) return { items: [] };
  // 区切りを出すのは、その絵文字を今見せてよいときだけ。コメントが通ったなら見せてよい（visibleEmojiComment が確かめた）。
  if (!page.length && !(await emojiHasPublishedExplanation(uri))) return { items: [] };

  const [history, emoji] = await Promise.all([
    loadExplanationHistory(uri),
    db.select({ cid: nagiEmojis.cid }).from(nagiEmojis).where(eq(nagiEmojis.uri, uri)).limit(1),
  ]);
  const comments = page.map((row) => ({
    at: row.sortAt,
    view: {
      $type: COMMENT_VIEW_TYPE,
      uri: row.uri,
      cid: row.cid,
      author: {
        did: row.did,
        handle: row.handle ?? row.did,
        ...(row.displayName ? { displayName: row.displayName } : {}),
        ...(row.avatarCid
          ? { avatar: `/api/blob/${encodeURIComponent(row.did)}/${row.avatarCid}` }
          : {}),
        ...(row.did === config.botDid ? { isBot: true } : {}),
      },
      text: row.text,
      ...(row.langs?.length ? { langs: row.langs } : {}),
      createdAt: row.sortAt.toISOString(),
    } satisfies EmojiCommentView,
  }));
  const updates = emoji[0] ? explanationUpdates(history, emoji[0].cid) : [];
  const items = interleaveExplanationUpdates(comments, updates, {
    ...(cursor ? { after: cursor[0] } : {}),
    lastPage,
  }).map((item) => ("view" in item ? item.view : item));
  const last = page[page.length - 1];
  return {
    items,
    ...(!lastPage && last ? { cursor: encodeCursor(last.sortAt, last.uri) } : {}),
  };
}

async function emojiHasPublishedExplanation(uri: string): Promise<boolean> {
  const [row] = await db
    .select({ one: sql`1` })
    .from(nagiEmojis)
    .where(and(eq(nagiEmojis.uri, uri), emojiWithPublishedExplanation))
    .limit(1);
  return !!row;
}

/**
 * 区切りから開く前の解説（getEmojiExplanationHistory、決定11・12）。
 *
 * - 絵文字に今公開している解説が無いときは返さない（コメント欄ごと出していないため）。
 * - 返すのは置き換わった版（replaced_at が入っている版）だけ。今の版はこの API では開かない。
 * - 運営が取り下げた版は withdrawn だけを返し、本文は返さない。
 */
export async function getEmojiExplanationHistory(
  rawUri: unknown,
  rawCid: unknown,
): Promise<EmojiExplanationHistoryView> {
  const uri = emojiUriParam(rawUri);
  const cid = typeof rawCid === "string" ? rawCid : "";
  if (!cid || cid.length > 200) throw new ApiError(400, "invalid_request", "Invalid cid");
  const [emoji] = await db
    .select({ cid: nagiEmojis.cid })
    .from(nagiEmojis)
    .where(and(eq(nagiEmojis.uri, uri), emojiWithPublishedExplanation))
    .limit(1);
  if (!emoji) throw new ApiError(404, "not_found", "Explanation not found");
  const rows = await db
    .select({
      subjectCid: nagiEmojiExplanationHistory.subjectCid,
      shortJa: nagiEmojiExplanationHistory.shortJa,
      shortEn: nagiEmojiExplanationHistory.shortEn,
      longJa: nagiEmojiExplanationHistory.longJa,
      longEn: nagiEmojiExplanationHistory.longEn,
      replacedAt: nagiEmojiExplanationHistory.replacedAt,
      withdrawnAt: nagiEmojiExplanationHistory.withdrawnAt,
    })
    .from(nagiEmojiExplanationHistory)
    .where(
      and(
        eq(nagiEmojiExplanationHistory.emojiUri, uri),
        eq(nagiEmojiExplanationHistory.recordCid, cid),
      ),
    )
    .orderBy(asc(nagiEmojiExplanationHistory.publishedAt), asc(nagiEmojiExplanationHistory.id));
  const replaced = rows.find((row) => row.replacedAt);
  if (!replaced) throw new ApiError(404, "not_found", "Explanation not found");
  const base = { uri, cid, previousImage: replaced.subjectCid !== emoji.cid };
  if (rows.some((row) => row.withdrawnAt)) return { ...base, withdrawn: true };
  return {
    ...base,
    withdrawn: false,
    short: { ja: replaced.shortJa, en: replaced.shortEn },
    long: { ja: replaced.longJa, en: replaced.longEn },
  };
}
