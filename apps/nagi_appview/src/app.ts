import express from "express";
import cors from "cors";
import { config, perApiInstance } from "./config.js";
import { xrpc } from "./routes/xrpc.js";
import { internal } from "./routes/internal.js";
import { wellKnownDid } from "./routes/wellKnownDid.js";
import { passportJwks } from "./routes/passportJwks.js";
import { postOAuthClientAssertion } from "./routes/oauthClientAssertion.js";
import { getBlob } from "./routes/blob.js";
import { getStandardSitePublication } from "./routes/standardSitePublication.js";
import { getVideo } from "./routes/video.js";
import { getEmojiAsset } from "./routes/emojiAsset.js";
import { getBotSprite } from "./routes/botSprite.js";
import { getAppIcon } from "./routes/appIcon.js";
import { getAppJacket } from "./routes/appJacket.js";
import { emojiAssetNoStoreHeaders } from "./util/emojiAssetHeaders.js";
import {
  createRateLimit,
  createXrpcRateLimits,
} from "./middleware/rateLimit.js";
import { xrpcRateLimitStats } from "./middleware/rateLimitStats.js";
import { verifyServiceAuth } from "./auth/serviceAuth.js";
import { errorHandler, notFound } from "./middleware/errors.js";

/** 公開 API（:NAGI_PORT）。role=all と role=api のプロセスが待ち受ける。 */
export function createPublicApp() {
  const app = express();
  // 手前の1段（cloudflared、分離後は nginx）を信用する。nginx は X-Forwarded-For を
  // 書き足さずに渡す（scripts/nginx/nagi-appview.conf）ので、req.ip は分離前と同じになる。
  app.set("trust proxy", 1);
  // 開発環境では数えない（middleware/rateLimit.ts）。
  // 枠はプロセスごとのメモリで数えるので、並べた API の本数で割る（perApiInstance）。
  const limit = (options: { windowMs: number; limit: number }) =>
    createRateLimit(config.rateLimitEnabled, {
      ...options,
      limit: perApiInstance(options.limit),
    });
  app.use(
    cors({
      origin: config.clientOrigins,
      methods: ["GET", "POST", "OPTIONS"],
      // x-viewer-did は開発直fetch用のカスタムヘッダー。許可名を足すだけで無害
      // （実際に信用するのは APPVIEW_DEV_TRUST_VIEWER=true のときだけ）。
      allowedHeaders: ["authorization", "content-type", "x-viewer-did"],
      // 別オリジンのクライアントが、429 の待つ秒数を読めるようにする。
      exposedHeaders: ["Retry-After"],
    }),
  );
  app.use(`/xrpc/com.suibari.nagi.putDraft`, express.json({ limit: "128kb" }));
  app.use(express.json({ limit: "32kb" }));
  // デプロイのローリング再起動が、次の API を止める前にここで待ち受けを確かめる。
  app.get("/health", (_req, res) =>
    res.json({
      ok: true,
      pushConfigured: Boolean(config.vapid),
      role: config.role,
      ...(config.role === "api" ? { instance: config.instanceName } : {}),
    }),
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
      limit: perApiInstance(config.xrpcRateLimit),
      guestLimit: perApiInstance(config.xrpcGuestRateLimit),
      emojiReadLimit: perApiInstance(config.emojiReadRateLimit),
      authFailureLimit: perApiInstance(config.authFailureRateLimit),
      onLimited: (request) => xrpcRateLimitStats.record(request),
    }),
    xrpc,
  );
  // confidential client の署名（API-49）。Origin と送り先の確認（API-50）はサービスが行う。
  app.post(
    "/api/oauth/client-assertion",
    limit({ windowMs: 60_000, limit: config.oauthClientAssertionRateLimit }),
    postOAuthClientAssertion,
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
  // いまのbotたんのドット絵。全員が同じ1枚を見る。
  app.get("/api/app-icon/:id", limit({ windowMs: 60_000, limit: 300 }), getAppIcon);
  app.get(
    "/api/app-jacket/:did/:key",
    limit({ windowMs: 60_000, limit: 120 }),
    getAppJacket,
  );
  app.get("/api/bot-sprite", limit({ windowMs: 60_000, limit: 60 }), getBotSprite);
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
  return app;
}

/**
 * サービス間通信(/internal)。公開アプリとは別のリスナーに載せ、127.0.0.1 だけに束縛する。
 * 認可はこの束縛そのもの。公開 app 側に mount すると誰でも叩けるようになるので分ける。
 *
 * role=all と role=indexer のプロセスが待ち受ける。bot の書き込みの目印
 * （botWriteWatch）は Jetstream と同じプロセスに要るので、API 側には置かない。
 */
export function createInternalApp() {
  const internalApp = express();
  internalApp.use(express.json({ limit: "32kb" }));
  internalApp.use("/internal", internal);
  internalApp.use(notFound);
  internalApp.use(errorHandler);
  return internalApp;
}
