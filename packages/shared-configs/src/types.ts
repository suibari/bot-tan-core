import { BlobRef, AppBskyActorDefs, AppBskyFeedPost, AppBskyEmbedExternal } from "@atproto/api";
import { Content, Type } from "@google/genai";

type ProfileView = AppBskyActorDefs.ProfileView;
type ProfileViewDetailed = AppBskyActorDefs.ProfileViewDetailed;
type PostRecord = AppBskyFeedPost.Record;

interface LanguageInfo {
  code: string;
  name: LanguageName;
}

export const languageData: LanguageInfo[] = [
  { code: "ar", name: "Arabic" },
  { code: "bn", name: "Bengali" },
  { code: "bg", name: "Bulgarian" },
  { code: "zh", name: "Chinese" },
  { code: "hr", name: "Croatian" },
  { code: "cs", name: "Czech" },
  { code: "da", name: "Danish" },
  { code: "nl", name: "Dutch" },
  { code: "en", name: "English" },
  { code: "et", name: "Estonian" },
  { code: "fi", name: "Finnish" },
  { code: "fr", name: "French" },
  { code: "de", name: "German" },
  { code: "el", name: "Greek" },
  { code: "he", name: "Hebrew" },
  { code: "hi", name: "Hindi" },
  { code: "hu", name: "Hungarian" },
  { code: "id", name: "Indonesian" },
  { code: "it", name: "Italian" },
  { code: "ja", name: "日本語" },
  { code: "ko", name: "Korean" },
  { code: "lv", name: "Latvian" },
  { code: "lt", name: "Lithuanian" },
  { code: "no", name: "Norwegian" },
  { code: "pl", name: "Polish" },
  { code: "pt", name: "Portuguese" },
  { code: "ro", name: "Romanian" },
  { code: "ru", name: "Russian" },
  { code: "sr", name: "Serbian" },
  { code: "sk", name: "Slovak" },
  { code: "sl", name: "Slovenian" },
  { code: "es", name: "Spanish" },
  { code: "sw", name: "Swahili" },
  { code: "sv", name: "Swedish" },
  { code: "th", name: "Thai" },
  { code: "tr", name: "Turkish" },
  { code: "uk", name: "Ukrainian" },
  { code: "vi", name: "Vietnamese" },
];

export type LanguageName =
  | "Arabic"
  | "Bengali"
  | "Bulgarian"
  | "Chinese"
  | "Croatian"
  | "Czech"
  | "Danish"
  | "Dutch"
  | "English"
  | "Estonian"
  | "Finnish"
  | "French"
  | "German"
  | "Greek"
  | "Hebrew"
  | "Hindi"
  | "Hungarian"
  | "Indonesian"
  | "Italian"
  | "日本語"
  | "Korean"
  | "Latvian"
  | "Lithuanian"
  | "Norwegian"
  | "Polish"
  | "Portuguese"
  | "Romanian"
  | "Russian"
  | "Serbian"
  | "Slovak"
  | "Slovenian"
  | "Spanish"
  | "Swahili"
  | "Swedish"
  | "Thai"
  | "Turkish"
  | "Ukrainian"
  | "Vietnamese";

export const localeToTimezone: Record<string, string> = {
  "ar": "Asia/Riyadh",
  "bn": "Asia/Dhaka",
  "bg": "Europe/Sofia",
  "zh": "Asia/Shanghai",   // 中国語は単一扱い
  "hr": "Europe/Zagreb",
  "cs": "Europe/Prague",
  "da": "Europe/Copenhagen",
  "nl": "Europe/Amsterdam",
  "en": "America/New_York", // 英語は単一扱い
  "et": "Europe/Tallinn",
  "fi": "Europe/Helsinki",
  "fr": "Europe/Paris",
  "de": "Europe/Berlin",
  "el": "Europe/Athens",
  "he": "Asia/Jerusalem",
  "hi": "Asia/Kolkata",
  "hu": "Europe/Budapest",
  "id": "Asia/Jakarta",
  "it": "Europe/Rome",
  "ja": "Asia/Tokyo",
  "ko": "Asia/Seoul",
  "lv": "Europe/Riga",
  "lt": "Europe/Vilnius",
  "no": "Europe/Oslo",
  "pl": "Europe/Warsaw",
  "pt": "Europe/Lisbon",   // ポルトガル語は単一扱い
  "ro": "Europe/Bucharest",
  "ru": "Europe/Moscow",
  "sr": "Europe/Belgrade",
  "sk": "Europe/Bratislava",
  "sl": "Europe/Ljubljana",
  "es": "Europe/Madrid",
  "sw": "Africa/Nairobi",
  "sv": "Europe/Stockholm",
  "th": "Asia/Bangkok",
  "tr": "Europe/Istanbul",
  "uk": "Europe/Kyiv",
  "vi": "Asia/Ho_Chi_Minh",
};

export type LangMap = {
  [langCode: string]: {
    name: LanguageName;
  };
};

export type WhatDayMap = {
  [month: string]: {
    [date: string]: string[];
  };
};

/**
 * botたんがいまどのSNSにいるか。Nagi がホームで、Bluesky は出張先。
 *
 * 定期ポストは両ネットワークへ同一本文で配信されるので、そこでは設定しない（片方で嘘になる）。
 */
export type BotSurface = "nagi" | "bluesky";

export interface BotContext {
  datetime: string;
  weather: string;
  botActivity: string;
  botActivityEn: string;
  botEnergy: number;
  /** 未設定なら場所に触れない（＝サーフェス中立）。 */
  surface?: BotSurface;
  /** 会話の整合性確認に使う、古い順の直近行動。 */
  recentActivities?: {
    at: string;
    activity: string;
    activityEn: string;
  }[];
  /**
   * 短期記憶。直近数日の出来事のダイジェスト（新しい順）。
   *
   * recentActivities が「botたん自身が何をしていたか」なのに対し、こちらは
   * 「まわりで何があったか」。ベクトル検索とは無関係に常時載せる。似ている過去
   * しか出てこないRAGでは、直近の出来事の連続性がそもそも取れないため。
   */
  recentDigests?: {
    /** JST の "YYYY-MM-DD"。 */
    date: string;
    summary: string;
  }[];
  /**
   * botたん自身の直近の投稿（古い順）。定期ポスト専用。
   *
   * 定期ポストは毎回その場の材料から組み立てるので、さっき自分が何を言ったかを知らない。
   * 書き出しや話題の重複を避け、「さっき言ったけど」と続きを書けるようにするために載せる。
   */
  recentOwnPosts?: {
    at: string;
    kind: BotOwnPostKind;
    text: string;
  }[];
  /** 前夜のおやすみポストで自分が言った「明日やりたいこと」。その翌 bot 日だけ載る。定期ポスト専用。 */
  tomorrowHook?: string;
}

export type BotOwnPostKind = "morning" | "whimsical" | "goodnight" | "monologue";

export type UserInfoGemini = {
  follower: ProfileView;
  langStr?: LanguageName;
  posts?: string[];
  lastYearPosts?: string[];
  likedByFollower?: string[];
  /**
   * Nagi でユーザがbotたんの投稿に付けた直近のリアクション。
   *
   * Bluesky の like と混同して「いいね」と一般化しないよう、返信生成では
   * likedByFollower と分けて扱う。customEmojiName は参照先 Bluemoji の正規名。
   */
  receivedNagiReaction?: {
    emoji: string;
    customEmojiName?: string;
    customEmojiAlt?: string;
    /** 画像から抽出した文字・連想語。解釈の手掛かりであり意図の断定には使わない。 */
    customEmojiSearchText?: string;
    /** 前回の返信までにもらった最後のリアクションと同じ絵文字。毎回触れると定型になる。 */
    repeated?: boolean;
  };
  /** 共有の会話履歴（conv_history）。Bluesky・Nagi・お部屋をまたぐ、別の話も混ざった記憶。 */
  history?: Content[];
  /**
   * いま返信しているスレッドの、今回の投稿より前のやりとり（古い順）。会話モード専用。
   * history と重なっていてよい（conversationThread.ts が重複を除き、こちらを優先する）。
   */
  threadHistory?: Content[];
  image?: ImageRef[];
  anniversary?: Holiday[];
  followersFriend?: {
    profile: ProfileView;
    post?: string;
  }[];
  embed?: Embed;
  urlContextEnabled?: boolean;
  topWords?: string[];
  postOnMonth?: string[][];
  /**
   * 今回のポストが TriLinesAt の3行日記（その日のよかったことを3つ書く日記）なら、その各行。
   * 返信は日記を書いたこと自体を全肯定し、各行にも触れる（generateAffirmativeWord）。
   */
  trilinesDiary?: string[];
  /**
   * Nagi の返事の長さ設定（preferences の replyLength）。未指定は従来の長さ。
   * 3行日記には効かせない（日記の返事は各行に触れる形が決まっているため）。
   */
  replyLength?: 'short' | 'normal' | 'long';
  isSubscriber?: boolean;
  botContext?: BotContext;
  /**
   * 本人が Nagi の設定画面で入れた呼び名（nagi.preferred_names）。
   * 未設定なら displayName を使う。プロンプト側の拘束は NAME_RULES_* が受け持つ。
   * 解決は呼び出し元（bsky_bot_server / nagi_bot_server）で行う。
   */
  preferredName?: string | null;
  /**
   * botMemoryResearchWorker が事前に調べておいた事実（bot memory の web_research）。
   *
   * リプライの同期パスでは検索しないので、鮮度が要る話題はここに載っている分だけが
   * 根拠になる。prepareOllamaGrounding が <grounding_research> として差し込む。
   */
  researchMemory?: string | null;
  /**
   * researchMemory の元になった知識カード（見出し語つき）。
   *
   * その場調べ（liveResearch）が、申告された語のジャンルに合わないカード
   * （遊戯王の話なのに「トリシューラ＝シヴァ神の槍」など）を外すのに使う。
   * 渡さなければ researchMemory をそのまま使う。
   */
  researchCards?: { term: string; content: string }[] | null;
  /**
   * その場で調べた結果を公開の記憶（web_research）へ保存してよいか。
   *
   * 既定は保存しない。こっそりの文脈で調べた語を公開の記憶へ流さないよう、
   * 公開の文脈だと分かっている呼び出し側だけが true を渡す。
   */
  persistLiveResearch?: boolean;
  /**
   * 「この前の話」として触れてよい、その人自身の思い出。最大1件。
   *
   * 触れるかどうかは**検索側が決めている**（buildMemoryContext の selectNotableMemory）。
   * 印象度が高く、かつ今回の投稿と意味的に繋がっているときだけここに入る。
   * 無い場合はプロンプトに節ごと出ないので、生成側に条件分岐を持たせない。
   *
   * posts[1..]（背景情報として渡す過去投稿。言及禁止）とは別枠であることに注意。
   */
  notableMemory?: {
    content: string;
    occurredAt: Date;
  } | null;
  /**
   * 本人が前に「これからやる」と言っていて、期日を過ぎたこと。最大1件。
   *
   * 時間で引く（takeDueFollowUp）。notableMemory と違い今回の投稿と似ている必要はなく、
   * 取り出した時点で「聞いた」扱いになるので、同じ予定が二度載ることはない。
   */
  followUp?: {
    text: string;
    occurredAt: Date;
  } | null;
};

export interface Embed {
  profile_embed?: ProfileViewDetailed;
  text_embed?: string;
  uri_embed?: string;
  title_embed?: string;
  description_embed?: string;
  links_embed?: {
    uri: string;
    title?: string;
    description?: string;
  }[];
  image_embed?: ImageRef[];
}

export type ImageOrigin =
  | "direct"
  | "quote"
  | "link-preview"
  | "video-thumbnail";

export interface ImageRef {
  image_url: string;
  mimeType: string;
  /** Gemini に作者を誤認させないための実行時メタデータ。AT Protocol には保存しない。 */
  origin?: ImageOrigin;
}

export type GeminiResponseResult = string | {
  text: string;
  imageBlob?: BlobRef;
  external?: AppBskyEmbedExternal.External;
  embedTo?: {
    uri: string;
    cid: string;
  }
};

export type GeminiScore = {
  comment: string;
  score: number;
}

export interface ThreadInfo {
  parent?: PostRecord
  grandParent?: PostRecord
  root?: PostRecord
}

export type Holiday = {
  id: string;
  names: { ja: string; en: string };
  rule:
  | { type: "fixed"; month: number; day: number }
  | { type: "nth-weekday"; month: number; week: number; weekday: number } // weekday: 0=Sun..6=Sat
  | { type: "easter"; calendar: "western" | "orthodox" };
  regions?: string[];
}

export type NegaposiApiResponse = {
  wakati: string[][];
  average_sentiments: number[];
  nouns: string[][];
  nouns_counts: {
    noun: string;
    count: number;
    sentiment_sum: number;
  }[];
};
export interface DailyReport {
  followers: number;
  likes: number;
  reply: number;
  affirmationCount: number;
  uniqueAffirmationUserCount: number; // 当日のアファメーション人数（ユニーク）
  conversation: number;
  fortune: number;
  cheer: number;
  analysis: number;
  dj: number;
  anniversary: number;
  answer: number;
  recap: number;
  lang: Map<LanguageName, number>;
  topPost: string;
  botComment: string;
  /** おすすめ投稿がどちらのネットワークのものか。 */
  topPostNetwork: 'bsky' | 'nagi';
  bskyrate: number;
  /** クラウドLLM（Gemini）の呼び出し数。Geminiの日次上限判定に使うので混ぜないこと。 */
  rpd: number;
  rpdError: number;
  /** ローカルLLM（Ollama）の呼び出し数。課金枠を消費しないので上限判定には使わない。 */
  localRpd: number;
  localRpdError: number;
  /**
   * 自前SearXNGの検索回数。LLM呼び出しではないので rpd / localRpd と混ぜない。
   * 日本語の索引は実質 Bing 単独なので、エラー率が上流ブロックの検知手段になる。
   */
  searchRpd: number;
  searchRpdError: number;
  /** Fediverse（Misskey）での占い・性格分析の回数。Bluesky の fortune / analysis とは別。 */
  fediFortune: number;
  fediAnalysis: number;
  /** Fediverse で全肯定（定型文の返信）した回数と、その人数（ユニーク）。 */
  fediAffirmation: number;
  uniqueFediAffirmationUserCount: number;
  /** botたんのノートが Fediverse でリアクションされた回数。 */
  fediReaction: number;
  lastInitializedDate: string;
}

export interface Stats {
  followers: number;
  likes: number;
  reply: number;
  affirmationCount: number;
  conversation: number;
  fortune: number;
  cheer: number;
  analysis: number;
  dj: number;
  anniversary: number;
  answer: number;
  recap: number;
  lang: Map<LanguageName, number>;
  bskyrate: number;
  /** クラウドLLM（Gemini）の呼び出し数。Geminiの日次上限判定に使うので混ぜないこと。 */
  rpd: number;
  rpdError: number;
  /** ローカルLLM（Ollama）の呼び出し数。課金枠を消費しないので上限判定には使わない。 */
  localRpd: number;
  localRpdError: number;
  /**
   * 自前SearXNGの検索回数。LLM呼び出しではないので rpd / localRpd と混ぜない。
   * 日本語の索引は実質 Bing 単独なので、エラー率が上流ブロックの検知手段になる。
   */
  searchRpd: number;
  searchRpdError: number;
  /**
   * Fediverse（Misskey）での占い・性格分析の回数。fortune / analysis は Bluesky の数として
   * 見せているので混ぜない。bot-tan.com のダッシュボードの Fediverse 欄に出す。
   */
  fediFortune: number;
  fediAnalysis: number;
  fediAffirmation: number;
  fediReaction: number;
}
export type Status = 'WakeUp' | 'Study' | 'FreeTime' | 'Relax' | 'Sleep';
