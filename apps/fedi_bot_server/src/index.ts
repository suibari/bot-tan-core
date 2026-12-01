import { resolveFeatureIntents } from "@bsky-affirmative-bot/bot-brain/feature-intent";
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
  setFediReplyFrequency,
  upsertFediFollower,
} from "@bsky-affirmative-bot/database";
import express from "express";
import { loadFediConfig } from "./config.js";
import { FollowerManager } from "./followers.js";
import { MisskeyApi } from "./misskey/api.js";
import { MisskeyStream, NoteDeduper } from "./misskey/stream.js";
import type { MisskeyNote } from "./misskey/types.js";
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
import { publishFediScheduledPost, type ScheduledPostWire } from "./scheduledPost.js";
import { handleScheduledReply } from "./scheduledReply.js";
import { answerFediQuestion, replyToFediScheduledPost } from "./scheduledReplyGeneration.js";
import { SendQueue } from "./sendQueue.js";

/** @types/express の型が pnpm の配置で解決しきれないので、使う形だけを書く */
type JsonResponse = { status(code: number): { json(body: unknown): void } };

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

  // 返信は常に home。パブリックを返信で埋めない（misskey.io 規約、docs/fedi-bot.md）
  const createReply = (target: MisskeyNote, text: string) =>
    api.createNote({ text, replyId: target.id, visibility: "home" });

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
      visibility: "home",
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
    onReaction: () => {
      void MemoryService.incrementStats("fediReaction");
    },
    onReconnect: () => {
      void backfill().catch((error) => console.error("[ERROR][FEDI][STREAM] backfill failed:", error));
    },
  });
  stream.start();

  startWorkerLoop({
    name: "FEDI_FOLLOWER_SYNC",
    intervalMs: config.followerSyncIntervalMs,
    tick: () => followers.sync(),
    immediate: true,
  });

  // biorhythm_server からの定期ポスト。サービス間の口なので loopback だけで待つ
  const app = express();
  app.post("/posts/scheduled", express.json({ limit: "256kb" }), async (req: { body?: unknown }, res: JsonResponse) => {
    try {
      const outcome = await publishFediScheduledPost((req.body ?? {}) as ScheduledPostWire, {
        createPublicNote: async (text) =>
          (
            await queue.enqueueAndWait("scheduled post", () =>
              api.createNote({ text, visibility: "public" }),
            )
          )?.createdNote.id,
      });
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
