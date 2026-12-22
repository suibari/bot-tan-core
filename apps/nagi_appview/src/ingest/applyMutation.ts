import { startZenkatsuComment } from "../services/zenkatsuComment.js";
import {
  bot_memory_documents,
  botMemoryContentHash,
  db,
  isNagiRegistered,
  loadReplyFreq,
  nagiActorAnalyses,
  nagiAnalysisJobs,
  nagiBotReplyJobs,
  nagiCardGets,
  nagiChannels,
  nagiDiaries,
  nagiEmojis,
  nagiEmojiExplanationHistory,
  nagiIngestState,
  nagiModerationDecisions,
  nagiNews,
  nagiNewsReviewJobs,
  nagiNotifications,
  nagiReactionNoticeLedger,
  nagiPosts,
  nagiProcessedEvents,
  nagiProfiles,
  nagiReactions,
  nagiTranslations,
  nagiZenkatsuCards,
  nagiZenkatsuSubmissions,
  recordNagiReplyToBot,
} from "@bsky-affirmative-bot/database";
import { decideNagiReplyJob } from "@bsky-affirmative-bot/bot-runtime";
import {
  BLUEMOJI_ITEM,
  NAGI,
  TRILINES,
  appviewRecordUri,
  nagiPostMedia,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { config } from "../config.js";
import {
  indexZenkatsuSubmission,
  removeZenkatsuSubmission,
} from "../queries/zenkatsu.js";
import { indexCardGet, removeCardGet } from "../queries/cardNews.js";
import {
  indexEmojiComment,
  removeCommentsOnEmojis,
  removeEmojiComment,
} from "../queries/emojiComments.js";
import { indexRadioShare, removeRadioShare } from "../queries/radioShares.js";
import { indexOmikujiRecord, removeOmikujiRecord } from "../queries/omikuji.js";
import { indexEmoji, resolveEmoji, type EmojiRow } from "../services/emoji.js";
import { dispatchPushAll, type PushJob } from "../services/pushDispatch.js";
import { notifyOperatorEdited } from "../services/reports/notify.js";
import {
  getThemeDef,
  resolveCardDef,
} from "@bsky-affirmative-bot/shared-configs";
import {
  cardSubjectPushBody,
  postPushBody,
  type PushText,
} from "../services/pushPayload.js";
import {
  mentionNotificationRecipients,
  shouldNotifyReply,
} from "../util/notificationPolicy.js";
import { insertReactionNotification } from "./reactionNotice.js";
import {
  shouldStartEnglishPrewarm,
  startEnglishPrewarm,
} from "../services/translation.js";
import { requestArticleClientRebuild } from "../services/articleRebuild.js";
import { reconciledIndexedAt } from "./reconcileOrder.js";
import { shouldEnqueueBotReply } from "./botReplyJob.js";
import { trilinesCommit } from "./trilinesCommit.js";
import { shouldAcceptSemanticRecord } from "./semanticRecord.js";
import { validateRecord } from "./validateRecord.js";
import {
  indexEmojiExplanationRecord,
  removeEmojiExplanationRecord,
  type EmojiExplanationRecord,
} from "./emojiExplanationIngest.js";
import { hasPostContentChange } from "./postEditContent.js";
import {
  hideGatedReplies,
  hideReplies,
  parentAcceptsReply,
} from "./replyGate.js";
import {
  MODERATED_COLLECTIONS,
  MODERATION_SKIPPED,
  isKossoriSubject,
} from "../services/moderation/index.js";
import { wakeModerationWorker } from "./moderationWorker.js";
import {
  hasContentWarning,
  parseContentWarning,
} from "../util/contentWarning.js";

/**
 * 自動分析（名刺）を撃つ Nagi 投稿数の節目。10 → 100 → 200 → 300 → …。
 * 10 は初回登録時の Bluesky 分析が成立しなかった人の受け皿で、分析が無いときだけ撃つ。
 */
const FIRST_NAGI_ANALYSIS_POSTS = 10;
const NAGI_ANALYSIS_POSTS_INTERVAL = 100;

/** 日記など、投稿以外のプッシュ本文用に長い本文を詰める。 */
const preview = (text: unknown, max = 80): string => {
  const s = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

/**
 * facets の #tag feature やレコード直下の tags 配列から小文字タグ配列を抽出する（/search 用のインデックス列）。
 * マッチングは先頭の # / ＃ をトリムして小文字で正規化し、重複は除く。tag が無ければ null（列は NULL のまま）。
 */
const extractTags = (value: any): string[] | null => {
  if (!value || typeof value !== "object") return null;
  const tags = new Set<string>();

  if (Array.isArray(value.facets)) {
    for (const facet of value.facets) {
      if (!Array.isArray(facet?.features)) continue;
      for (const feature of facet.features) {
        if (
          feature?.$type === "app.bsky.richtext.facet#tag" &&
          typeof feature.tag === "string"
        ) {
          const tag = feature.tag.replace(/^[#＃]+/, "").trim().toLowerCase();
          if (tag) tags.add(tag);
        }
      }
    }
  }

  if (Array.isArray(value.tags)) {
    for (const rawTag of value.tags) {
      if (typeof rawTag === "string") {
        const tag = rawTag.replace(/^[#＃]+/, "").trim().toLowerCase();
        if (tag) tags.add(tag);
      }
    }
  }

  return tags.size ? [...tags] : null;
};

/**
 * 投稿者自身が付けたセルフラベル。record_json にも入っているが、未成年ビューアへの
 * フィルタを SQL の where で書けるように列へも取り出す。
 */
const extractSelfLabels = (value: any): string[] => {
  const values = value?.labels?.values;
  if (!Array.isArray(values)) return [];
  return values.flatMap((label: any) =>
    typeof label?.val === "string" ? [label.val] : [],
  );
};

/** 型ごとの置き場所の違い（#images / #video / #gallery / #quote）は nagiPostMedia が吸収する。 */
const embedImages = (value: any) => {
  const { images } = nagiPostMedia(value?.embed);
  return images.length ? images : null;
};
const embedVideo = (value: any) => nagiPostMedia(value?.embed).video;

export type ApplyMutationOptions = {
  trackJetstream?: boolean;
  emitPush?: boolean;
  reconcile?: boolean;
  /**
   * PDS に正本を持たない、AppView 発行のレコードとして取り込む。こっそり投稿とその
   * botたん返信、プライベート日記だけがこれに当たる。
   *
   * URI の authority が著者ではなく AppView の DID になる（著者 DID を URI に出さないため。
   * 他人のリアクションレコードなどに URI が載っても著者を辿れなくする）。行の did は従来どおり著者のまま。
   *
   * firehose 経路からは絶対に立たない。内部の XRPC 手続きと internal ルーターだけが渡す。
   */
  appviewOnly?: boolean;
  /**
   * 本人の非公開 space から取り込んだリアクションの URI（`at:space/...`）。
   * 行の URI をこれにして、公開 repo の `at://` とは別のレコードとして扱う。
   * リアクション以外では使わない。firehose 経路からは立たない（privateSpace/reactions.ts だけが渡す）。
   */
  spaceRecordUri?: string;
};

import {
  isNagiStandardDocument,
  STANDARD_DOCUMENT,
  standardDocumentPost,
} from "./standardDocument.js";

export async function applyMutation(
  evt: any,
  {
    trackJetstream = false,
    emitPush = false,
    reconcile = false,
    appviewOnly = false,
    spaceRecordUri,
  }: ApplyMutationOptions = {},
): Promise<{ cursorAdvanced: boolean }> {
  let commit = evt.commit;
  if (!commit) return { cursorAdvanced: false };
  const sourceCollection = commit.collection;
  // 利用登録の無い DID の作成・更新は取り込まない。利用者の正本は nagi.registrations で、
  // PDS の profile は誰でも直接書けるので見ない。
  // 削除は通す。退会（deleteAccountData）で登録が先に消えても、遅れて届く削除イベントで
  // 行を消せるようにするため。記事の publication 確認（PDS への問い合わせ）より前に置き、
  // Nagi と無関係な standard.site の書き込みでは外へ問い合わせない。
  if (
    commit.operation !== "delete" &&
    evt.did !== config.botDid &&
    !(await isNagiRegistered(String(evt.did ?? "")))
  )
    return { cursorAdvanced: false };
  const isArticle = sourceCollection === STANDARD_DOCUMENT;
  if (isArticle && commit.operation !== "delete") {
    if (!validateRecord(STANDARD_DOCUMENT, commit.record))
      return { cursorAdvanced: false };
    // 旧クライアントは同じ rkey の Nagi post と standard.site コピーを両方作る。
    // その世代は旧URIを正本として維持し、記事とbot返信を二重にしない。
    const legacyUri = `at://${evt.did}/${NAGI.post}/${commit.rkey}`;
    const legacy = await db
      .select({ uri: nagiPosts.uri })
      .from(nagiPosts)
      .where(
        and(eq(nagiPosts.uri, legacyUri), isNull(nagiPosts.deletedAt)),
      )
      .limit(1);
    if (legacy[0]) return { cursorAdvanced: false };
    if (!(await isNagiStandardDocument(evt.did, commit.rkey, commit.record)))
      return { cursorAdvanced: false };
    commit = { ...commit, record: standardDocumentPost(commit.record) };
  }
  // 3行日記は Nagi 投稿形へ射影して posts に載せる。URI は日記のまま保つ。
  // Nagi への公開に同意していない日記は delete として扱う（trilinesCommit）。
  const isTrilines = sourceCollection === TRILINES.diary;
  if (isTrilines) {
    const projected = trilinesCommit(commit);
    if (!projected) return { cursorAdvanced: false };
    commit = projected;
  }
  const collection = isArticle || isTrilines ? NAGI.post : sourceCollection;
  if (
    ![
      NAGI.post,
      NAGI.reaction,
      NAGI.profile,
      BLUEMOJI_ITEM,
      NAGI.diary,
      NAGI.news,
      NAGI.channel,
      NAGI.zenkatsu,
      NAGI.cardGet,
      NAGI.radio,
      NAGI.omikuji,
      NAGI.emojiExplanationComment,
      NAGI.emojiExplanation,
    ].includes(collection)
  )
    return { cursorAdvanced: false };
  const did = evt.did;
  // 絵文字の解説は botたんのリポジトリのものだけ。ほかの人が同じ collection を書いても捨てる（#385）。
  if (
    collection === NAGI.emojiExplanation &&
    (did !== config.botDid || appviewOnly || spaceRecordUri !== undefined)
  )
    return { cursorAdvanced: false };
  if (spaceRecordUri !== undefined && (collection !== NAGI.reaction || appviewOnly || trackJetstream))
    return { cursorAdvanced: false };
  // 日記を書けるのは botたんだけ。他人が他人の日記を捏造できないようにする。
  // さらに日記は本人だけが読むもので PDS には置かないので、internal ルーター経由
  // （appviewOnly）で作られたものだけを受け付け、PDS 由来のレコードは取り込まない。
  if (collection === NAGI.diary && (did !== config.botDid || !appviewOnly))
    return { cursorAdvanced: false };
  // AppView 発行のレコードは authority を AppView の DID にして、URI から著者を辿れなくする。
  // 行の did（＝著者）は分けて持つので、プロフィールや通知の宛先解決はこれまでどおり効く。
  const uri =
    spaceRecordUri ??
    (appviewOnly
      ? appviewRecordUri(collection, commit.rkey)
      : `at://${did}/${sourceCollection}/${commit.rkey}`);
  if (
    collection === NAGI.post &&
    commit.operation !== "delete" &&
    typeof commit.record?.text === "string"
  ) {
    const warning = parseContentWarning(commit.record.text);
    if (warning.status === "invalid") {
      console.warn(
        `[content-warning] ignored invalid syntax uri=${uri} reason=${warning.reason}`,
      );
    }
  }
  /**
   * モデレーション判定は取り込みと同期させない。ここでは「判定待ち」か「対象外」かだけを
   * 決めて即コミットし、OpenAI 呼び出しは moderationWorker が後から行う。投稿API・
   * botたんの返信・Jetstream 取り込みのどれも判定を待たせないための設計。
   *
   * botたん自身の書き込み（ニュース・返信・プロフィールなど）は判定しない。
   * 守る対象は他ユーザーの生成物で、botたんのニュースは配信元の OGP 画像が
   * 消えただけで reject-invalid になり、問題のない記事が落ちていた。
   */
  const moderated =
    MODERATED_COLLECTIONS.includes(collection) &&
    commit.operation !== "delete" &&
    did !== config.botDid &&
    !isKossoriSubject(uri, commit.record, appviewOnly);
  const moderationVersion = moderated ? null : MODERATION_SKIPPED;
  const id = trackJetstream
    ? `${did}:${evt.time_us}:${commit.rev ?? ""}:${sourceCollection}:${commit.rkey}`
    : undefined;
  // カスタム絵文字の解決は元 PDS への fetch を伴うことがあるので、トランザクションの外で行う。
  // 自己申告の値は使わず、インデックス済みの item だけを信頼する。
  let bluemoji: EmojiRow | null = null;
  if (
    collection === NAGI.reaction &&
    commit.operation !== "delete" &&
    validateRecord(collection, commit.record, isArticle) &&
    (commit.record as any).bluemoji
  ) {
    bluemoji = await resolveEmoji((commit.record as any).bluemoji.uri);
    if (!bluemoji) return { cursorAdvanced: false };
  }
  if (
    collection === NAGI.post &&
    commit.operation !== "delete" &&
    validateRecord(collection, commit.record, isArticle)
  ) {
    const refs = new Map<string, { cid: string; name: string; did: string }>();
    for (const facet of (commit.record as any).facets ?? []) {
      for (const feature of facet.features ?? []) {
        if (feature?.$type !== "com.suibari.nagi.richtext#bluemoji") continue;
        refs.set(feature.ref.uri, {
          cid: feature.ref.cid,
          name: feature.name,
          did: feature.did,
        });
      }
    }
    for (const [emojiUri, expected] of refs) {
      const resolved = await resolveEmoji(emojiUri);
      if (
        !resolved ||
        resolved.cid !== expected.cid ||
        resolved.name !== expected.name ||
        resolved.did !== expected.did ||
        resolved.adultOnly
      )
        return { cursorAdvanced: false };
    }
  }
  // トランザクション内で実際に挿入できた通知だけを収集し、コミット成功後に
  // fire-and-forget でプッシュ配信する（重複挿入時は returning が空なので送らない）。
  const pushJobs: PushJob[] = [];
  const englishPrewarmUris: string[] = [];
  let zenkatsuCommentUri: string | undefined;
  let articleChanged = false;
  // 運営が措置した投稿・絵文字の編集。コミット後に運営へ知らせる（API-19）。
  let operatorEdited: { kind: "post" | "emoji"; uri: string } | undefined;
  let botReplyMemory: { did: string; uri: string; text: unknown } | undefined;
  await db.transaction(async (tx) => {
    let semanticRecordAccepted = true;
    const processed = id
      ? await tx
          .select({ id: nagiProcessedEvents.id })
          .from(nagiProcessedEvents)
          .where(eq(nagiProcessedEvents.id, id))
          .limit(1)
      : [];
    if (processed[0]) {
      await tx
        .insert(nagiIngestState)
        .values({ key: "jetstream", cursor: Number(evt.time_us) })
        .onConflictDoUpdate({
          target: nagiIngestState.key,
          set: {
            cursor: sql`greatest(${nagiIngestState.cursor}, excluded.cursor)`,
            updatedAt: new Date(),
          },
        });
      return;
    }

    const existingPost =
      collection === NAGI.post
        ? await tx
            .select({ cid: nagiPosts.cid, recordJson: nagiPosts.recordJson })
            .from(nagiPosts)
            .where(eq(nagiPosts.uri, uri))
            .limit(1)
        : [];
    // プロフィールの初回作成＝Nagi 初回登録。初回だけ自動分析（Bluesky投稿）をキューする。
    const existingProfile =
      collection === NAGI.profile
        ? await tx
            .select({ did: nagiProfiles.did })
            .from(nagiProfiles)
            .where(eq(nagiProfiles.did, did))
            .limit(1)
        : [];
    // 返信先の replyGate が受け付けない返信は取り込まない（表示・通知・bot返信のどれにも載せない）。
    const replyGateRejected =
      collection === NAGI.post &&
      commit.operation !== "delete" &&
      typeof commit.record?.reply?.parent?.uri === "string" &&
      !(await parentAcceptsReply(
        tx,
        commit.record.reply.parent.uri,
        did,
        config.botDid,
      ));
    if (replyGateRejected) {
      if (existingPost[0]) await hideReplies(tx, [uri]);
    } else if (commit.operation === "delete") {
      // 判定記録もレコードと一緒に消す。同じ rkey が作り直されたら判定もやり直す。
      if (MODERATED_COLLECTIONS.includes(collection))
        await tx
          .delete(nagiModerationDecisions)
          .where(eq(nagiModerationDecisions.uri, uri));
      if (collection === NAGI.post) {
        await tx
          .update(nagiPosts)
          .set({
            text: "",
            facets: null,
            embedImages: null,
            embedVideo: null,
            recordJson: null,
            deletedAt: new Date(),
          })
          .where(eq(nagiPosts.uri, uri));
        await tx
          .delete(nagiTranslations)
          .where(eq(nagiTranslations.postUri, uri));
        await tx
          .delete(nagiNotifications)
          .where(eq(nagiNotifications.subjectUri, uri));
        await tx
          .delete(nagiReactionNoticeLedger)
          .where(eq(nagiReactionNoticeLedger.subjectUri, uri));
        await tx
          .update(bot_memory_documents)
          .set({
            deleted_at: new Date(),
            embedding: null,
            embedding_model: null,
            updated_at: new Date(),
          })
          .where(eq(bot_memory_documents.source_uri, uri));
        // 公開をやめた（または消えた）日記へ、まだ返していない返信を出さない。
        if (isTrilines)
          await tx
            .delete(nagiBotReplyJobs)
            .where(
              and(
                eq(nagiBotReplyJobs.sourceUri, uri),
                inArray(nagiBotReplyJobs.state, ["pending", "processing"]),
              ),
            );
      }
      if (collection === NAGI.reaction) {
        await tx.delete(nagiReactions).where(eq(nagiReactions.uri, uri));
        await tx
          .delete(nagiNotifications)
          .where(eq(nagiNotifications.reasonUri, uri));
      }
      if (collection === NAGI.diary) {
        await tx.delete(nagiDiaries).where(eq(nagiDiaries.uri, uri));
        await tx
          .delete(nagiNotifications)
          .where(eq(nagiNotifications.reasonUri, uri));
      }
      if (collection === NAGI.news) {
        await tx
          .update(nagiNews)
          .set({ deletedAt: new Date() })
          .where(eq(nagiNews.uri, uri));
        await tx
          .update(nagiNewsReviewJobs)
          .set({
            status: "cancelled",
            reasonCode: "record_deleted",
            finishedAt: new Date(),
          })
          .where(eq(nagiNewsReviewJobs.newsUri, uri));
      }
      // CH 削除はソフト削除。所属投稿の channel_uri はそのまま残す（通常投稿はグローバルに残る）。
      if (collection === NAGI.channel)
        await tx
          .update(nagiChannels)
          .set({ deletedAt: new Date() })
          .where(eq(nagiChannels.uri, uri));
      if (collection === NAGI.zenkatsu)
        // 本人のレコードなので削除は尊重するが、行は残す（論理削除）。
        // 物理削除にすると、消して出し直せてしまう。
        await removeZenkatsuSubmission(tx, uri);
      if (collection === NAGI.cardGet)
        // 所持そのものは card_instances が権威。控えを消しても手札は減らない。
        await removeCardGet(tx, uri);
      if (collection === NAGI.radio)
        // 公開をやめた。引用しているポストは残り、引用カードは「表示できません」になる。
        await removeRadioShare(tx, uri);
      if (collection === NAGI.omikuji)
        // 紐から外す。引いた記録は残るので、引き直しはできない（SEASON-09/11）。
        await removeOmikujiRecord(tx, uri);
      if (collection === NAGI.profile)
        await tx.delete(nagiProfiles).where(eq(nagiProfiles.did, did));
      if (collection === NAGI.emojiExplanationComment)
        await removeEmojiComment(tx, uri);
      if (collection === BLUEMOJI_ITEM) {
        // 絵文字へのコメントの行も消す（docs/emoji-explanation-records.md 7.2節）。
        await removeCommentsOnEmojis(tx, [uri]);
        await tx.delete(nagiEmojis).where(eq(nagiEmojis.uri, uri));
        // 解説の公開の履歴も消す（同じ URI で作り直された絵文字に前の解説が付かないように）。
        // botたんの PDS のレコードの印（emoji_explanation_records）は残し、調整ワーカーがレコードを消してから外す。
        await tx
          .delete(nagiEmojiExplanationHistory)
          .where(eq(nagiEmojiExplanationHistory.emojiUri, uri));
      }
      if (collection === NAGI.emojiExplanation)
        await removeEmojiExplanationRecord(tx, uri);
    } else if (validateRecord(collection, commit.record, isArticle)) {
      const value: any = commit.record;
      const createdAt = new Date(value.createdAt);
      const reconciledPostIndexedAt =
        reconcile && collection === NAGI.post
          ? reconciledIndexedAt(createdAt)
          : undefined;
      if (collection === NAGI.post) {
        // 既存投稿の cid が変わり、かつ見える内容が変わった＝投稿後編集。翻訳キャッシュ破棄・
        // edited フラグ・再判定に使う。クロスポスト参照の追記など付帯情報だけの更新は編集にしない。
        // 記事は document から組み立てた値なので、従来どおり cid の変化で判定する。
        const isEdit =
          !!existingPost[0] &&
          existingPost[0].cid !== commit.cid &&
          (isArticle ||
            hasPostContentChange(existingPost[0].recordJson, value));
        articleChanged = isArticle && (!existingPost[0] || isEdit);
        // 所属チャンネルはこっそりと同じくスレッドルートが所有する。返信は自分のレコードの
        // channel を見ない（旧クライアントが複製した値が残っていても無視する）ことで、
        // ルートの編集で所属が変わってもスレッド全体が必ず一致する。ルート未取り込みの
        // 間は null になるが、後からルートが届いた時点で下の伝播 UPDATE が埋める。
        const replyRootUri: string | null = value.reply?.root?.uri ?? null;
        const channelUri = replyRootUri
          ? ((
              await tx
                .select({ channelUri: nagiPosts.channelUri })
                .from(nagiPosts)
                .where(eq(nagiPosts.uri, replyRootUri))
                .limit(1)
            )[0]?.channelUri ?? null)
          : (value.channel?.uri ?? null);
        if (isEdit) {
          await tx
            .delete(nagiTranslations)
            .where(eq(nagiTranslations.postUri, uri));
          operatorEdited = { kind: "post", uri };
        }
        await tx
          .insert(nagiPosts)
          .values({
            uri,
            cid: commit.cid,
            rkey: commit.rkey,
            did,
            text: value.text,
            facets: value.facets,
            tags: extractTags(value),
            langs: value.langs,
            recordJson: value,
            moderationLabels: [],
            moderationVersion,
            selfLabels: extractSelfLabels(value),
            replyRootUri: value.reply?.root.uri,
            replyParentUri: value.reply?.parent.uri,
            embedImages: embedImages(value),
            embedVideo: embedVideo(value),
            quoteUri:
              value.embed?.$type === `${NAGI.post}#quote`
                ? value.embed.record.uri
                : null,
            quoteCid:
              value.embed?.$type === `${NAGI.post}#quote`
                ? value.embed.record.cid
                : null,
            kossori: value.kossori === true,
            channelUri,
            appviewOnly,
            repoRev: commit.rev,
            recordCreatedAt: createdAt,
            ...(reconciledPostIndexedAt
              ? { indexedAt: reconciledPostIndexedAt }
              : {}),
            edited: false,
            deletedAt: null,
          })
          .onConflictDoUpdate({
            target: nagiPosts.uri,
            set: {
              cid: commit.cid,
              text: value.text,
              facets: value.facets,
              tags: extractTags(value),
              langs: value.langs,
              recordJson: value,
              // 内容が変わった編集のときだけ判定待ちに戻す。Jetstream の再配信や
              // 付帯情報だけの更新では再判定しない。
              ...(isEdit ? { moderationLabels: [], moderationVersion } : {}),
              selfLabels: extractSelfLabels(value),
              replyRootUri: value.reply?.root.uri ?? null,
              replyParentUri: value.reply?.parent.uri ?? null,
              embedImages: embedImages(value),
              embedVideo: embedVideo(value),
              quoteUri:
                value.embed?.$type === `${NAGI.post}#quote`
                  ? value.embed.record.uri
                  : null,
              quoteCid:
                value.embed?.$type === `${NAGI.post}#quote`
                  ? value.embed.record.cid
                  : null,
              kossori: value.kossori === true,
              channelUri,
              appviewOnly,
              repoRev: commit.rev,
              recordCreatedAt: createdAt,
              // cid 変化を観測した編集で true。cid 不変の再処理ではフラグを戻さない（単調）。
              edited: isEdit ? true : sql`${nagiPosts.edited}`,
              // 本文が変わった編集では意味検索の埋め込みを無効化し、EmbeddingWorker に
              // 新しい本文で再生成させる。cid 不変の再処理では既存埋め込みを保持する。
              ...(isEdit ? { embedding: null } : {}),
              deletedAt: null,
            },
          });
        await hideGatedReplies(tx, uri, did, value.replyGate, config.botDid);
        // 本文の編集を記憶へ反映する。こっそりも覚えるようになったので、
        // 非公開化は行の削除ではなく visibility の付け替えで表す。公開へ戻す編集も
        // 同じ経路で戻るよう、毎回どちらの値も書く。
        const memoryHash = botMemoryContentHash(value.text);
        await tx
          .update(bot_memory_documents)
          .set({
            content: value.text,
            content_hash: memoryHash,
            visibility: value.kossori === true ? "kossori" : "public",
            embedding: sql`case when ${bot_memory_documents.content_hash} is distinct from ${memoryHash} then null else ${bot_memory_documents.embedding} end`,
            embedding_model: sql`case when ${bot_memory_documents.content_hash} is distinct from ${memoryHash} then null else ${bot_memory_documents.embedding_model} end`,
            deleted_at: null,
            updated_at: new Date(),
          })
          .where(eq(bot_memory_documents.source_uri, uri));
        // スレッドルートの所属を配下の返信へ配る。これ1つで「返信がルートより先に届いた
        // （firehose の順序前後・reconcile・backfill）」と「ルートの編集で所属が変わった」の
        // 両方を吸収する。差分がある行だけ触るので、通常の新規投稿では0行更新で済む。
        if (!replyRootUri)
          await tx
            .update(nagiPosts)
            .set({ channelUri })
            .where(
              and(
                eq(nagiPosts.replyRootUri, uri),
                sql`${nagiPosts.channelUri} is distinct from ${channelUri}::text`,
              ),
            );
        if (
          shouldStartEnglishPrewarm(
            Boolean(existingPost[0]),
            reconcile,
            value.langs,
          ) &&
          !hasContentWarning(value.text)
        ) {
          englishPrewarmUris.push(uri);
        }
        // 新規投稿が節目に達したら自動分析（Nagi投稿+リアクション）をキューする。発火点は
        // 10 → 100 → 200 → 300 → …。編集(existingPost)ではカウントが変わらないので発火させない。
        // 件数はプロフィールの postCount と同条件（非削除の全投稿）で数える。
        if (!existingPost[0] && did !== config.botDid) {
          const [counted] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(nagiPosts)
            .where(and(eq(nagiPosts.did, did), isNull(nagiPosts.deletedAt)));
          const count = counted?.count ?? 0;
          // 100件ごとは定期リフレッシュなので、分析の有無を問わず撃つ。
          let shouldQueue = count > 0 && count % NAGI_ANALYSIS_POSTS_INTERVAL === 0;
          // 10件は「初回登録時の Bluesky 分析が成立しなかった人」の受け皿。Bluesky に投稿が
          // 無い Nagi 専用ユーザーや、bot がブロックされていて読めない人は初回がスキップされ、
          // 従来は100件まで名刺が出なかった。既に分析があるなら不要なので、そのときは撃たない。
          if (!shouldQueue && count === FIRST_NAGI_ANALYSIS_POSTS) {
            const existingAnalysis = await tx
              .select({ did: nagiActorAnalyses.did })
              .from(nagiActorAnalyses)
              .where(eq(nagiActorAnalyses.did, did))
              .limit(1);
            shouldQueue = !existingAnalysis[0];
          }
          if (shouldQueue) {
            await tx
              .insert(nagiAnalysisJobs)
              .values({
                id: `${did}#nagi#${count}`,
                did,
                source: "nagi",
                postCountAt: count,
              })
              .onConflictDoNothing();
          }
        }
        if (
          shouldEnqueueBotReply({
            isNewPost: !existingPost[0],
            reconcile,
            appviewOnly,
            trackJetstream,
            operation: commit.operation,
            kossori: value.kossori === true,
          })
        ) {
          const freq = await loadReplyFreq(did, tx);
          const decision = decideNagiReplyJob(
            value,
            did,
            config.botDid,
            // 登録の無い DID の作成・更新は applyMutation の入口で捨てている。
            true,
            { sourceUri: uri, freq },
          );
          // 見送った投稿の絵文字リアクションと贈り物は、nagi_bot_server の Jetstream 側が回す
          // （判定は URI で決まるので、こちらで外れた投稿はあちらでも外れる。#293）。
          if (!decision.enqueue && decision.reason === "freq")
            console.log(`[INFO][NAGI][${did}] Ignored post, REASON: freq (user_freq: ${freq})`);
          if (decision.enqueue) {
            const inserted = await tx
              .insert(nagiBotReplyJobs)
              .values({
                sourceUri: uri,
                sourceCid: commit.cid,
                authorDid: did,
                recordJson: value,
              })
              .onConflictDoNothing()
              .returning({ sourceUri: nagiBotReplyJobs.sourceUri });
            if (inserted.length && decision.toBot)
              botReplyMemory = { did, uri, text: value.text };
          }
        }
      }
      if (collection === NAGI.news) {
        const normalizedUrl = new URL(value.url);
        normalizedUrl.hash = "";
        [
          "utm_source",
          "utm_medium",
          "utm_campaign",
          "utm_term",
          "utm_content",
        ].forEach((key) => normalizedUrl.searchParams.delete(key));
        await tx
          .insert(nagiNews)
          .values({
            uri,
            cid: commit.cid,
            rkey: commit.rkey,
            did,
            articleId: value.articleId,
            url: value.url,
            normalizedUrl: normalizedUrl.toString(),
            titleJa: value.titleJa,
            sourceName: value.sourceName ?? null,
            sourceUrl: value.sourceUrl ?? null,
            publishedAt: value.publishedAt ? new Date(value.publishedAt) : null,
            langs: value.langs,
            moderationLabels: [],
            moderationVersion,
            recordCreatedAt: createdAt,
            deletedAt: null,
          })
          .onConflictDoUpdate({
            target: nagiNews.uri,
            set: {
              cid: commit.cid,
              url: value.url,
              normalizedUrl: normalizedUrl.toString(),
              titleJa: value.titleJa,
              sourceName: value.sourceName ?? null,
              sourceUrl: value.sourceUrl ?? null,
              publishedAt: value.publishedAt
                ? new Date(value.publishedAt)
                : null,
              langs: value.langs,
              moderationLabels: sql`case when ${nagiNews.cid} is distinct from excluded.cid then '{}'::text[] else ${nagiNews.moderationLabels} end`,
              moderationVersion: sql`case when ${nagiNews.cid} is distinct from excluded.cid then ${moderationVersion}::text else ${nagiNews.moderationVersion} end`,
              recordCreatedAt: createdAt,
              deletedAt: null,
              // 意味検索の埋め込みソース(titleJa)が変わったら再生成させる。
              embedding: sql`case when ${nagiNews.titleJa} is distinct from excluded.title_ja then null else ${nagiNews.embedding} end`,
            },
          });
      }
      if (collection === NAGI.channel) {
        await tx
          .insert(nagiChannels)
          .values({
            uri,
            cid: commit.cid,
            rkey: commit.rkey,
            did,
            name: value.name,
            description: value.description ?? null,
            bannerCid: value.banner?.ref?.$link ?? null,
            pinnedPostUri: value.pinnedPost?.uri ?? null,
            pinnedPostCid: value.pinnedPost?.cid ?? null,
            moderationLabels: [],
            moderationVersion,
            recordCreatedAt: createdAt,
            deletedAt: null,
          })
          .onConflictDoUpdate({
            target: nagiChannels.uri,
            set: {
              cid: commit.cid,
              name: value.name,
              description: value.description ?? null,
              bannerCid: value.banner?.ref?.$link ?? null,
              pinnedPostUri: value.pinnedPost?.uri ?? null,
              pinnedPostCid: value.pinnedPost?.cid ?? null,
              moderationLabels: sql`case when ${nagiChannels.cid} is distinct from excluded.cid then '{}'::text[] else ${nagiChannels.moderationLabels} end`,
              moderationVersion: sql`case when ${nagiChannels.cid} is distinct from excluded.cid then ${moderationVersion}::text else ${nagiChannels.moderationVersion} end`,
              recordCreatedAt: createdAt,
              deletedAt: null,
            },
          });
      }
      if (collection === NAGI.zenkatsu) {
        // 所持・クールダウン・当日かの照合はここが唯一の防御線。合わないレコードは索引しない
        // （repo には残るが記録には出ない ＝ AT Protocol の通常の動作）。
        const result = await indexZenkatsuSubmission(tx, {
          uri,
          cid: commit.cid,
          did,
          rkey: commit.rkey,
          record: value,
        });
        // 意図付きは判定後にモデレーションワーカーが起こす（下の wakeModerationWorker）。
        if (result.indexed && !result.awaitingModeration)
          zenkatsuCommentUri = uri;
        if (!result.indexed)
          console.info(
            `[INFO] zenkatsu record rejected (${result.reason}): ${uri}`,
          );
      }
      if (collection === NAGI.emojiExplanationComment) {
        // 登録の無い人のものは関数の入口で捨ててある（決定8）。件数の制限は付けない。
        // 表示するかは visibleEmojiComment が決める（判定・解説の有無・長さ・運営の措置）。
        await indexEmojiComment(tx, {
          uri,
          cid: commit.cid,
          did,
          record: value,
          moderationVersion,
        });
        // コメントが付いたことは当面だれにも通知しない（決定9）。足すときはここ1か所で、
        // 既存の通知（nagi.notifications）と同じく insert して pushJobs へ積む。
      }
      if (collection === NAGI.cardGet) {
        // 「引いた」という申告を card_draws と突き合わせる。一致しなければ索引しない
        // ＝ repo に書けても、引いていないカードをニュースに出すことはできない。
        const result = await indexCardGet(tx, {
          uri,
          cid: commit.cid,
          did,
          rkey: commit.rkey,
          record: value,
        });
        if (!result.indexed)
          console.info(
            `[INFO] cardGet record rejected (${result.reason}): ${uri}`,
          );
      }
      if (collection === NAGI.omikuji) {
        // AppView が割り当てた年と結び目に一致する控えだけを索引する。内容は控えから読まない。
        const result = await indexOmikujiRecord(tx, {
          uri,
          cid: commit.cid,
          did,
          rkey: commit.rkey,
          record: value,
        });
        if (!result.indexed)
          console.info(`[INFO] omikuji record rejected (${result.reason}): ${uri}`);
      }
      if (collection === NAGI.radio) {
        // 本人の ready な放送と照合できたものだけを索引する。他人の回は引けない。
        const result = await indexRadioShare(tx, {
          uri,
          cid: commit.cid,
          did,
          rkey: commit.rkey,
          record: value,
        });
        if (!result.indexed)
          console.info(
            `[INFO] radio record rejected (${result.reason}): ${uri}`,
          );
      }
      if (collection === NAGI.reaction) {
        const emoji = bluemoji ? bluemoji.name : value.emoji.normalize("NFC");
        const emojiKey = bluemoji?.uri ?? emoji;
        const existing = await tx
          .select({
            uri: nagiReactions.uri,
            did: nagiReactions.did,
            subjectUri: nagiReactions.subjectUri,
            emojiKey: nagiReactions.emojiKey,
            createdAt: nagiReactions.createdAt,
          })
          .from(nagiReactions)
          .where(
            or(
              eq(nagiReactions.uri, uri),
              and(
                eq(nagiReactions.did, did),
                eq(nagiReactions.subjectUri, value.subject.uri),
                eq(nagiReactions.emojiKey, emojiKey),
              ),
            ),
          );
        const sameUri = existing.find((row) => row.uri === uri);
        const sameMeaning = existing.find(
          (row) =>
            row.did === did &&
            row.subjectUri === value.subject.uri &&
            row.emojiKey === emojiKey,
        );
        semanticRecordAccepted = shouldAcceptSemanticRecord(sameMeaning, {
          uri,
          createdAt,
        });
        if (!semanticRecordAccepted) {
          // 同じ URI の内容が別の意味キーへ変更された場合、古い投影だけは残さない。
          if (sameUri && sameUri.uri !== sameMeaning?.uri) {
            await tx
              .delete(nagiNotifications)
              .where(eq(nagiNotifications.reasonUri, sameUri.uri));
            await tx
              .delete(nagiReactions)
              .where(eq(nagiReactions.uri, sameUri.uri));
          }
        } else {
          if (
            sameUri &&
            (sameUri.did !== did ||
              sameUri.subjectUri !== value.subject.uri ||
              sameUri.emojiKey !== emojiKey)
          )
            await tx
              .delete(nagiNotifications)
              .where(eq(nagiNotifications.reasonUri, sameUri.uri));
          if (sameMeaning && sameMeaning.uri !== uri) {
            await tx
              .delete(nagiNotifications)
              .where(eq(nagiNotifications.reasonUri, sameMeaning.uri));
            await tx
              .delete(nagiReactions)
              .where(eq(nagiReactions.uri, sameMeaning.uri));
          }
          await tx
            .insert(nagiReactions)
            .values({
              uri,
              cid: commit.cid,
              did,
              subjectUri: value.subject.uri,
              emoji,
              emojiUri: bluemoji?.uri ?? null,
              emojiKey,
              createdAt,
            })
            .onConflictDoUpdate({
              target: nagiReactions.uri,
              set: {
                cid: commit.cid,
                subjectUri: value.subject.uri,
                emoji,
                emojiUri: bluemoji?.uri ?? null,
                emojiKey,
                createdAt,
              },
            });
        }
      }
      if (collection === NAGI.diary) {
        const existing = await tx
          .select({
            uri: nagiDiaries.uri,
            subjectDid: nagiDiaries.subjectDid,
            diaryDate: nagiDiaries.diaryDate,
            createdAt: nagiDiaries.recordCreatedAt,
          })
          .from(nagiDiaries)
          .where(
            or(
              eq(nagiDiaries.uri, uri),
              and(
                eq(nagiDiaries.subjectDid, value.subject),
                eq(nagiDiaries.diaryDate, value.date),
              ),
            ),
          );
        const sameUri = existing.find((row) => row.uri === uri);
        const sameMeaning = existing.find(
          (row) =>
            row.subjectDid === value.subject && row.diaryDate === value.date,
        );
        semanticRecordAccepted = shouldAcceptSemanticRecord(sameMeaning, {
          uri,
          createdAt,
        });
        if (!semanticRecordAccepted) {
          if (sameUri && sameUri.uri !== sameMeaning?.uri) {
            await tx
              .delete(nagiNotifications)
              .where(eq(nagiNotifications.reasonUri, sameUri.uri));
            await tx
              .delete(nagiDiaries)
              .where(eq(nagiDiaries.uri, sameUri.uri));
          }
        } else {
          if (
            sameUri &&
            (sameUri.subjectDid !== value.subject ||
              sameUri.diaryDate !== value.date)
          )
            await tx
              .delete(nagiNotifications)
              .where(eq(nagiNotifications.reasonUri, sameUri.uri));
          if (sameMeaning && sameMeaning.uri !== uri) {
            await tx
              .delete(nagiNotifications)
              .where(eq(nagiNotifications.reasonUri, sameMeaning.uri));
            await tx
              .delete(nagiDiaries)
              .where(eq(nagiDiaries.uri, sameMeaning.uri));
          }
          await tx
            .insert(nagiDiaries)
            .values({
              uri,
              cid: commit.cid,
              did,
              subjectDid: value.subject,
              diaryDate: value.date,
              text: value.text,
              titleJa: value.titleJa ?? null,
              titleEn: value.titleEn ?? null,
              emoji: value.emoji ?? null,
              postCount: value.postCount ?? null,
              // その日の材料にこっそり投稿が混ざったかの記録。日記はどれも本人限定なので、
              // 表示の出し分けには使わない。
              isPrivate: value.isPrivate === true,
              langs: value.langs ?? null,
              recordCreatedAt: createdAt,
            })
            .onConflictDoUpdate({
              target: nagiDiaries.uri,
              set: {
                cid: commit.cid,
                subjectDid: value.subject,
                diaryDate: value.date,
                text: value.text,
                titleJa: value.titleJa ?? null,
                titleEn: value.titleEn ?? null,
                emoji: value.emoji ?? null,
                postCount: value.postCount ?? null,
                langs: value.langs ?? null,
                recordCreatedAt: createdAt,
              },
            });
        }
        // 日記はポストではないのでタイムラインには出ない。本人への通知だけが入口。
        if (semanticRecordAccepted && value.subject !== did) {
          const inserted = await tx
            .insert(nagiNotifications)
            .values({
              recipientDid: value.subject,
              type: "diary",
              actorDid: did,
              subjectUri: uri,
              reasonUri: uri,
            })
            .onConflictDoNothing()
            .returning({ id: nagiNotifications.id });
          if (inserted.length)
            pushJobs.push({
              recipientDid: value.subject,
              type: "diary",
              actorDid: did,
              notificationId: inserted[0].id,
              contentText: preview(
                value.titleJa ?? value.titleEn ?? value.text,
              ),
            });
        }
      }
      if (collection === NAGI.emojiExplanation)
        await indexEmojiExplanationRecord(tx, {
          uri,
          cid: commit.cid,
          record: value as EmojiExplanationRecord,
        });
      if (collection === BLUEMOJI_ITEM) {
        // インデックスするのは Nagi ユーザーの絵文字のみ。それ以外はリアクション等で
        // 参照された時点でオンデマンドに取り込む（services/emoji.ts）。参照によって
        // 取り込み済みの外部絵文字は、PDS照合や update で最新値へ追従させる。
        const [profile, existingEmoji] = await Promise.all([
          tx
            .select({ did: nagiProfiles.did })
            .from(nagiProfiles)
            .where(eq(nagiProfiles.did, did))
            .limit(1),
          tx
            .select({ uri: nagiEmojis.uri, cid: nagiEmojis.cid })
            .from(nagiEmojis)
            .where(eq(nagiEmojis.uri, uri))
            .limit(1),
        ]);
        if (profile[0] || existingEmoji[0])
          await indexEmoji(tx, { uri, cid: commit.cid, did, record: value });
        if (existingEmoji[0] && existingEmoji[0].cid !== commit.cid)
          operatorEdited = { kind: "emoji", uri };
      }
      if (collection === NAGI.profile) {
        await tx
          .insert(nagiProfiles)
          .values({
            did,
            displayName: value.displayName,
            description: value.description,
            avatarCid: value.avatar?.ref?.$link,
            moderationLabels: [],
            moderationVersion,
            createdAt,
          })
          .onConflictDoUpdate({
            target: nagiProfiles.did,
            set: {
              displayName: value.displayName,
              description: value.description,
              avatarCid: value.avatar?.ref?.$link,
              // 表示名・説明・アバターのどれかが変われば判定待ちに戻す。
              moderationLabels: sql`case when (${nagiProfiles.displayName} is distinct from excluded.display_name) or (${nagiProfiles.description} is distinct from excluded.description) or (${nagiProfiles.avatarCid} is distinct from excluded.avatar_cid) then '{}'::text[] else ${nagiProfiles.moderationLabels} end`,
              moderationVersion: sql`case when (${nagiProfiles.displayName} is distinct from excluded.display_name) or (${nagiProfiles.description} is distinct from excluded.description) or (${nagiProfiles.avatarCid} is distinct from excluded.avatar_cid) then ${moderationVersion}::text else ${nagiProfiles.moderationVersion} end`,
              // 意味検索の埋め込みソース(displayName/description)が変わったら再生成させる
              // （analysisJa 側の更新は NagiAnalysisFeature が別途 NULL リセットする）。
              embedding: sql`case when (${nagiProfiles.displayName} is distinct from excluded.display_name) or (${nagiProfiles.description} is distinct from excluded.description) then null else ${nagiProfiles.embedding} end`,
            },
          });
        // 初回登録（プロフィール新規作成）時のみ、Bluesky 投稿を対象に自動分析をキューする。
        // 既に分析済みなら再登録でも再実行しない（job id と分析行の両方で冪等）。
        if (!existingProfile[0] && did !== config.botDid) {
          const existingAnalysis = await tx
            .select({ did: nagiActorAnalyses.did })
            .from(nagiActorAnalyses)
            .where(eq(nagiActorAnalyses.did, did))
            .limit(1);
          if (!existingAnalysis[0]) {
            await tx
              .insert(nagiAnalysisJobs)
              .values({ id: `${did}#first`, did, source: "bluesky" })
              .onConflictDoNothing();
          }
        }
      }
      let replyRecipientDid: string | undefined;
      if (collection === NAGI.post && value.reply?.parent?.uri) {
        const parent = await tx
          .select()
          .from(nagiPosts)
          .where(
            and(
              eq(nagiPosts.uri, value.reply.parent.uri),
              isNull(nagiPosts.deletedAt),
            ),
          )
          .limit(1);
        if (parent[0] && parent[0].did !== did) {
          // サイレント時も返信先を覚え、同じ相手への mention 通知へ迂回させない。
          replyRecipientDid = parent[0].did;
          if (shouldNotifyReply(value)) {
            const inserted = await tx
              .insert(nagiNotifications)
              .values({
                recipientDid: parent[0].did,
                type: "reply",
                actorDid: did,
                subjectUri: parent[0].uri,
                reasonUri: uri,
              })
              .onConflictDoNothing()
              .returning({ id: nagiNotifications.id });
            if (inserted.length)
              pushJobs.push({
                recipientDid: parent[0].did,
                type: "reply",
                actorDid: did,
                notificationId: inserted[0].id,
                contentText: postPushBody({
                  text: value.text,
                  contentWarning: hasContentWarning(value.text),
                  hasImages: Boolean(embedImages(value)),
                  hasVideo: Boolean(embedVideo(value)),
                  hasQuote: value.embed?.$type === `${NAGI.post}#quote`,
                }),
              });
          }
        }
      }
      if (collection === NAGI.post && Array.isArray(value.facets)) {
        const mentionedDids = mentionNotificationRecipients(
          [
            ...new Set<string>(
              value.facets.flatMap((facet: any) =>
                Array.isArray(facet?.features)
                  ? facet.features
                      .filter(
                        (feature: any) =>
                          feature?.$type === "app.bsky.richtext.facet#mention" &&
                          typeof feature.did === "string",
                      )
                      .map((feature: any) => feature.did as string)
                  : [],
              ),
            ),
          ],
          did,
          replyRecipientDid,
        );
        if (mentionedDids.length) {
          const profiles = await tx
            .select({ did: nagiProfiles.did })
            .from(nagiProfiles)
            .where(inArray(nagiProfiles.did, mentionedDids));
          for (const { did: recipientDid } of profiles) {
            const inserted = await tx
              .insert(nagiNotifications)
              .values({
                recipientDid,
                type: "mention",
                actorDid: did,
                subjectUri: uri,
                reasonUri: uri,
              })
              .onConflictDoNothing()
              .returning({ id: nagiNotifications.id });
            if (inserted.length)
              pushJobs.push({
                recipientDid,
                type: "mention",
                actorDid: did,
                notificationId: inserted[0].id,
                contentText: postPushBody({
                  text: value.text,
                  contentWarning: hasContentWarning(value.text),
                  hasImages: Boolean(embedImages(value)),
                  hasVideo: Boolean(embedVideo(value)),
                  hasQuote: value.embed?.$type === `${NAGI.post}#quote`,
                }),
              });
          }
        }
      }
      if (collection === NAGI.reaction && semanticRecordAccepted) {
        // リアクションの宛先は、subject の collection で解決先が変わる。
        // 以前は投稿テーブルしか見ていなかったので、ゼンカツやカードへのリアクションは
        // subject が見つからず**黙って捨てられていた**（例外も出ないので気付けない）。
        const target = await resolveReactionSubject(tx, value.subject.uri);
        if (target && target.did !== did) {
          // 同じ相手・同じ対象は5分単位で1件にまとめ、Push はその最初だけ。
          // 一度通知した絵文字の付け直しは Push せず、外す前の既読状態で戻す（付け外しのいたずら対策）。
          const { pushNotificationId } = await insertReactionNotification(tx, {
            recipientDid: target.did,
            actorDid: did,
            subjectUri: target.uri,
            reasonUri: uri,
            emojiKey: bluemoji?.uri ?? value.emoji.normalize("NFC"),
            now: new Date(),
          });
          if (pushNotificationId)
            pushJobs.push({
              recipientDid: target.did,
              type: "reaction",
              actorDid: did,
              notificationId: pushNotificationId,
              actionText: bluemoji
                ? `:${bluemoji.name}:`
                : preview(value.emoji, 8),
              contentText: target.contentText,
            });
        }
      }
    }
    if (id) {
      await tx
        .insert(nagiProcessedEvents)
        .values({ id, timeUs: Number(evt.time_us) })
        .onConflictDoNothing();
      await tx
        .insert(nagiIngestState)
        .values({ key: "jetstream", cursor: Number(evt.time_us) })
        .onConflictDoUpdate({
          target: nagiIngestState.key,
          set: {
            cursor: sql`greatest(${nagiIngestState.cursor}, excluded.cursor)`,
            updatedAt: new Date(),
          },
        });
    }
  });
  if (zenkatsuCommentUri) void startZenkatsuComment(zenkatsuCommentUri);
  // 記憶・計上は返信に必須ではないので、取り込みを待たせず失敗も握る。
  if (botReplyMemory) {
    const { did: authorDid, uri: sourceUri, text } = botReplyMemory;
    void recordNagiReplyToBot(authorDid, sourceUri, text).catch((error) =>
      console.error("[ERROR][APPVIEW] Failed to record reply to bot", {
        uri: sourceUri,
        error,
      }),
    );
  }
  if (articleChanged)
    await requestArticleClientRebuild(`blog article=${uri}`);
  if (operatorEdited) void notifyOperatorEdited(operatorEdited.kind, operatorEdited.uri);
  // コミット後に配信。送信失敗はイングェストに影響させない。
  if (emitPush && pushJobs.length) dispatchPushAll(pushJobs);
  for (const postUri of englishPrewarmUris) startEnglishPrewarm(postUri);
  // 判定待ちの行が増えたことだけ知らせる。await しない（判定を待たないのが要件）。
  if (moderated) wakeModerationWorker();
  return { cursorAdvanced: trackJetstream };
}

/**
 * リアクションの宛先を解決する。
 *
 * subject は AT-URI なので collection で振り分ける。**ゼンカツもドローの控えも
 * ユーザー自身の repo にあるので、宛先は常に「レコードの持ち主」で足りる。**
 * botたん の repo に置いていたら、素直に持ち主へ通知すると botたん に届いてしまうところだった。
 */
async function resolveReactionSubject(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  subjectUri: string,
): Promise<{ did: string; uri: string; contentText: PushText } | undefined> {
  const collection = subjectUri.split("/")[3];

  if (collection === NAGI.zenkatsu) {
    const [row] = await tx
      .select({
        did: nagiZenkatsuSubmissions.did,
        uri: nagiZenkatsuSubmissions.uri,
        themeVolume: nagiZenkatsuSubmissions.themeVolume,
        themeNumber: nagiZenkatsuSubmissions.themeNumber,
      })
      .from(nagiZenkatsuSubmissions)
      .where(
        and(
          eq(nagiZenkatsuSubmissions.uri, subjectUri),
          isNull(nagiZenkatsuSubmissions.deletedAt),
        ),
      )
      .limit(1);
    if (!row) return undefined;
    const cards = await tx
      .select({
        cardVolume: nagiZenkatsuCards.cardVolume,
        cardNumber: nagiZenkatsuCards.cardNumber,
      })
      .from(nagiZenkatsuCards)
      .where(eq(nagiZenkatsuCards.submissionUri, subjectUri))
      .orderBy(asc(nagiZenkatsuCards.position));
    const theme = getThemeDef(row.themeVolume, row.themeNumber);
    return {
      did: row.did,
      uri: row.uri,
      contentText: cardSubjectPushBody({
        kind: "zenkatsu",
        ...(theme ? { theme: { ja: theme.textJa, en: theme.textEn } } : {}),
        cardNames: cards.flatMap((c) => {
          const def = resolveCardDef(c.cardVolume, c.cardNumber);
          return def ? [{ ja: def.nameJa, en: def.nameEn }] : [];
        }),
      }),
    };
  }

  if (collection === NAGI.cardGet) {
    const [row] = await tx
      .select()
      .from(nagiCardGets)
      .where(and(eq(nagiCardGets.uri, subjectUri), isNull(nagiCardGets.deletedAt)))
      .limit(1);
    if (!row) return undefined;
    const def = resolveCardDef(row.cardVolume, row.cardNumber);
    if (!def) return undefined;
    return {
      did: row.did,
      uri: row.uri,
      contentText: cardSubjectPushBody({
        kind: "cardGet",
        cardName: { ja: def.nameJa, en: def.nameEn },
      }),
    };
  }

  const [post] = await tx
    .select()
    .from(nagiPosts)
    .where(and(eq(nagiPosts.uri, subjectUri), isNull(nagiPosts.deletedAt)))
    .limit(1);
  if (!post) return undefined;
  return {
    did: post.did,
    uri: post.uri,
    contentText: postPushBody({
      text: post.text,
      contentWarning: hasContentWarning(post.text),
      hasImages: Array.isArray(post.embedImages) && post.embedImages.length > 0,
      hasVideo: Boolean(post.embedVideo),
      hasQuote: Boolean(post.quoteUri),
    }),
  };
}
