import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aiModel,
  discordBotInternalUrl,
} from "@bsky-affirmative-bot/shared-configs";
import { parseClientOrigins } from "./clientOrigins.js";
import { parseJetstreamUrls } from "./jetstreamUrls.js";
const required = (name: string, fallback?: string) => {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const integer = (name: string, fallback: number, minimum: number, maximum: number) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
};

export type AppviewRole = "all" | "api" | "indexer";

/**
 * このプロセスが受け持つ役割（#274）。
 *
 * - `all`: API と取り込み・worker を1プロセスで動かす。開発と、分離前の本番。
 * - `api`: 公開 API（:NAGI_PORT）だけ。複数並べて nginx の upstream から振り分ける。
 * - `indexer`: 取り込み（Jetstream・照合）・各 worker・内部 API。必ず1本だけ動かす。
 */
function appviewRole(): AppviewRole {
  const value = process.env.NAGI_APPVIEW_ROLE || "all";
  if (value !== "all" && value !== "api" && value !== "indexer")
    throw new Error("NAGI_APPVIEW_ROLE must be one of all, api, indexer");
  return value;
}

/**
 * 季節イベントの公開前プレビューを見られる運営者の DID（カンマ区切り、docs/seasonal-preview.md）。
 * 未設定・空ならプレビューは無効（通常の経路と同じ応答）。DID の形でない値は捨てる（安全側）。
 * DEVELOPER_DID は流用しない。あちらは全プロセス共通で、日記などの開発用の優遇にも効くため、
 * 「公開前の結果を見せる」範囲をこの変数だけで明示的に決める。
 */
function seasonPreviewDids(): string[] {
  const values = (process.env.NAGI_SEASON_PREVIEW_DIDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const valid = values.filter((value) => /^did:(plc|web):[^\s]+$/.test(value));
  if (valid.length !== values.length)
    console.error("[ERROR][SEASON_PREVIEW] NAGI_SEASON_PREVIEW_DIDS has a value that is not a DID; ignored");
  return valid;
}

export type EmojiExplanationSource = "db" | "pds";

/**
 * 絵文字の解説の正本（#385、docs/emoji-explanation-records.md 5節）。
 *
 * - `db`（既定）: 段階1の動き。生成・承認の結果を公開の列にも直に書く。
 * - `pds`: 段階2。公開の列は botたんの解説レコードを取り込んだときだけ書く。
 *
 * 「公開したい解説」の列はどちらでも書くので、行き来してもデータの移し替えは要らない。
 * API と indexer で同じ値にすること。`pds` へ切り替えるのは、段階1の全件突き合わせが一致したのを
 * オーナーが確かめてから。
 */
function emojiExplanationSource(): EmojiExplanationSource {
  const value = process.env.NAGI_EMOJI_EXPLANATION_SOURCE?.trim() || "db";
  if (value !== "db" && value !== "pds")
    throw new Error("NAGI_EMOJI_EXPLANATION_SOURCE must be one of db, pds");
  return value;
}

const url = (name: string, fallback?: string) => {
  const value = required(name, fallback);
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${name} must use http or https`);
  }
  return parsed.toString().replace(/\/$/, "");
};

const did = (name: string, fallback?: string) => {
  const value = required(name, fallback);
  if (!/^did:(plc|web):/.test(value)) {
    throw new Error(`${name} must be an AT Protocol DID`);
  }
  return value;
};

/**
 * この AppView 自身の公開オリジン。モデレーション判定で OpenAI に画像を取りに
 * 来てもらう URL を組むために要る。既定は did:web の AppView DID から導出する
 * （did:web はホスト名そのものなので、環境変数を1つ増やさずに済む）。
 */
function publicUrl(): string {
  const override = process.env.NAGI_APPVIEW_PUBLIC_URL;
  if (override) return url("NAGI_APPVIEW_PUBLIC_URL");
  const appviewDid = process.env.NAGI_APPVIEW_DID ?? "did:web:nagi-api.suibari.com";
  if (!appviewDid.startsWith("did:web:"))
    throw new Error(
      "NAGI_APPVIEW_PUBLIC_URL is required when NAGI_APPVIEW_DID is not a did:web",
    );
  return `https://${decodeURIComponent(appviewDid.slice("did:web:".length))}`;
}

/**
 * モデレーション設定。判定は取り込みと非同期に走るので、ここが undefined でも
 * 投稿・取り込みは一切止まらない（判定待ちのまま残るだけ）。
 */
function moderationConfig() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    if (process.env.NODE_ENV === "production")
      throw new Error("OPENAI_API_KEY is required in production");
    return undefined;
  }
  const notificationsAllowed = appviewExternalNotificationsAllowed();
  return {
    apiKey,
    discordWebhookUrl: notificationsAllowed
      ? process.env.NAGI_MODERATION_DISCORD_WEBHOOK_URL || ""
      : "",
    // 絵文字の解説の通知（確認待ち・報告・作り直し・解説なし）を discord_bot が落ちているときに送る先。
    // 専用の Webhook が無ければモデレーション通知と同じ Webhook（通報の reports と同じ扱い）。
    // discord_bot 経由（ボタン付き）の投稿先は discord_bot の DISCORD_EMOJI_EXPLANATION_CHANNEL_ID が決める。
    explanationDiscordWebhookUrl: notificationsAllowed
      ? emojiExplanationDiscordWebhookUrl(process.env)
      : "",
    // 解除ボタン付きで投稿するため discord_bot の内部 HTTP を先に叩く。
    // 繋がらなければ discordWebhookUrl（ボタン無し）へフォールバックする。
    discordBotInternalUrl: notificationsAllowed
      ? `${discordBotInternalUrl()}/moderation/notices`
      : "",
  };
}

/** 絵文字の解説の通知の Webhook。専用が未設定ならモデレーション用へフォールバックする。 */
export function emojiExplanationDiscordWebhookUrl(env: Record<string, string | undefined>): string {
  return env.NAGI_EMOJI_EXPLANATION_DISCORD_WEBHOOK_URL || env.NAGI_MODERATION_DISCORD_WEBHOOK_URL || "";
}

/** 開発用AppViewが本番通知先へ送らないための既定値。 */
export function appviewExternalNotificationsAllowed(
  env: { NODE_ENV?: string; ALLOW_DEV_APPVIEW_NOTIFICATIONS?: string } = {
    NODE_ENV: process.env.NODE_ENV,
    ALLOW_DEV_APPVIEW_NOTIFICATIONS: process.env.ALLOW_DEV_APPVIEW_NOTIFICATIONS,
  },
) {
  return env.NODE_ENV === "production" || env.ALLOW_DEV_APPVIEW_NOTIFICATIONS === "true";
}

/**
 * 開発環境かどうか。DEV 系のフラグを増やさないための単一の判定。
 *
 * 未設定・未知の値はすべて「開発ではない」に倒す。旧 Bluesky bot スタックには
 * `=== "production"` と `!== "development"` が混在していて、未設定時にどちらへ倒れるかが
 * 場所によって違う。ここは必ず「明示的に development のときだけ true」で統一する。
 */
const isDev = process.env.NODE_ENV === "development";

// SSO チケット発行の設定。鍵の不備で AppView 全体が起動しなくなるのは割に合わないので、
// ここでは失敗を握って undefined に落とし、呼び出し側（createSsoTicket）が 501 を返す。
function passportConfig() {
  const raw = process.env.PASSPORT_PRIVATE_JWK;
  if (!raw) return undefined;
  let privateJwk: Record<string, unknown>;
  try {
    privateJwk = JSON.parse(raw);
  } catch {
    console.error("[passport] PASSPORT_PRIVATE_JWK is not valid JSON; SSO ticket issuing disabled");
    return undefined;
  }
  if (typeof privateJwk?.kid !== "string") {
    console.error("[passport] PASSPORT_PRIVATE_JWK has no kid; SSO ticket issuing disabled");
    return undefined;
  }
  // 遷移先の許可リスト。ここに無い origin へは発行しない。
  const audiences = (process.env.PASSPORT_AUDIENCES ?? "https://room.bot-tan.com")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!audiences.length) {
    console.error("[passport] PASSPORT_AUDIENCES is empty; SSO ticket issuing disabled");
    return undefined;
  }
  return {
    privateJwk,
    issuer: process.env.PASSPORT_ISSUER ?? "https://nagi-api.suibari.com",
    audiences,
    // URL に載る以上、長くしない。
    ttlSeconds: integer("PASSPORT_TTL_SECONDS", 60, 10, 300),
  };
}

// confidential client の署名鍵（nagi_client#534、API-49）。SSO チケットと同じく、鍵の不備で
// AppView 全体を落とさず、署名だけを止める（ルートが 501 を返す）。
function oauthClientConfig() {
  const raw = process.env.NAGI_OAUTH_CLIENT_PRIVATE_JWK;
  if (!raw) return undefined;
  let privateJwk: Record<string, unknown>;
  try {
    privateJwk = JSON.parse(raw);
  } catch {
    console.error("[oauth-client] NAGI_OAUTH_CLIENT_PRIVATE_JWK is not valid JSON; client assertions disabled");
    return undefined;
  }
  const { kty, crv, d, kid } = privateJwk ?? {};
  if (kty !== "EC" || crv !== "P-256" || typeof d !== "string" || typeof kid !== "string" || !kid) {
    console.error(
      "[oauth-client] NAGI_OAUTH_CLIENT_PRIVATE_JWK must be an EC P-256 private JWK with a kid; client assertions disabled",
    );
    return undefined;
  }
  return { privateJwk };
}

const role = appviewRole();
const apiInstances = integer("NAGI_APPVIEW_API_INSTANCES", 1, 1, 16);
const instanceName = process.env.NAGI_APPVIEW_INSTANCE || "api-1";
if (role === "api" && instanceName !== "api-1" && instanceName !== "api-2")
  throw new Error("NAGI_APPVIEW_INSTANCE must be api-1 or api-2 when NAGI_APPVIEW_ROLE=api");

export const config = {
  role,
  /**
   * 並べている API プロセスの数。レート制限はプロセスごとのメモリで数えるので、
   * 1本あたりの上限をこの数で割り、全体で元の上限に収める（perApiInstance）。
   */
  apiInstances,
  /** role=api のとき、ハートビートとログでプロセスを見分ける名前（api-1 / api-2）。 */
  instanceName: instanceName as "api-1" | "api-2",
  port: integer("NAGI_PORT", 3002, 1, 65_535),
  // 待ち受けホスト。未設定なら Node 既定（unspecified）。WSL2 等で localhost が ::1(IPv6) に
  // 解決され 127.0.0.1(IPv4) が拒否されるときは NAGI_HOST=127.0.0.1 等で明示する（dev 用）。
  host: process.env.NAGI_HOST,
  databaseUrl: required("DATABASE_URL", "postgres://postgres@localhost:5432/postgres"),
  // 接続先はカンマ区切りで複数指定でき、失敗が続いたら次の候補へローテートする。
  //
  // bot とは別の変数で持つ。全プロセスが同じ .env を読むため URL_JETSTREAM を共有すると
  // AppView も自作 proxy を向いてしまうが、proxy はクライアントの cursor を上流へ渡さない
  // （自身の最終転送位置からしか巻き戻せない）ので、AppView が長く落ちたときの取りこぼしを
  // カーソルで埋め戻せなくなる。カーソル再開が生命線の AppView は公式 Jetstream を直接見る。
  // 購読は Nagi の数コレクションだけなので、直接繋いでも帯域は小さい。
  jetstreamUrls: parseJetstreamUrls(
    required(
      "URL_JETSTREAM_APPVIEW",
      [
        "wss://jetstream1.us-east.bsky.network/subscribe",
        "wss://jetstream2.us-east.bsky.network/subscribe",
        "wss://jetstream1.us-west.bsky.network/subscribe",
        "wss://jetstream2.us-west.bsky.network/subscribe",
      ].join(","),
    ),
    "URL_JETSTREAM_APPVIEW",
  ),
  // Bluesky の通知の Push 用の受信（services/blueskyPush.ts）。Bluesky の全投稿・いいねを受けるので、
  // Nagi の取り込みとは分けて bot と同じ自作 proxy へ向ける。Push は取りこぼしても通知タブで
  // 確かめられるので、proxy が cursor を上流へ渡さないことは許容する。
  blueskyPushJetstreamUrl:
    process.env.URL_JETSTREAM_BLUESKY_PUSH ?? process.env.URL_JETSTREAM,
  jetstreamReplaySeconds: integer(
    "NAGI_JETSTREAM_REPLAY_SECONDS",
    60,
    0,
    3_600,
  ),
  // botたんの書き込みがこの秒数を過ぎても Jetstream から届かなければ、接続は生きていても
  // 上流が遅れているとみなして接続先を切り替え、PDS 直読みの短周期巡回へ移る。
  jetstreamStallSeconds: integer(
    "NAGI_JETSTREAM_STALL_SECONDS",
    300,
    60,
    3_600,
  ),
  reconcileIntervalMinutes: integer(
    "NAGI_RECONCILE_INTERVAL_MINUTES",
    360,
    15,
    10_080,
  ),
  // Jetstream が繋がらない間だけ使う短い巡回間隔。firehose の代わりに PDS を直接舐めて
  // 追従するため、復旧までの取りこぼしが reconcile 一周分で収まるようにする。
  reconcileDegradedIntervalMinutes: integer(
    "NAGI_RECONCILE_DEGRADED_INTERVAL_MINUTES",
    10,
    1,
    360,
  ),
  reconcileConcurrency: integer("NAGI_RECONCILE_CONCURRENCY", 2, 1, 8),
  // 定期の確認（actorResolveWorker）で「削除済み」と裏が取れたアカウントのデータを消すか（#330）。
  // 既定は off。導入前から消えていたアカウントは、棚卸し（scripts/auditAccountStatus.ts）の一覧を
  // オーナーが確認してから消す約束なので、デプロイしただけで消し始めないようにしている。
  // Jetstream の #account で届いた削除は、この設定に関係なく即座に消す。
  accountSweepDelete: process.env.NAGI_ACCOUNT_SWEEP_DELETE === "true",
  emojiExplanationSource: emojiExplanationSource(),
  appviewDid: did("NAGI_APPVIEW_DID", "did:web:nagi-api.suibari.com"),
  appviewServiceId: "nagi_appview",
  botDid: did("NAGI_BOT_DID"),
  // 季節イベントの公開前プレビューを見られる運営者（services/seasonPreview.ts）。空なら無効。
  seasonPreviewDids: seasonPreviewDids(),
  // 開発補助をまとめて有効にする唯一のスイッチ。フラグを増やさないため、
  // 個別の DEV 系環境変数はできるだけこれに寄せる。
  dev: isDev,
  // 開発専用: local appview へ直接当てる際、service-auth JWT の代わりに
  // x-viewer-did ヘッダーを viewerDid として信用する。
  //
  // これは JWT 検証を丸ごと迂回する「読み取り側の認証バイパス」で、他の開発フラグとは
  // 危険度が違う。NODE_ENV=development との AND にしてあるので、本番の .env に
  // APPVIEW_DEV_TRUST_VIEWER=true が紛れ込んでも単独では有効にならない。
  devTrustViewer: isDev && process.env.APPVIEW_DEV_TRUST_VIEWER === "true",
  // 非公開データを本人の PDS の space（ATproto Spaces）へ移す入口を開くか。
  // off でも、既に移った人の保存先の判定と書き込みの門番は効かせる（off にした途端に
  // AppView 側だけへ書けるようになると PDS と分岐するため）。docs/atproto-spaces-migration.md
  privateSpaceEnabled: process.env.NAGI_PRIVATE_SPACE_ENABLED === "true",
  // 本人の PDS をローカルの http で立てた開発・試験用 PDS に向けてよいか。SSRF ガードを外すので、
  // config.dev（NODE_ENV=development）のときだけ効く。
  privateSpaceAllowInsecure: isDev && process.env.NAGI_PRIVATE_SPACE_ALLOW_INSECURE === "true",
  // DID の解決先。試験でローカルの PLC を使うときだけ指定する。未指定なら plc.directory。
  plcUrl: isDev ? process.env.NAGI_PLC_URL || undefined : undefined,
  // 内部エンドポイント(/internal)専用のループバックポート。nagi_bot_server と同じく
  // 127.0.0.1 に束縛して OS にアクセス制御させるので、共有シークレットは持たない。
  internalPort: integer("NAGI_APPVIEW_INTERNAL_PORT", 3004, 1, 65_535),
  publicUrl: publicUrl(),
  // video.bsky.app から消えた動画を PDS の mp4 から作り直した HLS の置き場所。
  // 消えても次の再生で作り直すだけなので、tmp でよい。
  videoCacheDir:
    process.env.NAGI_VIDEO_CACHE_DIR || join(tmpdir(), "nagi-appview-video"),
  // botたんの動画の配信元（suibari/nagi-video）。未設定なら、ほかの利用者と同じ配信のまま（#446）。
  videoServiceUrl: process.env.NAGI_VIDEO_SERVICE_URL?.trim()
    ? url("NAGI_VIDEO_SERVICE_URL")
    : undefined,
  moderation: moderationConfig(),
  // ユーザーからの通報・フィードバックの送り先。専用の Webhook が無ければモデレーション通知と同じ
  // チャンネルへ送る。開発用 AppView からは（明示しない限り）送らない。
  reports: {
    discordWebhookUrl: appviewExternalNotificationsAllowed()
      ? process.env.NAGI_REPORT_DISCORD_WEBHOOK_URL ||
        process.env.NAGI_MODERATION_DISCORD_WEBHOOK_URL ||
        ""
      : "",
    // 措置のボタン付きで投稿するため discord_bot の内部 HTTP を先に叩く（API-19）。
    // 繋がらなければ discordWebhookUrl（ボタン無し）へフォールバックする。
    discordBotInternalUrl: appviewExternalNotificationsAllowed()
      ? `${discordBotInternalUrl()}/moderation/notices`
      : "",
  },
  clientOrigins: parseClientOrigins(
    required("NAGI_CLIENT_ORIGIN", "http://localhost:5173"),
  ),
  // カスタム絵文字一覧は60件単位で画像を取得し、スクロールで続けて読み込む。
  // API全体の小さいIPバケットを流用せず、公開画像配信として独立して調整可能にする。
  emojiAssetRateLimit: integer("NAGI_EMOJI_ASSET_RATE_LIMIT", 1_200, 1, 100_000),
  // API 全体の枠。1分あたり。ログイン済みは検証した DID ごと、未ログインは IP ごとに数える。
  // 画面の移動やタブの切り替えを続けただけで当たらないよう、ログイン済みを大きくする（#314）。
  // 未ログインを分けるのは、登録なしで誰でも叩ける経路までは緩めないため。
  xrpcRateLimit: integer("NAGI_XRPC_RATE_LIMIT", 120, 1, 100_000),
  xrpcGuestRateLimit: integer("NAGI_XRPC_GUEST_RATE_LIMIT", 60, 1, 100_000),
  // getEmoji と（意味検索でない）searchEmojis の枠。閲覧者（DID か IP）ごと・1分あたり。
  // クライアントは起動時にお気に入りと使用履歴の絵文字を1件ずつ確かめ直すので、
  // API 全体の枠（xrpcRateLimit）とは分けて持つ。
  emojiReadRateLimit: integer("NAGI_EMOJI_READ_RATE_LIMIT", 600, 1, 100_000),
  // `/xrpc` で検証に失敗した Bearer の枠。IP ごと・1分あたり。超えた IP の Bearer は
  // 検証せずに 429 にする（偽 JWT の iss を変えて DID 解決を外へ撒かせないため）。
  // 正当なリクエストは PDS の IP から来るので、期限切れなどの失敗が混ざる余地を残す。
  authFailureRateLimit: integer("NAGI_AUTH_FAILURE_RATE_LIMIT", 30, 1, 100_000),
  // confidential client の署名（API-49）の枠。IP ごと・1分あたり。Tranquil はアクセストークンが
  // 5分なので、使っている間は5分に1回ほど呼ぶ。同じ IP の複数アカウント・家族を見込んで余裕を持たせる。
  oauthClientAssertionRateLimit: integer("NAGI_OAUTH_CLIENT_ASSERTION_RATE_LIMIT", 30, 1, 10_000),
  // 開発環境ではレート制限を数えない（middleware/rateLimit.ts）。
  rateLimitEnabled: !isDev,
  affirmationThreshold: integer(
    "NAGI_AFFIRMATION_THRESHOLD",
    Number(process.env.NAGI_TREND_THRESHOLD ?? 86),
    0,
    100,
  ),
  ollamaUrl: url("OLLAMA_BASE_URL", "http://localhost:11434"),
  // モデル名はレジストリ（shared-configs の aiRoutes.ts）が唯一の出どころ。
  // 差し替えは AI_ROUTE_OLLAMA_TRANSLATION / OLLAMA_TRANSLATION_MODEL などで行う。
  translationModel: aiModel("OLLAMA_TRANSLATION"),
  // botたん本人の投稿だけに使うペルソナ翻訳ルート。一般翻訳と同じ
  // 共通Gemma 4 runnerを共有し、生成モデル間のVRAM入れ替えを発生させない。
  botTranslationModel: aiModel("OLLAMA_BOT_TRANSLATION"),
  translationConcurrency: integer("TRANSLATION_CONCURRENCY", 2, 1, 8),
  // ポストおたすけ。共通 Gemma runner を返信と共有するので、本人1人あたりの回数で絞る。
  postAssistModel: aiModel("OLLAMA_POST_ASSIST"),
  postAssistLimitPerMinute: integer("NAGI_POST_ASSIST_LIMIT_PER_MINUTE", 6, 1, 60),
  // 文章・ポストからの絵文字の候補（suggestEmojis、#380）。埋め込み1回なので生成より軽いが、
  // リアクションのパレットを開くたびに呼ばれうるので、本人1人あたりの回数で絞る。
  emojiSuggestLimitPerMinute: integer("NAGI_EMOJI_SUGGEST_LIMIT_PER_MINUTE", 20, 1, 120),
  // 絵文字の生成（docs/emoji-generation.md）。GPU 機の imggen サイドカーで描く。
  // 未設定なら機能ごと無効（bot の IMAGEGEN_BASE_URL と同じ値を入れる）。
  imagegenUrl: process.env.IMAGEGEN_BASE_URL
    ? url("IMAGEGEN_BASE_URL")
    : undefined,
  // 1人あたりの回数制限は設けない。GPU を bot の Ollama と共有するので、全体で絞る。
  emojiGenerationQueueLimit: integer("NAGI_EMOJI_GENERATION_QUEUE_LIMIT", 20, 1, 1_000),
  emojiGenerationHourlyLimit: integer("NAGI_EMOJI_GENERATION_HOURLY_LIMIT", 60, 1, 10_000),
  translationMissLimitPerMinute: integer(
    "TRANSLATION_MISS_LIMIT_PER_MINUTE",
    60,
    1,
    1_000,
  ),
  /**
   * Bluesky の過去投稿を読む公開 AppView（nagi_client#365）。本人の投稿だけを読むので認証は要らない。
   */
  blueskyPublicApiUrl: url("NAGI_BLUESKY_PUBLIC_API_URL", "https://public.api.bsky.app"),
  /** Bluesky 過去投稿の感情グラフ取り込みで、同時に待たせてよい人数（取得待ち＋採点中）。 */
  blueskyMoodImportQueueLimit: integer("NAGI_BLUESKY_MOOD_IMPORT_QUEUE_LIMIT", 30, 1, 1_000),
  userNewsDailyLimit: integer("NAGI_USER_NEWS_DAILY_LIMIT", 3, 1, 100),
  // SSO チケット（@suibari/nagi-passport）の発行設定。
  //
  // 鍵が未設定なら発行機能ごと無効にする（VAPID と同じ扱い）。無効時は
  // createSsoTicket が 501 を返し、クライアントは ?did= ヒント経路にフォールバックする。
  // 鍵の JSON が壊れている場合も、AppView 全体を落とさず発行だけ止める。
  passport: passportConfig(),
  // confidential client の署名鍵。未設定なら署名の口は 501 を返し、クライアントは公開クライアントのまま。
  oauthClient: oauthClientConfig(),

  // Web Push（VAPID）。未設定ならプッシュ配信は無効化し、通知の挿入だけ従来どおり続ける。
  vapid:
    appviewExternalNotificationsAllowed() && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
      ? {
          publicKey: process.env.VAPID_PUBLIC_KEY,
          privateKey: process.env.VAPID_PRIVATE_KEY,
          subject: process.env.VAPID_SUBJECT ?? "mailto:admin@nagi.suibari.com",
        }
      : undefined,
};

export const appviewAudience = `${config.appviewDid}#${config.appviewServiceId}`;

/**
 * プロセスごとに数える上限を、並べている API の本数で割る（最低1）。
 * 振り分けは nginx のラウンドロビンなので、全体ではおおむね元の上限になる。
 */
export const perApiInstance = (limit: number, instances = config.apiInstances): number =>
  Math.max(1, Math.floor(limit / instances));

/** 監視（bot_state の health:*）に書く名前。分離後は監視側もこの名前で読む。 */
export const appviewHealthService = () =>
  config.role === "indexer"
    ? ("nagi-appview-indexer" as const)
    : config.role === "api"
      ? (`nagi-appview-${config.instanceName}` as const)
      : ("nagi-appview" as const);
