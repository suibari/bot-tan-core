import {
  db,
  nagiBotReplyJobs,
  nagiPosts,
  recordNagiReplyToBot,
  isNagiRegistered,
  loadReplyFreq,
} from "@bsky-affirmative-bot/database";
import {
  NAGI,
  nagiPostFromStandardDocument,
  nagiPostFromTrilinesDiary,
  TRILINES,
  STANDARD_SITE_DOCUMENT,
  replyGateAllows,
} from "@bsky-affirmative-bot/nagi-lexicon";
import {
  classifyPostThread,
  decideNagiReplyJob,
  didFromAtUri,
  mentionsDid,
} from "@bsky-affirmative-bot/bot-runtime";
import { and, eq, isNull } from "drizzle-orm";
import { isNagiStandardDocument } from "./NagiStandardSite.js";
import { offerNagiDrawingGiftWithoutReply } from "./nagiDrawing.js";
import { nagiPostModerationState } from "./nagiModerationState.js";
import { offerNagiReactionWithoutReply } from "./nagiReactionWithoutReply.js";

/** 本文中に bot への mention facet があるか。 */
export function mentionsBot(record: any, botDid: string) {
  return mentionsDid(record, botDid);
}

/** bot 宛のリプライ（親が bot、または bot をメンション）か。 */
export function isReplyToBot(record: any, botDid: string) {
  if (!record?.reply) return false;
  const parentDid = didFromAtUri(record.reply.parent?.uri);
  return parentDid === botDid || mentionsBot(record, botDid);
}

/**
 * こっそりスレッド版の isReplyToBot。
 *
 * こっそり投稿の URI は AppView の DID 配下（著者を URI から辿らせないため）なので、
 * uriAuthorDid では親の書き手が分からない。DB の did 列で引き直す。これを怠ると
 * 「botたんへの返信」が会話モードに入らず、こっそりスレッドだけ会話が続かなくなる。
 */
export async function isKossoriReplyToBot(record: any, botDid: string) {
  if (!record?.reply) return false;
  if (mentionsBot(record, botDid)) return true;
  const parentUri = record.reply.parent?.uri;
  if (typeof parentUri !== "string") return false;
  const [parent] = await db
    .select({ did: nagiPosts.did })
    .from(nagiPosts)
    .where(eq(nagiPosts.uri, parentUri))
    .limit(1);
  return parent?.did === botDid;
}

/**
 * 第三者のスレッドへの割り込みか。
 * Bluesky の isReplyInThirdPartyThread と同じ意図だが、bot の定期ポストへの返信を
 * 会話に乗せたいので root が bot の場合も許可する。
 */
export function isThirdPartyThread(record: any, authorDid: string, botDid: string) {
  if (!record?.reply) return false;
  const kind = classifyPostThread(record, authorDid, botDid);
  return kind === "third-party-thread" || kind === "bot-thread-third-party";
}

/**
 * 返信判定に使う投稿形のレコード。ブログ記事と3行日記は投稿形へ射影する。
 * Nagi への公開に同意していない日記は undefined になり、返信しない。
 */
export function replySourceRecord(collection: string, sourceRecord: any): any {
  if (collection === STANDARD_SITE_DOCUMENT)
    return nagiPostFromStandardDocument(sourceRecord);
  if (collection === TRILINES.diary) return nagiPostFromTrilinesDiary(sourceRecord);
  return sourceRecord;
}

/**
 * AppView が取り込み済みで、モデレーションなどで落とした投稿か。
 * 未取り込み・判定待ち（pending）は false になる。贈り物はこれを頼らず、
 * 絵を投稿する直前に描画キューが状態を確かめ直す（nagiDrawing.ts の confirmGiftVisible）。
 */
async function isRemovedByModeration(uri: string): Promise<boolean> {
  return (await nagiPostModerationState(uri)) === "removed";
}

type ReplyFreqSkippedPost = { uri: string; cid: string; authorDid: string; record: any };

/**
 * 返信確率で返信ジョブを作らなかった新規投稿の後始末。
 *
 * 返信確率が止めるのは文章の返信だけ（#293）。絵文字リアクションと贈り物は返信とは別の機能なので、
 * 見送った投稿にもここから回す。AppView の取り込みはこのプロセスのキューへ入れられないが、
 * 判定は URI で決まるので、AppView で外れた投稿はこちらでも必ず外れ、ここで拾われる。
 * ここはモデレーション判定より先に動くことがあるので、ここで弾けるのは既に落ちた投稿だけ。
 * 判定待ちの投稿は、贈り物は描画キューが絵を投稿する直前に確かめ直す（#286）。
 */
export async function handleReplyFreqSkip(
  post: ReplyFreqSkippedPost,
  deps: {
    isRemoved: (uri: string) => Promise<boolean>;
    offerReaction: (post: { uri: string; authorDid: string; record: any }) => boolean;
    offerGift: (post: ReplyFreqSkippedPost) => Promise<boolean>;
  } = {
    isRemoved: isRemovedByModeration,
    offerReaction: offerNagiReactionWithoutReply,
    offerGift: offerNagiDrawingGiftWithoutReply,
  },
): Promise<void> {
  if (await deps.isRemoved(post.uri)) return;
  // 絵文字は返信確率によらず常に付ける。ここでは積むだけで、返信ワーカーの tick が
  // 返信の空き時間に拾う（nagiReactionWithoutReply.ts）。
  deps.offerReaction({ uri: post.uri, authorDid: post.authorDid, record: post.record });
  await deps.offerGift(post);
}

export async function onNagiPost(evt: any) {
  if (!evt.commit?.record) {
    return;
  }

  const did = evt.did;
  const sourceRecord = evt.commit.record;
  const collection = evt.commit.collection;
  if (collection === STANDARD_SITE_DOCUMENT) {
    const legacyUri = `at://${did}/${NAGI.post}/${evt.commit.rkey}`;
    const legacy = await db
      .select({ uri: nagiPosts.uri })
      .from(nagiPosts)
      .where(and(eq(nagiPosts.uri, legacyUri), isNull(nagiPosts.deletedAt)))
      .limit(1);
    if (
      legacy[0] ||
      !(await isNagiStandardDocument(did, evt.commit.rkey, sourceRecord))
    )
      return;
  }
  const record = replySourceRecord(collection, sourceRecord);
  const botDid = process.env.NAGI_BOT_DID;

  if (!botDid || record?.$type !== NAGI.post) {
    return;
  }
  const uri = `at://${did}/${collection}/${evt.commit.rkey}`;
  // bot 自身の投稿は own-post で止まるので、確率を読む必要はない。
  const freq = did === botDid ? 100 : await loadReplyFreq(did);
  const decision = decideNagiReplyJob(
    record,
    did,
    botDid,
    did === botDid || (await isNagiRegistered(did)),
    { sourceUri: uri, freq },
  );
  if (!decision.enqueue) {
    if (decision.reason === "freq") {
      console.log(`[INFO][NAGI][${did}] Ignored post, REASON: freq (user_freq: ${freq})`);
      await handleReplyFreqSkip({ uri, cid: evt.commit.cid, authorDid: did, record });
    }
    if (decision.reason === "bot-silent")
      console.log(`[INFO][NAGI][${did}] Skipping reply: botSilent flag enabled`);
    if (decision.reason === "third-party-thread")
      console.log(`[INFO][NAGI][${did}] Skipping reply: third-party thread root`);
    return;
  }

  // こちらの Jetstream が遅れて届く間に、AppView のモデレーションが投稿を落として
  // ジョブを消していることがある。そこへ積み直すと、非表示の投稿に返信してしまう。
  if (await isRemovedByModeration(uri)) {
    console.log(`[INFO][NAGI][${did}] Skipping reply: post already removed`);
    return;
  }

  // 返信先の replyGate が受け付けない返信は AppView が取り込まないので、返事もしない。
  if (typeof record.reply?.parent?.uri === "string") {
    const [parent] = await db
      .select({ did: nagiPosts.did, recordJson: nagiPosts.recordJson })
      .from(nagiPosts)
      .where(eq(nagiPosts.uri, record.reply.parent.uri))
      .limit(1);
    if (
      parent &&
      !replyGateAllows(
        (parent.recordJson as { replyGate?: unknown } | null)?.replyGate,
        parent.did,
        did,
        botDid,
      )
    ) {
      console.log(`[INFO][NAGI][${did}] Skipping reply: parent does not accept replies`);
      return;
    }
  }

  // AppView も取り込み時に同じジョブを積む（こちらの Jetstream が遅れても返信を
  // 待たせないため）。先に積んだ側だけが記憶・計上するので、二重計上にならない。
  const inserted = await db
    .insert(nagiBotReplyJobs)
    .values({
      sourceUri: uri,
      sourceCid: evt.commit.cid,
      authorDid: did,
      recordJson: record,
    })
    .onConflictDoNothing()
    .returning({ sourceUri: nagiBotReplyJobs.sourceUri });

  if (inserted.length && decision.toBot) {
    await recordNagiReplyToBot(did, uri, record.text);
  }
}
