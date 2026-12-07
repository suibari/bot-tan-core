import express from "express";
import cors from "cors";
import {
  initializeDatabases,
  reportHeartbeat,
} from "@bsky-affirmative-bot/database";
import { config } from "./config.js";
import { logAiRouteTable } from "@bsky-affirmative-bot/shared-configs";
import { xrpc } from "./routes/xrpc.js";
import { internal } from "./routes/internal.js";
import { wellKnownDid } from "./routes/wellKnownDid.js";
import { passportJwks } from "./routes/passportJwks.js";
import { getBlob } from "./routes/blob.js";
import { getStandardSitePublication } from "./routes/standardSitePublication.js";
import { getVideo } from "./routes/video.js";
import { getEmojiAsset } from "./routes/emojiAsset.js";
import { emojiAssetNoStoreHeaders } from "./util/emojiAssetHeaders.js";
import {
  createRateLimit,
  createXrpcRateLimits,
} from "./middleware/rateLimit.js";
import { verifyServiceAuth } from "./auth/serviceAuth.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import { startJetstream } from "./ingest/jetstream.js";
import { startBlueskyPush } from "./services/blueskyPush.js";
import {
  startBotReplyIndexWorker,
  unindexedBotReplies,
} from "./ingest/botReplyIndexWorker.js";
import { startEmbeddingWorker } from "./ingest/embeddingWorker.js";
import { startModerationWorker } from "./ingest/moderationWorker.js";
import { startEmojiCaptionWorker } from "./ingest/emojiCaptionWorker.js";
import { syncUnicodeEmojis } from "./services/unicodeEmojiIndex.js";
import { startActorResolveWorker } from "./ingest/actorResolveWorker.js";
import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import { privateSpaceTick } from "./privateSpace/sync.js";
import { emojiGenerationTick } from "./services/emojiGeneration.js";
import {
  startReconcileWorker,
  stopReconcileWorker,
} from "./ingest/reconcileWorker.js";
import { closeHttpServer } from "./util/closeHttpServer.js";
import { settleWithin } from "./util/settleWithin.js";
const app = express();
app.set("trust proxy", 1);
// 開発環境では数えない（middleware/rateLimit.ts）。
const limit = (options: Parameters<typeof createRateLimit>[1]) =>
  createRateLimit(config.rateLimitEnabled, options);
app.use(
  cors({
    origin: config.clientOrigins,
    methods: ["GET", "POST", "OPTIONS"],
    // x-viewer-did は開発直fetch用のカスタムヘッダー。許可名を足すだけで無害
    // （実際に信用するのは APPVIEW_DEV_TRUST_VIEWER=true のときだけ）。
    allowedHeaders: ["authorization", "content-type", "x-viewer-did"],
  }),
);
app.use(`/xrpc/com.suibari.nagi.putDraft`, express.json({ limit: "128kb" }));
app.use(express.json({ limit: "32kb" }));
app.get("/health", (_req, res) =>
  res.json({ ok: true, pushConfigured: Boolean(config.vapid) }),
);
app.get("/.well-known/did.json", wellKnownDid);
// SSO チケットの検証用公開鍵。消費アプリがサーバ側から取りに来る公開エンドポイント。
app.get("/.well-known/nagi-passport-jwks.json", passportJwks);
app.use(
  "/xrpc",
  // 認証済みは検証した DID ごと、それ以外は IP ごとに数える（middleware/rateLimit.ts）。
  createXrpcRateLimits({
    enabled: config.rateLimitEnabled,
    // `/xrpc` の下では path が `/<nsid>`。PDS は lxm にその NSID を入れて発行する。
    verify: (req) => verifyServiceAuth(req, req.path.slice(1)),
    limit: 60,
    emojiReadLimit: config.emojiReadRateLimit,
    authFailureLimit: config.authFailureRateLimit,
  }),
  xrpc,
);
app.get(
  "/api/standard-site/publication/:did",
  limit({ windowMs: 60_000, limit: 60 }),
  getStandardSitePublication,
);
app.get(
  "/api/blob/:did/:cid",
  limit({ windowMs: 60_000, limit: 120 }),
  getBlob,
);
// プレイリスト1回とセグメント数本で1再生。タイムラインのサムネイルもここを通る。
app.get(
  "/api/video/:did/:cid/:file",
  limit({ windowMs: 60_000, limit: 300 }),
  getVideo,
);
app.get(
  "/api/emoji-asset/:did/:rkey/:cid",
  (_req, res, next) => {
    // rate limiterやroute handlerが返す失敗をCDNへ残さない。成功時だけimmutableへ上書きする。
    res.set(emojiAssetNoStoreHeaders());
    next();
  },
  limit({ windowMs: 60_000, limit: config.emojiAssetRateLimit }),
  getEmojiAsset,
);
app.use(notFound);
app.use(errorHandler);
logAiRouteTable({ prefixes: ["OLLAMA_"] });
await initializeDatabases();

// 待ち受けは DB がつながった時点で始める。Jetstream・Push・各 worker の起動を待つと、
// その分だけ再起動のたびに API が到達不能になる（#274）。取り込みの開始が数秒遅れても
// API の応答には関係しない。
const onListen = () =>
  console.log(
    `Nagi AppView listening on ${config.host ?? "(default)"}:${config.port}`,
  );
const server = config.host
  ? app.listen(config.port, config.host, onListen)
  : app.listen(config.port, onListen);

// サービス間通信(/internal)は公開アプリとは別のリスナーに載せ、127.0.0.1 だけに束縛する。
// 認可はこの束縛そのもの。公開 app 側に mount すると誰でも叩けるようになるので分ける。
const internalApp = express();
internalApp.use(express.json({ limit: "32kb" }));
internalApp.use("/internal", internal);
internalApp.use(notFound);
internalApp.use(errorHandler);
const internalServer = internalApp.listen(
  config.internalPort,
  "127.0.0.1",
  () =>
    console.log(
      `Nagi AppView internal API listening on 127.0.0.1:${config.internalPort}`,
    ),
);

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
  const [, , reconcileStopped, ingestStopped] = await Promise.all([
    closeHttpServer(server, SHUTDOWN_GRACE_MS),
    closeHttpServer(internalServer, SHUTDOWN_GRACE_MS),
    stopReconcileWorker(SHUTDOWN_GRACE_MS),
    settleWithin([stream?.close(), blueskyPush?.close()], SHUTDOWN_GRACE_MS),
  ]);
  console.log("[INFO][APPVIEW] shutdown complete", {
    signal,
    durationMs: Date.now() - startedAt,
    reconcileStopped,
    ingestStopped,
  });
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

stream = await startJetstream();
// Bluesky の通知の Push。VAPID が無い環境では始めない。失敗しても AppView は止めない。
blueskyPush = await startBlueskyPush().catch((error) => {
  console.error("[ERROR][BLUESKY_PUSH] failed to start:", error);
  return undefined;
});
/** 取り込み以外の worker 群。起動の途中で停止が始まっていたら起こさない。 */
const startWorkers = () => {
  const appviewHeartbeat = setInterval(() => {
    // 投稿済みなのに AppView に無い botたんの返信数。監視ダッシュボードが読む。
    reportHeartbeat("nagi-appview", { ...unindexedBotReplies() }).catch((error) =>
      console.error("[ERROR][APPVIEW] Failed to report heartbeat:", error),
    );
  }, 30_000);
  appviewHeartbeat.unref();
  timers.push(appviewHeartbeat);
  reportHeartbeat("nagi-appview").catch(() => {});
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
  // did→handle/pds を解決して nagiActors をインデックス（searchActors とハンドル表示に必要）。
  startActorResolveWorker();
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
  // 非公開 space の回収。即時の取り込みは受け渡し（syncPrivateSpace）と通知が担うので、
  // ここは通知の取り込みに失敗した人を拾い直すだけ。間隔は体感の待ち時間に乗らない。
  timers.push(
    startWorkerLoop({
      name: "PRIVATE_SPACE",
      intervalMs: 60_000,
      tick: () => privateSpaceTick(),
    }),
  );
};
if (!shuttingDown) startWorkers();
// 本番機がうっかり NODE_ENV=development で起動していたら、ここで気づけるようにする。
// 開発補助は config.dev に集約してあるので、この1行が「何が開いているか」の一覧になる。
if (config.dev) {
  console.warn(
    `[dev] development mode is ON (trustViewerHeader=${config.devTrustViewer}, rateLimit=${config.rateLimitEnabled}). Never run production like this.`,
  );
}
