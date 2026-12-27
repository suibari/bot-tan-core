import type { Server } from "node:http";
import {
  initializeDatabases,
  reportHeartbeat,
} from "@bsky-affirmative-bot/database";
import { appviewHealthService, config } from "./config.js";
import { logAiRouteTable } from "@bsky-affirmative-bot/shared-configs";
import { createInternalApp, createPublicApp } from "./app.js";
import { startJetstream } from "./ingest/jetstream.js";
import { startBlueskyPush } from "./services/blueskyPush.js";
import {
  startBotReplyIndexWorker,
  unindexedBotReplies,
} from "./ingest/botReplyIndexWorker.js";
import { startEmbeddingWorker } from "./ingest/embeddingWorker.js";
import { startModerationWorker } from "./ingest/moderationWorker.js";
import { startEmojiCaptionWorker } from "./ingest/emojiCaptionWorker.js";
import { startEmojiExplainWorker } from "./ingest/emojiExplainWorker.js";
import {
  emojiExplanationRecordStats,
  startEmojiExplanationPublisher,
  stopEmojiExplanationPublisher,
} from "./ingest/emojiExplanationPublisher.js";
import { backfillDesiredExplanations } from "./services/emojiExplanationSource.js";
import { startBlueskyMoodImportWorker } from "./ingest/blueskyMoodImportWorker.js";
import { syncUnicodeEmojis } from "./services/unicodeEmojiIndex.js";
import { startActorResolveWorker } from "./ingest/actorResolveWorker.js";
import {
  startActorAppsWorker,
  startRequestedAppsWorker,
} from "./ingest/actorAppsWorker.js";
import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import { privateSpaceTick } from "./privateSpace/sync.js";
import { emojiGenerationTick } from "./services/emojiGeneration.js";
import { drainClientRebuildRequests } from "./services/articleRebuild.js";
import {
  startReconcileWorker,
  stopReconcileWorker,
} from "./ingest/reconcileWorker.js";
import { xrpcRateLimitStats } from "./middleware/rateLimitStats.js";
import { closeDidLocks } from "./ingest/didLock.js";
import { closeHttpServer } from "./util/closeHttpServer.js";
import { settleWithin } from "./util/settleWithin.js";
import { startHomeDigestWorker } from "./services/homeDigest/worker.js";

/**
 * 役割（config.role、#274）ごとに起動するもの:
 *
 * | | all | api | indexer |
 * |---|---|---|---|
 * | 公開 API（:NAGI_PORT） | ○ | ○ | |
 * | 非公開 space の回収（credential はプロセスごとのメモリ） | ○ | ○ | |
 * | 内部 API（127.0.0.1:NAGI_APPVIEW_INTERNAL_PORT） | ○ | | ○ |
 * | Jetstream・照合・Push・各 worker | ○ | | ○ |
 *
 * indexer は必ず1本だけ動かす（Push の二重送信、照合の競合を防ぐ）。api は何本並べてもよい。
 */
const servesApi = config.role !== "indexer";
const runsIndexer = config.role !== "api";

logAiRouteTable({ prefixes: ["OLLAMA_"] });
await initializeDatabases();

// 待ち受けは DB がつながった時点で始める。Jetstream・Push・各 worker の起動を待つと、
// その分だけ再起動のたびに API が到達不能になる。取り込みの開始が数秒遅れても
// API の応答には関係しない。
let server: Server | undefined;
if (servesApi) {
  const app = createPublicApp();
  const name = config.role === "api" ? `Nagi AppView API (${config.instanceName})` : "Nagi AppView";
  const onListen = () =>
    console.log(`${name} listening on ${config.host ?? "(default)"}:${config.port}`);
  server = config.host
    ? app.listen(config.port, config.host, onListen)
    : app.listen(config.port, onListen);
}
let internalServer: Server | undefined;
if (runsIndexer) {
  internalServer = createInternalApp().listen(config.internalPort, "127.0.0.1", () =>
    console.log(
      `Nagi AppView internal API listening on 127.0.0.1:${config.internalPort}`,
    ),
  );
}

let shuttingDown = false;
const timers: Array<NodeJS.Timeout | undefined> = [];
let stream: Awaited<ReturnType<typeof startJetstream>> | undefined;
let blueskyPush: Awaited<ReturnType<typeof startBlueskyPush>> | undefined;

/** HTTP の処理中リクエスト・取り込み・照合を待つ上限。過ぎたものは次の起動に任せる。 */
const SHUTDOWN_GRACE_MS = 3_000;
/** 何かが固まっても、ここで必ず抜ける。systemd の TimeoutStopSec（15秒）より短くする。 */
const SHUTDOWN_DEADLINE_MS = 8_000;

/**
 * 停止はできるだけ早く終える。停止にかかる時間がそのまま API の到達不能時間になる。
 *
 * - 照合は冪等で、途中で止めても次の巡回がやり直す（stopReconcileWorker）。
 * - Jetstream は DB のカーソルから `jetstreamReplaySeconds` 巻き戻して読み直すので、
 *   処理待ちの列を捨てても欠落しない。
 * - 各 worker の DB 書き込みはそれぞれトランザクションなので、exit で半端な行は残らない。
 */
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  const startedAt = Date.now();
  setTimeout(() => {
    console.error("[ERROR][APPVIEW] shutdown deadline exceeded; exiting");
    process.exit(1);
  }, SHUTDOWN_DEADLINE_MS).unref();
  for (const timer of timers) clearInterval(timer);
  // 書き込みの途中でも、次の1件の手前で抜ける（冪等なので残りは次の起動でやり直す）。
  stopEmojiExplanationPublisher();
  const [, , reconcileStopped, ingestStopped] = await Promise.all([
    server ? closeHttpServer(server, SHUTDOWN_GRACE_MS) : undefined,
    internalServer
      ? closeHttpServer(internalServer, SHUTDOWN_GRACE_MS)
      : undefined,
    runsIndexer ? stopReconcileWorker(SHUTDOWN_GRACE_MS) : true,
    settleWithin([stream?.close(), blueskyPush?.close()], SHUTDOWN_GRACE_MS),
  ]);
  await settleWithin([closeDidLocks()], 1_000);
  xrpcRateLimitStats.flush();
  console.log("[INFO][APPVIEW] shutdown complete", {
    signal,
    role: config.role,
    durationMs: Date.now() - startedAt,
    reconcileStopped,
    ingestStopped,
  });
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

const healthService = appviewHealthService();
const heartbeat = setInterval(() => {
  // indexer は、投稿済みなのに AppView に無い botたんの返信数を添える。監視ダッシュボードが読む。
  // 絵文字の解説レコードの公開漏れの監視の件数（あるべきでないのにある・無い・書き遅れ）も添える。
  reportHeartbeat(
    healthService,
    runsIndexer ? { ...unindexedBotReplies(), ...emojiExplanationRecordStats() } : undefined,
  ).catch(
    (error) => console.error("[ERROR][APPVIEW] Failed to report heartbeat:", error),
  );
}, 30_000);
heartbeat.unref();
timers.push(heartbeat);
reportHeartbeat(healthService).catch(() => {});

if (servesApi) {
  // 非公開 space の回収。即時の取り込みは受け渡し（syncPrivateSpace）と通知が担うので、
  // ここは通知の取り込みに失敗した人を拾い直すだけ。間隔は体感の待ち時間に乗らない。
  // credential は受け渡しを受けた API プロセスのメモリにしか無いので、API 側で回す。
  timers.push(
    startWorkerLoop({
      name: "PRIVATE_SPACE",
      intervalMs: 60_000,
      tick: () => privateSpaceTick(),
    }),
  );
}

/** 取り込み以外の worker 群。起動の途中で停止が始まっていたら起こさない。 */
const startIndexerWorkers = () => {
  // NL検索(意味検索)用の投稿本文埋め込みを非同期生成（既存投稿のバックフィルも兼ねる）。
  // OLLAMA_BASE_URL 未設定なら実質 no-op。
  startEmbeddingWorker();
  startModerationWorker();
  // 絵文字の意味検索。Unicode 絵文字の検索表を同期し、カスタム絵文字の画像を読み取る。
  // 同期に失敗しても起動は止めない（Unicode 絵文字が検索に出ないだけ）。
  syncUnicodeEmojis().catch((error) =>
    console.error("[ERROR][UNICODE_EMOJI] sync failed:", error),
  );
  timers.push(startEmojiCaptionWorker());
  // 絵文字の解説（botたんのひとこと、nagi_client #480）。判定 allow と読み取りが済んだものから書く。
  timers.push(startEmojiExplainWorker());
  // 絵文字の解説の写しを botたんの PDS に置く（bot-tan-core #384、段階1）。NAGI_EMOJI_EXPLANATION_RECORDS=true のときだけ。
  timers.push(startEmojiExplanationPublisher({ botDid: config.botDid }));
  // Bluesky 過去投稿の感情グラフ取り込み（オプトイン、nagi_client#365）。採点はローカル Ollama。
  const blueskyMoodImport = startBlueskyMoodImportWorker();
  if (blueskyMoodImport) timers.push(blueskyMoodImport);
  // did→handle/pds を解決して nagiActors をインデックス（searchActors とハンドル表示に必要）。
  startActorResolveWorker();
  // プロフィールに出す「使っているアプリ」の判定。定期の巡回と、プロフィールが開かれた人の分。
  timers.push(startActorAppsWorker(), startRequestedAppsWorker());
  startReconcileWorker();
  // botたんの返信が AppView に載り損ねていないかの監視と回収。
  timers.push(startBotReplyIndexWorker());
  // 絵文字の生成。1 tick で1枚描く。IMAGEGEN_BASE_URL 未設定なら no-op。
  timers.push(
    startWorkerLoop({
      name: "EMOJI_GEN",
      intervalMs: 5_000,
      immediate: true,
      tick: () => emojiGenerationTick(),
    }),
  );
  // おるすばんbotたん（#423）。Push を送るので indexer だけ。
  timers.push(startHomeDigestWorker());
  // API プロセスが積んだクライアント再ビルドの依頼。間引きは indexer だけが持つ。
  timers.push(
    startWorkerLoop({
      name: "CLIENT_REBUILD",
      intervalMs: 5_000,
      tick: () => drainClientRebuildRequests(),
    }),
  );
};

if (runsIndexer) {
  stream = await startJetstream();
  // Bluesky の通知の Push。VAPID が無い環境では始めない。失敗しても AppView は止めない。
  blueskyPush = await startBlueskyPush().catch((error) => {
    console.error("[ERROR][BLUESKY_PUSH] failed to start:", error);
    return undefined;
  });
  // 公開している解説を「公開したい解説」の列へ写す（#385）。調整ワーカーより先に済ませ、写していない
  // 解説のレコードを消さないようにする。何度やっても同じ結果になり、写すものが無ければ何もしない。
  await backfillDesiredExplanations()
    .then((count) => {
      if (count) console.info(`[EMOJI_EXPLANATION] backfilled desired explanations: ${count}`);
    })
    .catch((error) => console.error("[ERROR][EMOJI_EXPLANATION] backfill failed:", error));
  if (!shuttingDown) startIndexerWorkers();
}

// 本番機がうっかり NODE_ENV=development で起動していたら、ここで気づけるようにする。
// 開発補助は config.dev に集約してあるので、この1行が「何が開いているか」の一覧になる。
if (config.dev) {
  console.warn(
    `[dev] development mode is ON (trustViewerHeader=${config.devTrustViewer}, rateLimit=${config.rateLimitEnabled}). Never run production like this.`,
  );
}
