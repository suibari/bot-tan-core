import { PartListUnion, Type } from '@google/genai';
import { SYSTEM_INSTRUCTION, POST_TEXT_LIMIT, safeFetch, resolveAiRoute, formatJstActivityTime, energyLabel, OLLAMA_LONG_OUTPUT_TOKENS } from '@bsky-affirmative-bot/shared-configs';
import type { AiFeatureKey, AiProvider } from '@bsky-affirmative-bot/shared-configs';
import { UserInfoGemini, GeminiScore, BotContext, BotOwnPostKind, LanguageName } from '@bsky-affirmative-bot/shared-configs';
import { buildAffirmativeImageParts, unavailableImageInstruction } from './affirmativeImages.js';
import { prepareModelImages } from './imagePreprocess.js';
import { toServiceTier } from './aiRoute.js';
import { generateContentForProvider } from './generationClient.js';
import {
  reportGenerationHealthFailureAsync,
  reportGenerationHeartbeatAsync,
} from './aiCallStats.js';
import {
  groundingPolicyForFeature,
  prepareOllamaGrounding,
  type GroundingAnchor,
} from './grounding.js';
import {
  UNKNOWN_TERMS_INSTRUCTION,
  collectsUnknownTerms,
  sanitizeUnknownTerms,
  replyWithUnknownTermsSchema,
  sharedLinkUrls,
  reportUnknownTerms,
  unwrapReplyWithTerms,
} from './unknownTerms.js';

export type GeminiRequestOptions = {
  /** 実際の Gemini HTTP リクエストを送る直前に呼ぶ。 */
  beforeRequest?: () => Promise<void>;
  /** 呼び出し元が明示した場合だけ既定モデルを上書きする。 */
  model?: string;
  /** Nagi の耐障害フォールバック用。未指定時は従来の購読状態に従う。 */
  serviceTier?: 'flex' | 'standard';
  /** Gemini 3.x の thinking level。未指定ならモデル既定値を使う。 */
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  /** 本文を含めず usage とレイテンシだけを観測する。 */
  onUsage?: (usage: GeminiUsage) => void;
  /** providerへの生成呼び出し開始。通信失敗でusageが返らない試行も数える。 */
  onRequest?: () => void;
  /**
   * 機能のルートより優先して、この provider で生成する（Gemini ハイブリッド #334）。
   *
   * 明示したときは provider に関係なく、事実の材料を**自前の Grounding**（prepareOllamaGrounding：
   * その場調べ・貼られたリンクの本文）で用意し、Google Search / URL Context のツールは送らない。
   * 材料は指示側へ入れるので「ユーザ投稿をいちばん後ろ」の並びも変わらない。
   * Gemini のときは失敗しても内部で再試行しない（呼び出し側がローカルで作り直す）。
   * model もこの provider のモデルを渡すこと。
   */
  provider?: AiProvider;
  /** Gemini 1回の待ち時間の上限（ミリ秒）。provider を明示したときだけ使う。 */
  timeoutMs?: number;
};

/** provider を明示した Gemini 呼び出し（ハイブリッド）。再試行も Google のツールも使わない。 */
export function isExplicitGeminiRequest(requestOptions: GeminiRequestOptions): boolean {
  return requestOptions.provider === 'gemini';
}

/**
 * 自前の Grounding を通したあとの Gemini 向けの仕上げ。prepareOllamaGrounding は Ollama 向けに
 * serviceTier と thinkingConfig を落とすので、Gemini で使う値を戻し、待ち時間の上限を付ける。
 */
export function finishExplicitGeminiConfig(
  params: any,
  options: { serviceTier?: unknown; thinkingConfig?: unknown; timeoutMs?: number },
): any {
  return {
    ...params,
    config: {
      ...params.config,
      ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
      ...(options.thinkingConfig ? { thinkingConfig: options.thinkingConfig } : {}),
      ...(options.timeoutMs
        ? { httpOptions: { ...params.config?.httpOptions, timeout: options.timeoutMs } }
        : {}),
    },
  };
}

export type GeminiUsage = {
  model: string;
  serviceTier?: 'flex' | 'standard';
  promptTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  latencyMs: number;
  /** 以下は Ollama 経路だけ。Gemini では undefined。 */
  contextLimit?: number;
  outputLimit?: number;
  /** 出力が num_predict に達して途中で切れた。 */
  truncated?: boolean;
  /** Ollama自身が報告する総処理時間。HTTP側のキュー待ち込み時間とは分ける。 */
  ollamaTotalDurationMs?: number;
  /** 予算超過で落とした履歴メッセージ数。常時0でないなら上流が膨らみすぎている。 */
  trimmedTurns?: number;
};

/** Ollama 経路の応答から usage の追加フィールドを取り出す。Gemini では空。 */
export function ollamaUsageFields(response: any): Partial<GeminiUsage> {
  const meta = response?.ollamaMetadata;
  if (!meta) return {};
  return {
    contextLimit: meta.contextLimit,
    outputLimit: meta.outputLimit,
    truncated: meta.truncated,
    ollamaTotalDurationMs: typeof meta.totalDurationNs === 'number' ? meta.totalDurationNs / 1_000_000 : undefined,
    trimmedTurns: meta.trimmed?.droppedTurns,
  };
}

/**
 * プロンプトに載せる行動履歴の上限。
 *
 * step の最小間隔は5分なので、忙しい日は24時間で20件を超える。12件だと午前の記憶が丸ごと
 * 落ちて「今日やってたこと」を聞かれても答えられなくなるため 20 まで引き上げている。
 * 1件は status_text の200字上限に従うので、最悪でも4000字程度。
 */
const MAX_RECENT_ACTIVITIES = 20;

function recentActivityLines(
  botContext: BotContext,
  ja: boolean,
  now: Date,
): string {
  // 連続する同一行動を潰す。userDiaryContext.ts の compactDiaryActivities が同型の処理をするが、
  // あちらは {mood, mood_en} 型で until による打ち切りも持つので統合していない。
  const compact = (botContext.recentActivities ?? [])
    .filter((item, index, items) => {
      if (index === 0) return true;
      const previous = items[index - 1];
      return (
        previous.activity !== item.activity ||
        previous.activityEn !== item.activityEn
      );
    })
    .slice(-MAX_RECENT_ACTIVITIES);
  if (compact.length === 0) return '';
  const lines = compact.map((item) =>
    `- ${formatJstActivityTime(item.at, now, ja)}: ${ja ? item.activity : item.activityEn}`,
  );
  return ja
    ? `\n### 直近24時間の行動履歴（記録された事実・古い順）\n${lines.join('\n')}\n`
    : `\n### Activity history from the last 24 hours (recorded facts; oldest first)\n${lines.join('\n')}\n`;
}

/**
 * プロンプトに載せる短期記憶の日数。
 *
 * 1日1件・数文なので行動履歴ほど嵩まないが、載せすぎると「この前ね」の候補が
 * 増えすぎて毎回どれかを話し出す。ここ数日ぶんに絞る。
 */
const MAX_RECENT_DIGESTS = 4;

/**
 * 思い出の時期をぼかした相対表現にする。
 *
 * 日付そのものを渡すと「2026年8月21日にあなたはこう言いました」という言い方になる。
 * 人が過去に触れるときの粒度は「この前」「ちょっと前」なので、そこへ寄せる。
 */
export function memoryAgeLabel(occurredAt: Date, now: Date, ja: boolean): string {
  const days = Math.floor(
    (Date.parse(`${jstDateString(now)}T00:00:00+09:00`) -
      Date.parse(`${jstDateString(occurredAt)}T00:00:00+09:00`)) / 86_400_000,
  );
  if (!Number.isFinite(days) || days <= 1) return ja ? 'ついこの前' : 'just recently';
  if (days <= 7) return ja ? 'この前' : 'the other day';
  if (days <= 30) return ja ? 'ちょっと前' : 'a little while back';
  if (days <= 120) return ja ? 'だいぶ前' : 'a while back';
  return ja ? 'ずっと前' : 'a long time ago';
}

/** JST の "YYYY-MM-DD" を「きのう」「3日前」のような相対表現へ。 */
function digestDayLabel(date: string, now: Date, ja: boolean): string {
  const day = Date.parse(`${date}T00:00:00+09:00`);
  if (!Number.isFinite(day)) return date;
  const today = Date.parse(`${jstDateString(now)}T00:00:00+09:00`);
  const diff = Math.round((today - day) / 86_400_000);
  if (diff <= 0) return ja ? 'きょう' : 'today';
  if (diff === 1) return ja ? 'きのう' : 'yesterday';
  return ja ? `${diff}日前` : `${diff} days ago`;
}

function jstDateString(at: Date): string {
  return new Date(at.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 短期記憶の節。
 *
 * 「思い出せること」として置くだけで、話すことを指示しない。条件付きモードや
 * 件数の言い含めで制御すると、指示を満たすための水増しが始まる。
 */
function recentDigestLines(
  botContext: BotContext,
  ja: boolean,
  now: Date,
): string {
  const digests = (botContext.recentDigests ?? []).slice(0, MAX_RECENT_DIGESTS);
  if (digests.length === 0) return '';
  const lines = digests.map(
    (item) => `- ${digestDayLabel(item.date, now, ja)}: ${item.summary}`,
  );
  return ja
    ? `\n### この数日の出来事（記録された事実・新しい順）\n${lines.join('\n')}\n`
    : `\n### What happened over the last few days (recorded facts; newest first)\n${lines.join('\n')}\n`;
}

/** 自分の投稿の1件あたりの上限。書き出しと話題が分かれば足りる。 */
const MAX_OWN_POST_CHARS = 100;

const OWN_POST_KIND_LABELS: Record<BotOwnPostKind, { ja: string; en: string }> = {
  morning: { ja: 'おはよう', en: 'morning' },
  whimsical: { ja: '気まぐれ', en: 'whimsical' },
  goodnight: { ja: 'おやすみ', en: 'good night' },
  monologue: { ja: 'ひとりごと', en: 'monologue' },
};

/**
 * 自分の直近の投稿。定期ポストは毎回その場の材料から組み立てるので、これが無いと
 * さっき自分が何を言ったかを知らず、同じ書き出し・同じ話題を毎回やり直す。
 */
function recentOwnPostLines(botContext: BotContext, ja: boolean, now: Date): string {
  const posts = botContext.recentOwnPosts ?? [];
  if (posts.length === 0) return '';
  const lines = posts.map((post) => {
    const flat = post.text.replace(/\s+/g, ' ').trim();
    const text = flat.length > MAX_OWN_POST_CHARS ? `${flat.slice(0, MAX_OWN_POST_CHARS)}…` : flat;
    const label = OWN_POST_KIND_LABELS[post.kind];
    return `- ${formatJstActivityTime(post.at, now, ja)}・${ja ? label.ja : label.en}: ${text}`;
  });
  return ja
    ? `\n### 自分の最近の投稿（古い順）\n同じ書き出し・同じ話題をくり返さないこと。続きとして触れるのはかまいません。\n${lines.join('\n')}\n`
    : `\n### Your own recent posts (oldest first)\nDo not reuse the same opening or topic. Following up on one is fine.\n${lines.join('\n')}\n`;
}

/**
 * 前夜の自分が言った「明日やりたいこと」。
 *
 * 叶ったかどうかはここでは決めない。行動履歴に無いのに「やったよ」と書かせると、
 * 記憶を作る側に回ってしまうので、照合を明示する。
 */
function tomorrowHookLine(botContext: BotContext, ja: boolean): string {
  if (!botContext.tomorrowHook) return '';
  return ja
    ? `\n### 昨日の夜、自分で言っていたこと\n「${botContext.tomorrowHook}」\nやれたかどうかは「いまやってること」と行動履歴で判断すること。記録に無いのに、やったことにしないこと。\n`
    : `\n### What you said last night you wanted to do today\n"${botContext.tomorrowHook}"\nJudge whether it happened only from your current activity and history. Do not claim you did it unless it is recorded.\n`;
}

/** いまいる場所。Nagi がホームで Bluesky が出張先、という関係をプロンプト側でも保つ。 */
function surfaceLine(botContext: BotContext, ja: boolean): string {
  if (!botContext.surface) return '';
  if (botContext.surface === 'nagi') {
    return ja
      ? '\n- いまいる場所：ホームのNagi（おうち。落ち着いていられる場所）'
      : "\n- Where you are: Nagi, your home (the calm place that's yours)";
  }
  return ja
    ? '\n- いまいる場所：出張先のBluesky（ホームはNagi）'
    : '\n- Where you are: Bluesky, where you visit every day (home is Nagi)';
}

/**
 * botContext をプロンプトの節に整形する用途。
 * - reply: リプライ・会話（相手がいる）
 * - scheduledPost: おはよう / 気まぐれ / おやすみ（相手がいない、記憶を素材として使う）
 */
export type BotContextPurpose = 'reply' | 'scheduledPost';

/** 見出しと注意書きだけが用途ごとに変わる。本体（箇条書き＋履歴）は共通。 */
function botContextHeading(
  purpose: BotContextPurpose,
  conversationHistoryAware: boolean,
  ja: boolean,
): string {
  if (purpose === 'scheduledPost') {
    return ja
      ? '## botたんの記憶（きょうまでの事実。過去に触れるときはここにあることだけを使うこと）'
      : "## Bot-tan's memory (facts so far today; when mentioning the past, use only what is here)";
  }
  if (conversationHistoryAware) {
    return ja
      ? '## botたんの現在状況（必要な場合だけ参照する背景情報）\nこの情報を返答へ必ず盛り込む必要はありません。最新のユーザメッセージと会話の流れを優先してください。\n直近の会話ですでに触れた状況は繰り返さず、過去について話す場合は行動履歴と会話履歴を照合してください。記録にない出来事を作らず、時系列を推測で進めないでください。現在の状況で過去の事実を上書きしてはいけません。'
      : "## Bot's current situation (background; use only when needed)\nYou do not need to mention this information in every response. Prioritize the user's latest message and the conversation flow.\nDo not repeat a situation already mentioned recently. When discussing the past, cross-check the activity history and conversation history. Do not invent how this snapshot progressed over time, add unrecorded events, or overwrite past facts with the current snapshot.";
  }
  return ja
    ? '## botたんの状況（参考にして返答をパーソナライズしてください）\n過去に触れる場合は行動履歴を事実として使い、記録外の出来事を足したり現在の状況で上書きしたりしないでください。'
    : "## Bot's situation (use this to personalize your response)\nWhen mentioning the past, treat the activity history as fact. Do not add unrecorded events or overwrite past facts with the current snapshot.";
}

/** 定期ポストだけ、記憶の使い方を末尾で締める（相手がいないぶん全部読み上げがちなため）。 */
function botContextFooter(purpose: BotContextPurpose, ja: boolean): string {
  if (purpose !== 'scheduledPost') return '';
  return ja
    ? 'ルール:\n- 履歴をぜんぶ書き並べる必要はありません。いまの気分に自然につながるものを1つか2つだけ拾ってください。\n- 記録にない出来事を作らないこと。履歴の出来事を「これからやる」ことのように書かないこと。\n'
    : 'Rules:\n- Do not list the whole history. Pick only one or two entries that connect naturally to your current mood.\n- Do not invent events that are not recorded, and do not describe a past entry as something you are about to do.\n';
}

export function formatBotContext(
  botContext?: BotContext,
  langStr?: LanguageName,
  options: {
    conversationHistoryAware?: boolean;
    purpose?: BotContextPurpose;
    /** テスト用。相対時間の基準時刻。 */
    now?: Date;
  } = {},
): string {
  if (!botContext) return '';
  const ja = langStr === '日本語';
  const purpose = options.purpose ?? 'reply';
  const now = options.now ?? new Date();
  const heading = botContextHeading(
    purpose,
    Boolean(options.conversationHistoryAware),
    ja,
  );
  const body = ja
    ? `- 日時：${botContext.datetime}\n- 天気：${botContext.weather}${surfaceLine(botContext, ja)}\n- いまやってること：${botContext.botActivity}\n- 元気度：${energyLabel(botContext.botEnergy, true)}`
    : `- Date/Time: ${botContext.datetime}\n- Weather: ${botContext.weather}${surfaceLine(botContext, ja)}\n- Currently: ${botContext.botActivityEn}\n- Energy: ${energyLabel(botContext.botEnergy, false)}`;
  // 自分の投稿と前夜のひとことは定期ポスト専用。リプライでは相手の話が主役なので載せない。
  const ownPosts = purpose === 'scheduledPost'
    ? `${tomorrowHookLine(botContext, ja)}${recentOwnPostLines(botContext, ja, now)}`
    : '';
  return `\n---\n${heading}\n${body}\n${recentActivityLines(botContext, ja, now)}${recentDigestLines(botContext, ja, now)}${ownPosts}${botContextFooter(purpose, ja)}`;
}

/**
 * 応答が長さのガードに引っかかるか。
 *
 * このガードは「投稿本文が暴走していないか」を見るためのもので、投稿にならない応答
 * （日次予定表のような長い構造化JSON）に効かせてはいけない。そこで引っかけても
 * 縮まらないまま retryCount ぶん焼いて最後のものを返すだけになる。
 * limit が null のときは制限なし。
 */
export function exceedsTextLimit(text: string, limit: number | null): boolean {
  return limit !== null && text.length > limit;
}

/** maxTextLength 未指定なら投稿用の既定値。null は「上限なし」の明示。 */
export function resolveTextLimit(maxTextLength: number | null | undefined): number | null {
  return maxTextLength === undefined ? POST_TEXT_LIMIT : maxTextLength;
}

/**
 * ```json フェンスだけを剥がす。
 *
 * responseSchema を渡していてもローカルモデルはフェンスを被せてくることがある。
 * それだけが理由の失敗を捨てないための最小限の前処理で、
 * 「JSONでない応答」を救おうとはしない（救うと壊れた本文が本番へ出る）。
 */
export function stripJsonFences(text: string): string {
  return (text ?? '').replace(/```json/gi, '').replace(/```/g, '').trim();
}

export type LanguageMixVerdict = 'ok' | 'not-japanese' | 'too-much-japanese';

/**
 * 日本語欄・英語欄に、想定と違う言語が入っていないか。
 *
 * `responseSchema` を渡してもモデルが従うとは限らない。実際 2026-09-05 の
 * おやすみポストは textJa に英語と日本語を両方詰めたものが入って公開された。
 * 構造が正しく見えても中身が入れ違っている事故は、文字種を数えないと気付けない。
 *
 * 判定は「どちらの文字種が優勢か」であって翻訳の正しさではない。固有名詞や
 * 絵文字で少量混ざるのは正常なので、英語側は仮名・漢字がラテン文字の1割を
 * 超えたときだけ落とす。
 */
export function checkPredominantLanguage(text: string, isJa: boolean): LanguageMixVerdict {
  const japanese = (text.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/gu) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (isJa) return japanese < 20 ? 'not-japanese' : 'ok';
  return japanese > Math.max(12, Math.floor(latin * 0.1)) ? 'too-much-japanese' : 'ok';
}

/**
 * POST_TEXT_LIMITを超える場合はリトライするgenerateContentのラッパー
 * userinfo が渡された場合、プロンプトの末尾に共通コンテキスト（日時・天気・bot状態）を自動付与する
 *
 * 長さのガードは「投稿本文が暴走していないか」を見るためのもの。投稿にならない応答
 * （長い構造化JSONなど）では `maxTextLength: null` を渡して外すこと。外さないと、
 * 正当に長い応答を縮まらないまま3回焼いて最後のものを返すだけになる。
 */
export async function generateContentWithRetry(
  params: any & {
    feature?: AiFeatureKey;
    maxTextLength?: number | null;
    groundingAnchor?: GroundingAnchor;
  },
  retryCount = 3,
  userinfo?: UserInfoGemini,
  requestOptions: GeminiRequestOptions = {},
): Promise<any> {
  // 呼び出し側は model ではなく feature（機能キー）を名乗る。実モデルと serviceTier は
  // レジストリが決める。feature は Gemini API のペイロードに混ぜてはいけないので必ず剥がす。
  // maxTextLength と groundingAnchor も同様に API へ渡してはいけない内部向けの指定。
  const { feature, maxTextLength, groundingAnchor, ...rest } = params;
  const textLimit = resolveTextLimit(maxTextLength);
  const routed = feature ? resolveAiRoute(feature) : undefined;
  // 明示 provider（ハイブリッド）> 機能のルート。
  const provider = requestOptions.provider ?? routed?.provider ?? 'gemini';
  const explicitGemini = isExplicitGeminiRequest(requestOptions);
  // ハイブリッドの Gemini は失敗も文字数超過も再試行しない（1呼び出し = 1回の課金）。
  if (explicitGemini) retryCount = 0;
  // 優先順位: 明示 requestOptions（Nagi の再試行ラダー） > feature のルート > params の生 model
  const serviceTier = toServiceTier(requestOptions.serviceTier ?? routed?.serviceTier);
  params = {
    ...rest,
    model: requestOptions.model ?? routed?.model ?? rest.model,
    config: {
      ...rest.config,
      // `maxTextLength: null` は「これは投稿本文ではない長い応答」という既存の意思表示。
      // Ollama では num_predict の既定（投稿用の 1024）だと足りないので、そこへ連動させる。
      // Gemini は maxOutputTokens を積まない従来どおりの挙動のまま。
      ...(provider === 'ollama' &&
      maxTextLength === null &&
      typeof rest.config?.maxOutputTokens !== 'number'
        ? { maxOutputTokens: OLLAMA_LONG_OUTPUT_TOKENS }
        : {}),
      // ルートが "auto" のときは serviceTier を積まない（現状の未設定挙動を維持）
      ...(serviceTier ? { serviceTier } : {}),
      ...(requestOptions.thinkingLevel
        ? { thinkingConfig: { thinkingLevel: requestOptions.thinkingLevel } }
        : {}),
    },
  };

  if (provider === 'ollama' || explicitGemini) {
    // 事前に調べてある事実（bot memory の web_research）と、貼られたリンクを渡す。
    // リンクはこの中で同期的に読まれる（Gemini の URL Context の置き換え）。
    // ハイブリッドで Gemini へ回すときも同じ材料を同じ位置（指示側）に入れる。
    const { serviceTier: requestedTier, thinkingConfig } = params.config ?? {};
    params = await prepareOllamaGrounding(feature, params, {}, {
      researchMemory: userinfo?.researchMemory,
      urls: collectsUnknownTerms(feature) ? sharedLinkUrls(userinfo) : [],
      ...(groundingAnchor ? { anchor: groundingAnchor } : {}),
    });
    if (explicitGemini) {
      params = finishExplicitGeminiConfig(params, {
        serviceTier: requestedTier,
        thinkingConfig,
        timeoutMs: requestOptions.timeoutMs,
      });
    }
  }

  if (userinfo?.botContext) {
    const botCtx = formatBotContext(userinfo.botContext, userinfo.langStr);
    if (Array.isArray(params.contents) && typeof params.contents[0] === 'string') {
      params = {
        ...params,
        contents: [params.contents[0] + botCtx, ...params.contents.slice(1)],
      };
    } else if (typeof params.contents === 'string') {
      params = { ...params, contents: params.contents + botCtx };
    }
  }

  let response;
  for (let i = 0; i <= retryCount; i++) {
    // APIの接続や高負荷エラー（503等）は内部リトライせず、上位関数（callbacks.ts）の一元リトライに即座に委ねる
    try {
      // Nagi の既存 quota reservation は Gemini 課金用。ローカル生成では消費しない。
      if (provider === 'gemini') await requestOptions.beforeRequest?.();
      const startedAt = Date.now();
      requestOptions.onRequest?.();
      response = await generateContentForProvider(provider, params);
      const usage = response.usageMetadata ?? {};
      requestOptions.onUsage?.({
        model: params.model,
        ...(requestOptions.serviceTier
          ? { serviceTier: requestOptions.serviceTier }
          : routed?.serviceTier === 'flex' || routed?.serviceTier === 'standard'
            ? { serviceTier: routed.serviceTier }
            : {}),
        promptTokens: usage.promptTokenCount ?? 0,
        outputTokens: usage.candidatesTokenCount ?? 0,
        thinkingTokens: usage.thoughtsTokenCount ?? 0,
        totalTokens: usage.totalTokenCount ?? 0,
        latencyMs: Date.now() - startedAt,
        ...ollamaUsageFields(response),
      });
    } catch (e) {
      // 呼び出し回数は generateContentForProvider が数えるので、ここでは数えない。
      // 死活監視は「最後に成功したのはいつか」だけでは足りない。エラーを返し続けて
      // いる状態を検知するため、失敗そのものを記録する。追加の API 呼び出しは
      // しない（プローブで RPD を消費したくない）。
      reportGenerationHealthFailureAsync(provider, e);
      throw e;
    }
    const text = response.text || '';

    reportGenerationHeartbeatAsync(provider);

    // 文字数制限チェック（文字数超過時のみ、モデル生成のやり直しとして内部リトライを許容）
    if (!exceedsTextLimit(text, textLimit)) {
      return response;
    }
    console.warn(
      `[WARN] Generated content exceeded ${textLimit} characters (${text.length}). Retrying... (${i + 1}/${retryCount})`,
    );
  }
  console.warn(
    `[WARN] Failed to generate content under ${textLimit} characters after ${retryCount} retries. Returning last response.`,
  );
  return response;
}

/**
 * 必要に応じて画像を付与してシングルレスポンスを得る
 *
 * この関数は多くの機能から共有されるため、モデル/tier は呼び出し側が名乗る feature キーで決まる。
 * feature に既定値を持たせないのは、新しい呼び出しがどれかの機能キーに必ず紐づくよう
 * コンパイラに強制させるため。
 */
export async function generateSingleResponse(
  prompt: string,
  userinfo: UserInfoGemini | undefined,
  feature: AiFeatureKey,
): Promise<string> {
  const contents: PartListUnion = [prompt];

  if (userinfo?.image) {
    for (const [offset, img] of userinfo.image.entries()) {
      const index = offset + 1;
      try {
        const response = await safeFetch(img.image_url);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const imageArrayBuffer = await response.arrayBuffer();
        for (const item of await prepareModelImages(Buffer.from(imageArrayBuffer), img.mimeType)) {
          contents.push({
            inlineData: {
              mimeType: item.mimeType,
              data: item.data,
            },
          });
        }
      } catch (e) {
        console.warn(`[WARN] Error fetching image: ${img.image_url}`, e);
        contents.push({ text: unavailableImageInstruction(index, userinfo.langStr) });
      }
    }
  }

  // リプライ系は同期パスで検索しない代わりに、生成と同じ1回のリクエストで
  // 「知らなかった語」を申告させ、非同期で調べる。判定用のLLM呼び出しは増えない。
  const collectsTerms = collectsUnknownTerms(feature);

  const response = await generateContentWithRetry(
    {
      feature,
      contents,
      config: {
        systemInstruction: collectsTerms
          ? `${SYSTEM_INSTRUCTION}\n${UNKNOWN_TERMS_INSTRUCTION}`
          : SYSTEM_INSTRUCTION,
        ...(collectsTerms
          ? {
              responseMimeType: 'application/json',
              responseSchema: replyWithUnknownTermsSchema(),
            }
          : {}),
        tools: [
          {
            googleSearch: {},
          },
        ],
      },
    },
    3,
    userinfo,
  );

  let responseText = response.text || '';
  if (collectsTerms) {
    const unwrapped = unwrapReplyWithTerms(responseText);
    responseText = unwrapped.reply;
    reportUnknownTerms(unwrapped.terms);
  }

  // Gemini出力の"["から"]"まで囲われたすべての部分を除去
  return responseText.replace(/\[.*?\]/gs, '');
}

/**
 * 必要に応じて画像を付与して、botたんスコア付きのシングルレスポンスを得る
 */
export function extractJSON(text: string): any {
  try {
    // 1. Markdownのコードブロックを抽出
    const match = text.match(/```json\n([\s\S]*?)\n```/);
    if (match) {
      return JSON.parse(match[1]);
    }

    // 2. コードブロックがない場合、最初と最後の括弧を探して抽出
    const jsonMatch = text.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }

    // 3. そのままパースを試みる
    return JSON.parse(text);
  } catch (e) {
    console.warn('JSON parse failed:', text);
    throw new Error('Failed to extract JSON from response');
  }
}

/**
 * プロンプトを「指示」と「ユーザ投稿」に分けて渡すための形。
 *
 * 分ける理由は順序。`prepareOllamaGrounding` の調査ブロックと `formatBotContext` の
 * bot 状況（行動履歴で最悪4000字）は、1本の文字列で渡すと**必ずその末尾**に積まれる。
 * つまり今回のユーザ投稿の後ろに数千字が続く形になり、ローカルの量子化モデルはそこで
 * 主体や時制を取り違える（実例: 子供がやったことを本人の手柄にする、「終わらせたら」
 * という未完了を「クリアおめでとう」と祝う）。素材は指示側へ、投稿は末尾へ置く。
 */
export type ScoredPromptParts = { instructions: string; userPost: string };

/**
 * 必要に応じて画像を付与して、botたんスコア付きのシングルレスポンスを得る
 *
 * `options.maxTextLength` は暴走検知のしきい値。未指定なら投稿用の既定（POST_TEXT_LIMIT）。
 * 呼び出し側がこれを渡すのは「プロンプトで長さを縛らない代わりに、明らかな暴走だけコードで
 * 弾きたい」ケース（generateAffirmativeWord）。ガードは JSON 全体の文字数に効くので、
 * comment の実効長は指定値よりいくらか短くなる。
 */
export async function generateSingleResponseWithScore(
  prompt: string | ScoredPromptParts,
  userinfo?: UserInfoGemini,
  requestOptions: GeminiRequestOptions = {},
  options: { maxTextLength?: number | null } = {},
) {
  // contents[0] は必ず「指示」。grounding は groundingAnchor: 'first' でここへ、
  // botContext は generateContentWithRetry が contents[0] へ連結する。結果として
  // ユーザ投稿と画像がプロンプトのいちばん後ろに残る。
  const contents: PartListUnion =
    typeof prompt === 'string' ? [prompt] : [prompt.instructions, prompt.userPost];
  // responseSchema は Google Search との併用ができず外していたが、Gemini を撤去して
  // Ollama の format を使えるようになった。comment / score の形は従来どおり
  // プロンプトが決めるので縛らず、unknownTerms だけを追加で申告させる。

  if (userinfo?.image?.length) {
    const { parts, stats } = await buildAffirmativeImageParts(userinfo.image, userinfo.langStr);
    contents.push(...parts);
    console.log('[INFO][GEMINI] Affirmative image input:', stats);
    if (!parts.length) {
      console.warn('[WARN][GEMINI] No auxiliary images could be loaded');
    }
  }

  const tools: any[] = [
    {
      googleSearch: {},
    },
  ];

  const links = userinfo?.embed?.links_embed?.map((link) => link.uri) ?? [];
  if (userinfo?.embed?.uri_embed && !links.includes(userinfo.embed.uri_embed)) {
    links.push(userinfo.embed.uri_embed);
  }
  const useUrlContext = Boolean(
    links.length && (userinfo?.urlContextEnabled ?? Boolean(userinfo?.embed?.uri_embed && userinfo?.isSubscriber)),
  );
  if (useUrlContext) {
    tools.push({
      urlContext: {},
    });
    console.log(`[INFO][GEMINI] URL Context tool enabled for ${links.length} URL(s): ${links.join(', ')}`);
  }

  const request = (requestTools: any[]) =>
    generateContentWithRetry(
      {
        // model / serviceTier は generateContentWithRetry がレジストリと requestOptions から決める
        feature: 'BSKY_AFFIRMATIVE_REPLY' satisfies AiFeatureKey,
        ...(options.maxTextLength !== undefined ? { maxTextLength: options.maxTextLength } : {}),
        // 指示とユーザ投稿を分けて渡したときだけ、調査ブロックを指示側へ寄せる。
        // 文字列1本で来た呼び出し（従来形）は、置き場所が末尾しか無いので既定のまま。
        ...(typeof prompt === 'string' ? {} : { groundingAnchor: 'first' as const }),
        contents,
        config: {
          systemInstruction: `${SYSTEM_INSTRUCTION}\n${UNKNOWN_TERMS_INSTRUCTION}`,
          tools: requestTools,
        },
      },
      3,
      userinfo,
      requestOptions,
    );
  let response;
  try {
    response = await request(tools);
  } catch (error) {
    // ハイブリッドの Gemini は再試行しない（呼び出し側がローカルで作り直す）。
    // ツールは自前の Grounding で外してあるので、ツールを減らしても結果は変わらない。
    if (!useUrlContext || isExplicitGeminiRequest(requestOptions)) throw error;
    console.warn('[WARN][GEMINI] URL Context request failed; retrying with card metadata only', error);
    response = await request([{ googleSearch: {} }]);
  }

  const result = extractJSON(response.text || '') as GeminiScore[];

  // 返信を書いたモデル自身が申告した「知らなかった語」を非同期の調査へ回す。
  const scored = Array.isArray(result) ? result[0] : (result as unknown as GeminiScore);
  reportUnknownTerms(sanitizeUnknownTerms((scored as any)?.unknownTerms));

  // Gemini出力の"["から"]"まで囲われたすべての部分を除去
  // (検索引用などが残っていた場合のクリーニング)
  if (Array.isArray(result)) {
    result.forEach((item) => {
      if (item.comment) {
        item.comment = item.comment.replace(/\[.*?\]/gs, '');
      }
    });
    return result[0];
  } else {
    // 配列でない場合（単一オブジェクトで返ってきた場合など）のフォールバック
    const singleResult = result as unknown as GeminiScore;
    if (singleResult.comment) {
      singleResult.comment = singleResult.comment.replace(/\[.*?\]/gs, '');
    }
    return singleResult;
  }
}

// Extracted to shared-configs

/**
 * テキスト内のURLの前後に半角スペースを保証する（Bluesky誤パース防止）
 * URLの末尾に混入した句読点・括弧類も除去する
 */
export const normalizeUrlSpacing = (text: string): string =>
  text
    .replace(/https?:\/\/[^\s]+/g, (url) => url.replace(/[.。、，,！？!?「」『』【】（）\[\]{}]+$/, ''))
    .replace(/([^\s])(https?:\/\/)/g, '$1 $2')
    .replace(/(https?:\/\/[\x21-\x7E]+)([^\s\x00-\x7F])/g, '$1 $2');

/**
 * JSONレスポンスの生成とパースを行う共通ヘルパー
 * パースに失敗した場合は例外を投げ、callbacks.tsの共通リトライ機構に処理を委ねます。
 */
export async function generateSingleResponseJSON<T>(
  prompt: string,
  userinfo: UserInfoGemini | undefined,
  parser: (text: string) => T,
  feature: AiFeatureKey,
): Promise<T> {
  const responseText = await generateSingleResponse(prompt, userinfo, feature);
  return parser(responseText);
}
