import {
  chooseAutoReactionEmoji,
  generateWhimsicalReactionReply,
  isAutoReactionRouteLocal,
} from "@bsky-affirmative-bot/bot-brain";
import { captionEmoji } from "@bsky-affirmative-bot/bot-brain/emoji-caption";
import { resolveFeatureIntents } from "@bsky-affirmative-bot/bot-brain/feature-intent";
import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import { createPredefinedReply } from "@bsky-affirmative-bot/bot-brain/predefined-reply-pipeline";
import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import {
  claimFediReplySlot,
  claimFediScheduledReply,
  claimFediTimedSlot,
  client as databaseClient,
  deleteFediFollower,
  getFediFollower,
  getFediQuestionState,
  getFediScheduledPostContext,
  listFediFollowerIds,
  MemoryService,
  releaseFediScheduledReply,
  releaseFediTimedSlot,
  reportHealthFailure,
  reportHeartbeat,
  setFediReplyFrequency,
  upsertFediFollower,
} from "@bsky-affirmative-bot/database";
import express from "express";
import { loadFediConfig } from "./config.js";
import { replyVisibilityFor } from "./filters.js";
import { FollowerManager } from "./followers.js";
import { MisskeyApi } from "./misskey/api.js";
import { MisskeyStream, NoteDeduper } from "./misskey/stream.js";
import type { MisskeyNote, MisskeyReactionNotification } from "./misskey/types.js";
import { createAnalysisImage, createFortuneImage, isTitleUsable } from "./imageFeatureGeneration.js";
import {
  ANALYZE_INTERVAL_MS,
  FORTUNE_INTERVAL_MS,
  handleAnalyze,
  handleFortune,
  type ImageFeatureDeps,
  type SentFeature,
  type ImageReply,
  type TimedColumn,
} from "./imageFeatures.js";
import { handleNote, REPLY_INTERVAL_MS } from "./noteHandler.js";
import {
  FEDI_SCHEDULED_BODY_LIMIT,
  publishFediScheduledPost,
  scheduledPostDeps,
  type ScheduledPostWire,
} from "./scheduledPost.js";
import { FediAutoReaction, FediEmojiPool } from "./autoReaction.js";
import { ReactionEmojiDescriber } from "./reactionEmoji.js";
import { handleScheduledReaction } from "./scheduledReaction.js";
import { handleScheduledReply } from "./scheduledReply.js";
import { answerFediQuestion, replyToFediScheduledPost } from "./scheduledReplyGeneration.js";
import { SendQueue } from "./sendQueue.js";

/** @types/express の型が pnpm の配置で解決しきれないので、使う形だけを書く */
type JsonResponse = { status(code: number): { json(body: unknown): void } };

/** カスタム絵文字の画像の上限。絵文字は数十KB なので、これを超えるものは読まない */
const MAX_EMOJI_IMAGE_BYTES = 2 * 1024 * 1024;

async function fetchEmojiImage(url: string) {
  const response = await safeFetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) return undefined;
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  if (!mimeType.startsWith("image/")) return undefined;
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_EMOJI_IMAGE_BYTES) return undefined;
  return { buffer, mimeType };
}

/** fedi-bot のハートビート間隔。鮮度判定（DEFAULT_FRESH_MS = 90秒）はこの3倍を見る */
const HEARTBEAT_INTERVAL_MS = 30_000;

/** 定型文リプライは2分以上待たされたら捨てる（遅れて届くと不自然） */
const MAX_REPLY_WAIT_MS = 2 * 60 * 1000;

async function main() {
  const config = loadFediConfig();
  const api = new MisskeyApi({ origin: config.origin, token: config.token, dryRun: config.dryRun });
  const me = await api.me();
  console.log(
    `[INFO][FEDI] signed in as @${me.username}@${config.host}${config.dryRun ? " (dry run)" : ""}`,
  );

  const queue = new SendQueue({
    maxPerMinute: config.maxNotesPerMinute,
    maxWaitMs: MAX_REPLY_WAIT_MS,
  });
  const followers = new FollowerManager({
    api,
    queue,
    host: config.host,
    botUserId: me.id,
    store: {
      upsert: upsertFediFollower,
      delete: deleteFediFollower,
      listIds: listFediFollowerIds,
    },
  });
  await followers.load();
  console.log(`[INFO][FEDI] loaded ${followers.count} followers`);

  // 返信は home。パブリックを返信で埋めない（misskey.io 規約、docs/fedi-bot.md）
  // フォロワー限定にも home。ダイレクトへの返事だけは、本人に届くダイレクトで返す（replyVisibilityFor）
  const createReply = (target: MisskeyNote, text: string) =>
    api.createNote({ text, replyId: target.id, ...replyVisibilityFor(target) });

  // 画像を上げてから、それを付けた返信を出す（同じジョブの中で。ドライランならどちらも送らない）
  const replyWithImage = async (target: MisskeyNote, reply: ImageReply) => {
    const file = await api.uploadFile({
      data: reply.image.data,
      name: reply.image.name,
      mimeType: reply.image.mimeType,
      comment: reply.image.alt,
    });
    return api.createNote({
      text: reply.text,
      replyId: target.id,
      ...replyVisibilityFor(target),
      ...(file ? { fileIds: [file.id] } : {}),
    });
  };
  const intervalOf: Record<TimedColumn, number> = {
    last_fortune_at: FORTUNE_INTERVAL_MS,
    last_analyze_at: ANALYZE_INTERVAL_MS,
  };
  const imageFeatureDeps: ImageFeatureDeps = {
    claim: (userId, column, now) => claimFediTimedSlot(userId, column, { now, intervalMs: intervalOf[column] }),
    release: releaseFediTimedSlot,
    checkRPD: () => MemoryService.checkRPD(),
    enqueue: (job) => queue.enqueue(job),
    replyWithImage,
    replyText: createReply,
    // ドライランでは何も送っていないので数えない。
    ...(config.dryRun
      ? {}
      : {
          recordSent: (feature: SentFeature) =>
            MemoryService.incrementStats(feature === "fortune" ? "fediFortune" : "fediAnalysis"),
        }),
  };

  const deduper = new NoteDeduper();
  let lastNoteId: string | undefined;
  // ノートは1件ずつ処理する（Ollama を並列で叩かない）
  let chain: Promise<unknown> = Promise.resolve();

  /** Ollama を使う単発の処理を、ノートと同じ列へ並べて結果を待つ */
  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const result = chain.then(task);
    chain = result.catch(() => undefined);
    return result;
  };

  const reactionEmoji = new ReactionEmojiDescriber({
    lookupLocalEmoji: (name) => api.emoji(name),
    fetchImage: fetchEmojiImage,
    caption: (input) => captionEmoji(input),
  });

  // 定型文リプライにあわせて付けるカスタム絵文字。候補は io でよく使われているものから作る
  const autoReactionEnabled = config.autoReaction && isAutoReactionRouteLocal();
  if (config.autoReaction && !autoReactionEnabled) {
    console.warn("[WARN][FEDI] auto reaction disabled: NAGI_AUTO_REACTION is not routed to local Ollama");
  }
  const emojiPool = new FediEmojiPool({
    fetchNotes: async () => [...(await api.featuredNotes()), ...(await api.localTimeline())],
    lookupLocalEmoji: (name) => api.emoji(name),
    describe: (emoji) => reactionEmoji.describeLocal(emoji),
    serialize,
  });
  const autoReaction = new FediAutoReaction({
    candidatesFor: (note, recent) => emojiPool.candidatesFor(note, recent),
    choose: (subject, candidates) => chooseAutoReactionEmoji(subject, candidates, { surface: "misskey" }),
    enqueue: (job) => queue.enqueue(job),
    createReaction: (noteId, reaction) => api.createReaction(noteId, reaction),
  });

  const processNote = (note: MisskeyNote) => {
    if (!deduper.firstSeen(note.id)) return;
    if (!lastNoteId || note.id > lastNoteId) lastNoteId = note.id;
    chain = chain
      .then(() =>
        handleNote(note, {
          host: config.host,
          botUserId: me.id,
          isFollower: (id) => followers.isFollower(id),
          getReplyFrequency: async (userId) => (await getFediFollower(userId))?.reply_freq,
          setReplyFrequency: setFediReplyFrequency,
          claimReplySlot: (userId, now) =>
            claimFediReplySlot(userId, { now, intervalMs: REPLY_INTERVAL_MS }),
          resolveIntents: (input) => resolveFeatureIntents(input),
          createPredefinedReply: (input) => createPredefinedReply(input, { surface: "fedi" }),
          enqueue: (job) => queue.enqueue(job),
          createReply,
          ...(autoReactionEnabled ? { autoReact: (context) => autoReaction.react(context) } : {}),
          ...(config.dryRun
            ? {}
            : { recordAffirmation: (userId: string) => MemoryService.logUsage("fediAffirmation", userId) }),
          handleScheduledReply: (input) =>
            handleScheduledReply(input, {
              getQuestionState: getFediQuestionState,
              getScheduledPostContext: getFediScheduledPostContext,
              claim: claimFediScheduledReply,
              release: releaseFediScheduledReply,
              checkRPD: () => MemoryService.checkRPD(),
              answerQuestion: (userinfo, theme) => answerFediQuestion(userinfo, theme),
              replyToScheduledPost: (userinfo, botPost) => replyToFediScheduledPost(userinfo, botPost),
              enqueue: (job) => queue.enqueue(job),
              createReply,
            }),
          handleFortune: (context) =>
            handleFortune(context, { ...imageFeatureDeps, createFortune: createFortuneImage }),
          handleAnalyze: (context) =>
            handleAnalyze(context, {
              ...imageFeatureDeps,
              fetchNotes: (misskeyUserId) => api.userNotes(misskeyUserId),
              createAnalysis: (userinfo) => createAnalysisImage(userinfo),
              isTitleUsable,
            }),
        }),
      )
      .catch((error) => console.error(`[ERROR][FEDI] note ${note.id} failed:`, error));
  };

  // 定期ポストへのリアクションにお返しする。Ollama を並列で叩かないよう、ノートと同じ列に並べる
  const processReaction = (notification: MisskeyReactionNotification) => {
    chain = chain
      .then(() =>
        handleScheduledReaction(notification, {
          host: config.host,
          botUserId: me.id,
          isFollower: (id) => followers.isFollower(id),
          getQuestionState: getFediQuestionState,
          getScheduledPostContext: getFediScheduledPostContext,
          claim: claimFediScheduledReply,
          release: releaseFediScheduledReply,
          checkRPD: () => MemoryService.checkRPD(),
          describeReaction: (reaction, note) => reactionEmoji.describe(reaction, note),
          generate: async (userinfo, options) => (await generateWhimsicalReactionReply(userinfo, options))?.trim() || undefined,
          enqueue: (job) => queue.enqueue(job),
          createReply,
        }),
      )
      .catch((error) => console.error(`[ERROR][FEDI] reaction ${notification.id} failed:`, error));
  };

  const backfill = async () => {
    const sinceId = lastNoteId;
    const notes = [...(await api.timeline(sinceId)), ...(await api.mentions(sinceId))];
    notes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    console.log(`[INFO][FEDI][STREAM] backfilled ${notes.length} notes since ${sinceId ?? "start"}`);
    for (const note of notes) processNote(note);
  };

  const stream = new MisskeyStream(config.origin, config.token, {
    onNote: processNote,
    onFollowed: (user) => {
      void followers
        .onFollowed(user)
        .catch((error) => console.error(`[ERROR][FEDI][FOLLOW] ${user.id} failed:`, error));
    },
    onReaction: (notification) => {
      void MemoryService.incrementStats("fediReaction");
      processReaction(notification);
    },
    onReconnect: () => {
      void backfill().catch((error) => console.error("[ERROR][FEDI][STREAM] backfill failed:", error));
    },
    // 接続先 Misskey サーバーとの接続（上流）。fedi-bot 自身の死活とは別の部品にする
    onHealth: (event) => {
      const report = event.ok
        ? reportHeartbeat("misskey-stream", event.detail)
        : reportHealthFailure("misskey-stream", event.error);
      report.catch((error) => console.error("[ERROR][FEDI] Failed to report stream health:", error));
    },
  });
  stream.start();

  // このプロセス自体の死活（自前）。bot-tan.com のステータスボードの fedibot タイルが読む。
  // 書き込みは reportHeartbeat 側で60秒に1回へ間引かれる（bsky-bot / nagi-bot と同じ）
  startWorkerLoop({
    name: "FEDI_HEARTBEAT",
    intervalMs: HEARTBEAT_INTERVAL_MS,
    tick: () => reportHeartbeat("fedi-bot"),
    immediate: true,
  }).unref();

  if (autoReactionEnabled) {
    startWorkerLoop({
      name: "FEDI_EMOJI_POOL",
      intervalMs: config.emojiPoolRefreshMs,
      tick: () => emojiPool.refresh(),
      immediate: true,
    });
  }

  startWorkerLoop({
    name: "FEDI_FOLLOWER_SYNC",
    intervalMs: config.followerSyncIntervalMs,
    tick: () => followers.sync(),
    immediate: true,
  });

  // biorhythm_server からの定期ポスト。サービス間の口なので loopback だけで待つ
  const app = express();
  // 本文と、おはよう・気まぐれの1枚絵（base64）を受ける。夜の動画は URI と CID だけ受けて、こちらで取ってくる
  app.post("/posts/scheduled", express.json({ limit: FEDI_SCHEDULED_BODY_LIMIT }), async (req: { body?: unknown }, res: JsonResponse) => {
    try {
      const outcome = await publishFediScheduledPost(
        (req.body ?? {}) as ScheduledPostWire,
        scheduledPostDeps({ api, queue, botDid: process.env.NAGI_BOT_DID || process.env.BSKY_DID }),
      );
      res.status(outcome.status).json(outcome.body);
    } catch (error) {
      console.error("[ERROR][FEDI][SCHEDULED] failed:", error);
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  const server = app.listen(config.serverPort, "127.0.0.1", () => {
    console.log(`[INFO][FEDI] scheduled-post endpoint on 127.0.0.1:${config.serverPort}`);
  });

  const shutdown = async () => {
    server.close();
    stream.close();
    await databaseClient.end({ timeout: 5 });
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((error) => {
  console.error("[ERROR][FEDI] failed to start:", error);
  process.exit(1);
});
