/**
 * Gemini ハイブリッド（#334）の設定と判定。
 *
 * **ほぼすべてをローカルで生成し、超混雑したときだけ、その呼び出しを Gemini へ回す。**
 * 対象はいま Nagi の返信だけ（Bluesky の返信は対象外）。
 *
 * ここに置くのは純粋な判定だけ。DB（キューの長さ・待ち時間・1日の回数・利用者の年齢と
 * 同意した規約の版）を読むのは呼び出し側（nagi_bot_server の nagiAiHybrid.ts）。
 *
 * ## 絶対条件
 * - **Gemini はテキスト生成だけに使う。** 画像生成はローカルだけ（Gemini の画像生成の経路は
 *   aiRoutes.ts から削除済み）。画像生成のためのテキスト処理（文字検査・画像プロンプト・
 *   お絵描きの判定・ドット絵の場面など）も、許可リストに書かれても対象にしない。
 * - **規約の改定前は外へ送らない。** `AI_HYBRID=auto|on` を書いても、
 *   `AI_HYBRID_REQUIRED_TERMS_VERSION` が null の間は observe として動く。環境変数だけでは
 *   有効化できず、規約の版を書き込むコード変更（レビュー付きの PR）が要る。さらに、その版へ
 *   同意し直した利用者の分しか送らない。
 * - 18歳未満・年齢未確認・非公開投稿は常にローカル。
 *
 * ## 環境変数
 * | 変数 | 既定 | 意味 |
 * |---|---|---|
 * | `AI_HYBRID` | `observe` | `off` / `observe`（判定して記録するだけ）/ `auto`（混雑時だけ Gemini）/ `on`（混雑に関係なく Gemini） |
 * | `AI_HYBRID_FEATURES` | `NAGI_REPLY` | 対象（許可リスト、カンマ区切り） |
 * | `AI_HYBRID_QUEUE_THRESHOLD` | `10` | 未処理がこの件数を**超えたら**混雑 |
 * | `AI_HYBRID_WAIT_SECONDS` | `120` | 待ちがこの秒数を**超えたら**混雑 |
 * | `AI_HYBRID_DAILY_LIMIT` | `130` | Gemini へ送る回数の上限（直近24時間）。超えたらローカルで続ける |
 * | `AI_HYBRID_ROUTE` | `35-lite-standard` | 回す先（Gemini のテキストルート） |
 * | `AI_HYBRID_FAILURE_LIMIT` | `5` | 連続でこの回数失敗したら回すのを止める |
 * | `AI_HYBRID_COOLDOWN_SECONDS` | `600` | 止める時間 |
 * | `AI_HYBRID_GEMINI_TIMEOUT_SECONDS` | `20` | Gemini 1回の待ち時間の上限 |
 *
 * **どれか1つでも不正な値なら、ハイブリッド全体を off に倒す**（警告を出す）。
 * 費用と外部送信に関わる設定なので、黙って既定値で動かさない。
 *
 * aiRoutes.ts と同じく module scope で process.env を読まない（dotenv の評価順のため）。
 */
import { AI_ROUTES, resolveAiRouteByName, type AiRouteName } from "./aiRoutes.js";

export type AiHybridMode = "off" | "observe" | "auto" | "on";

const MODES: readonly AiHybridMode[] = ["off", "observe", "auto", "on"];

/** ハイブリッドの対象。いまは Nagi の返信だけ。 */
export type AiHybridTarget = "NAGI_REPLY";

export const AI_HYBRID_TARGETS: readonly AiHybridTarget[] = ["NAGI_REPLY"];

/**
 * 許可リストに書かれても絶対に対象にしない処理（#334 の絶対条件）。
 * 画像生成そのものと、画像生成のためのテキスト処理。書かれていたら設定ミスとして off に倒す。
 */
export const AI_HYBRID_FORBIDDEN_FEATURES: ReadonlySet<string> = new Set([
  "BSKY_IMAGE",
  "BSKY_IMAGE_PROMPT",
  "BSKY_IMAGE_INSPECT",
  "BSKY_DRAWING_REQUEST",
  "NAGI_DRAWING_GIFT",
  "BIORHYTHM_SPRITE_SCENE",
  "NAGI_EMOJI_CAPTION",
]);

/**
 * Gemini へ送ることを書いた利用規約の版（`NAGI_TERMS_VERSION` と同じ YYYY-MM-DD 形式）。
 *
 * **null の間は、`AI_HYBRID=auto|on` でも外へ送らない（observe として動く）。**
 * 規約を改定して `NAGI_TERMS_VERSION` を上げるときに、同じ PR でここへその版を書く。
 * 環境変数にしていないのは、規約の改定なしに設定だけで外部送信を始められないようにするため。
 */
export const AI_HYBRID_REQUIRED_TERMS_VERSION: string | null = null;

export type AiHybridConfig = {
  /** 実際に動くモード。規約の改定前は auto / on が observe に下がる。 */
  mode: AiHybridMode;
  /** 環境変数に書かれたモード（不正なら off）。 */
  requestedMode: AiHybridMode;
  /** auto / on を書いたが、規約の改定前なので observe に下げた。 */
  termsPending: boolean;
  targets: ReadonlySet<AiHybridTarget>;
  queueThreshold: number;
  waitSeconds: number;
  dailyLimit: number;
  route: AiRouteName;
  failureLimit: number;
  cooldownSeconds: number;
  geminiTimeoutMs: number;
  requiredTermsVersion: string | null;
  /** 不正な値の一覧。空でなければ mode は off。 */
  invalid: string[];
};

type Env = Record<string, string | undefined>;

function integerEnv(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
  invalid: string[],
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid.push(`${name}="${raw}"（${min}〜${max} の整数）`);
    return fallback;
  }
  return value;
}

function isGeminiTextRoute(value: string): value is AiRouteName {
  return (
    Object.prototype.hasOwnProperty.call(AI_ROUTES, value) &&
    AI_ROUTES[value as AiRouteName].provider === "gemini"
  );
}

/**
 * 環境変数から設定を作る。テスト用に env と規約の版を差し替えられる。
 * 本番は aiHybridConfig()（メモ化）を使う。
 */
export function parseAiHybridConfig(
  env: Env = process.env,
  requiredTermsVersion: string | null = AI_HYBRID_REQUIRED_TERMS_VERSION,
): AiHybridConfig {
  const invalid: string[] = [];

  const rawMode = env.AI_HYBRID?.trim().toLowerCase();
  let requestedMode: AiHybridMode = "observe";
  if (rawMode) {
    if ((MODES as readonly string[]).includes(rawMode)) requestedMode = rawMode as AiHybridMode;
    else invalid.push(`AI_HYBRID="${env.AI_HYBRID}"（${MODES.join(" / ")}）`);
  }

  const targets = new Set<AiHybridTarget>();
  const rawFeatures = env.AI_HYBRID_FEATURES;
  const featureNames =
    rawFeatures === undefined
      ? ["NAGI_REPLY"]
      : rawFeatures
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean);
  for (const name of featureNames) {
    if (AI_HYBRID_FORBIDDEN_FEATURES.has(name)) {
      invalid.push(
        `AI_HYBRID_FEATURES に ${name}（画像生成とその周辺の処理は Gemini に回さない）`,
      );
    } else if ((AI_HYBRID_TARGETS as readonly string[]).includes(name)) {
      targets.add(name as AiHybridTarget);
    } else {
      invalid.push(`AI_HYBRID_FEATURES に未知の対象 ${name}（有効: ${AI_HYBRID_TARGETS.join(", ")}）`);
    }
  }

  const rawRoute = env.AI_HYBRID_ROUTE?.trim();
  let route: AiRouteName = "35-lite-standard";
  if (rawRoute) {
    if (isGeminiTextRoute(rawRoute)) route = rawRoute;
    else invalid.push(`AI_HYBRID_ROUTE="${rawRoute}"（Gemini のテキストルート名）`);
  }

  const queueThreshold = integerEnv(env, "AI_HYBRID_QUEUE_THRESHOLD", 10, 0, 10_000, invalid);
  const waitSeconds = integerEnv(env, "AI_HYBRID_WAIT_SECONDS", 120, 1, 86_400, invalid);
  const dailyLimit = integerEnv(env, "AI_HYBRID_DAILY_LIMIT", 130, 0, 100_000, invalid);
  const failureLimit = integerEnv(env, "AI_HYBRID_FAILURE_LIMIT", 5, 1, 1_000, invalid);
  const cooldownSeconds = integerEnv(env, "AI_HYBRID_COOLDOWN_SECONDS", 600, 1, 86_400, invalid);
  const geminiTimeoutSeconds = integerEnv(env, "AI_HYBRID_GEMINI_TIMEOUT_SECONDS", 20, 1, 120, invalid);

  const valid = invalid.length === 0;
  const effectiveRequested: AiHybridMode = valid ? requestedMode : "off";
  const sends = effectiveRequested === "auto" || effectiveRequested === "on";
  const termsPending = sends && requiredTermsVersion === null;

  return {
    mode: termsPending ? "observe" : effectiveRequested,
    requestedMode: effectiveRequested,
    termsPending,
    targets,
    queueThreshold,
    waitSeconds,
    dailyLimit,
    route,
    failureLimit,
    cooldownSeconds,
    geminiTimeoutMs: geminiTimeoutSeconds * 1000,
    requiredTermsVersion,
    invalid,
  };
}

let cache: AiHybridConfig | undefined;

/** 初回呼び出し時に環境変数を読み、以後は同じ設定を返す。 */
export function aiHybridConfig(): AiHybridConfig {
  if (cache) return cache;
  cache = parseAiHybridConfig();
  if (cache.invalid.length) {
    console.warn(
      `[WARN][AI_HYBRID] 不正な設定があるので off にする: ${cache.invalid.join(" / ")}`,
    );
  }
  if (cache.termsPending) {
    console.warn(
      `[WARN][AI_HYBRID] AI_HYBRID=${cache.requestedMode} だが、Gemini への送信を書いた規約がまだ無い` +
        "（AI_HYBRID_REQUIRED_TERMS_VERSION=null）。observe として動き、外へは送らない。",
    );
  }
  return cache;
}

export function resetAiHybridConfigCache(): void {
  cache = undefined;
}

/** 起動時に1回、実効の設定をログへ出す。 */
export function logAiHybridConfig(): void {
  const config = aiHybridConfig();
  console.log(
    `[INFO][AI_HYBRID] mode=${config.mode} requested=${config.requestedMode}` +
      ` termsPending=${config.termsPending} targets=${[...config.targets].join(",") || "-"}` +
      ` queue>${config.queueThreshold} wait>${config.waitSeconds}s dailyLimit=${config.dailyLimit}` +
      ` route=${config.route} failureLimit=${config.failureLimit} cooldown=${config.cooldownSeconds}s` +
      ` timeout=${config.geminiTimeoutMs}ms`,
  );
}

/** 回す先のモデルと tier。 */
export function aiHybridRouteDetails(config: AiHybridConfig): {
  route: AiRouteName;
  model: string;
  serviceTier?: "flex" | "standard";
} {
  return { route: config.route, ...resolveAiRouteByName(config.route) };
}

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

export type AiHybridCongestion = {
  /** 自分以外に、処理できる状態で待っている件数。 */
  queueLength: number;
  /** この呼び出しが処理できる状態になってから待った秒数。 */
  waitSeconds: number;
};

export type AiHybridCongestionReason = "queue" | "wait" | "forced";

/** 混雑の理由。空なら混雑していない。`on` は混雑に関係なく回す（"forced"）。 */
export function aiHybridCongestionReasons(
  config: Pick<AiHybridConfig, "mode" | "queueThreshold" | "waitSeconds">,
  congestion: AiHybridCongestion,
): AiHybridCongestionReason[] {
  if (config.mode === "on") return ["forced"];
  const reasons: AiHybridCongestionReason[] = [];
  if (congestion.queueLength > config.queueThreshold) reasons.push("queue");
  if (congestion.waitSeconds > config.waitSeconds) reasons.push("wait");
  return reasons;
}

/** 外へ送れない理由。1つでもあればローカル。 */
export type AiHybridBlocker =
  | "minor"
  | "age_unverified"
  | "private_post"
  | "terms_not_accepted";

/**
 * 利用者が同意した規約の版が、Gemini への送信を書いた版以降か。
 * 版は YYYY-MM-DD。導入前からの利用者（'legacy'）や形の違う値は同意していない扱い。
 */
export function acceptsAiHybridTerms(
  userTermsVersion: string | null | undefined,
  requiredTermsVersion: string | null,
): boolean {
  if (requiredTermsVersion === null) return false;
  const pattern = /^\d{4}-\d{2}-\d{2}$/;
  if (!userTermsVersion || !pattern.test(userTermsVersion)) return false;
  return userTermsVersion >= requiredTermsVersion;
}

export type AiHybridOutcome =
  /** observe：送るはずだった（送っていない）。 */
  | "observed"
  /** 混雑していたが、年齢・非公開・規約のどれかで送れない。 */
  | "local_ineligible"
  /** 連続失敗で止めている間。 */
  | "local_circuit_open"
  /** 1日の上限に達した。 */
  | "local_daily_limit"
  /** Gemini へ送った。 */
  | "gemini"
  /** Gemini へ送ったが失敗し、ローカルで作り直した。 */
  | "gemini_failed";

export type AiHybridPlan =
  /** 対象外・混雑していない。何も記録しない。 */
  | { action: "local" }
  /** ローカルで続け、理由を記録する。 */
  | {
      action: "record";
      outcome: Extract<AiHybridOutcome, "observed" | "local_ineligible" | "local_circuit_open" | "local_daily_limit">;
    }
  /** 1日の上限の枠を取り、取れたら Gemini へ送る。 */
  | { action: "reserve" };

export function planAiHybrid(input: {
  config: AiHybridConfig;
  target: AiHybridTarget;
  reasons: readonly AiHybridCongestionReason[];
  blockers: readonly AiHybridBlocker[];
  circuitOpen: boolean;
}): AiHybridPlan {
  const { config } = input;
  if (config.mode === "off" || !config.targets.has(input.target)) return { action: "local" };
  if (!input.reasons.length) return { action: "local" };
  // observe は何も送らない。送れない理由（blockers）も一緒に残すので、
  // 「実際に送ることになる件数」も後から数えられる。
  if (config.mode === "observe") return { action: "record", outcome: "observed" };
  if (input.blockers.length) return { action: "record", outcome: "local_ineligible" };
  if (input.circuitOpen) return { action: "record", outcome: "local_circuit_open" };
  if (config.dailyLimit <= 0) return { action: "record", outcome: "local_daily_limit" };
  return { action: "reserve" };
}

// ---------------------------------------------------------------------------
// 連続失敗の抑制
// ---------------------------------------------------------------------------

/**
 * Gemini が連続で `limit` 回失敗したら、`cooldownMs` の間は回さない。
 * 障害中に毎回タイムアウトまで待ってからローカルで作り直す、を繰り返さないため。
 * 1回でも成功すれば数え直す。プロセス内の状態（返信ワーカーは1プロセス・直列）。
 */
export class AiHybridCircuit {
  private failures = 0;
  private openUntil = 0;

  constructor(
    private readonly limit: number,
    private readonly cooldownMs: number,
  ) {}

  isOpen(now = Date.now()): boolean {
    return now < this.openUntil;
  }

  recordSuccess(): void {
    this.failures = 0;
  }

  /** 失敗を数える。このときに止め始めたなら true。 */
  recordFailure(now = Date.now()): boolean {
    this.failures += 1;
    if (this.failures < this.limit) return false;
    this.failures = 0;
    this.openUntil = now + this.cooldownMs;
    return true;
  }
}
