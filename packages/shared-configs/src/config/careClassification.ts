import type { AiFeatureKey } from "./aiRoutes.js";

/**
 * 機能キーごとの、つらい話への配慮（bot_brain の careRules.ts / careGuard.ts）の要否。
 *
 * #365 の事故は、配慮ルールが1つの経路にだけあり、ほかに無いことへ誰も気づけなかったのが原因
 * だった。`Record<AiFeatureKey, …>` なので、AI_FEATURES にキーを足してここに書かないと型検査で落ちる。
 *
 * - `required`: 利用者の言葉を受けて返す、または利用者の投稿を材料に本人のことを書く。
 *   正本のルールをプロンプトに入れ、生成後ガードを通す。
 * - `partial`: 人が読む文章だが目的が違い、その経路に合った配慮（除外・寄り添いなど）を別に持つ。
 * - `exempt`: 本人に向けた文章を書かない、または利用者の投稿を材料にしない。
 *
 * 1つのキーを複数の用途で使うことがあるので、キーだけでは足りない。実際に生成しているファイルとの
 * 対応は `packages/bot_brain/test/careRouteInventory.test.ts` が照合する。
 */
export type CareRequirement = "required" | "partial" | "exempt";

export type CareClassification = { care: CareRequirement; reason: string };

const required = (reason: string): CareClassification => ({ care: "required", reason });
const partial = (reason: string): CareClassification => ({ care: "partial", reason });
const exempt = (reason: string): CareClassification => ({ care: "exempt", reason });

export const CARE_CLASSIFICATION: Record<AiFeatureKey, CareClassification> = {
  // ── 利用者の言葉を受けて返す ──
  BSKY_AFFIRMATIVE_REPLY: required("全肯定の返信"),
  BSKY_CONVERSATION: required("会話モードの返信"),
  BSKY_QUESTIONS_ANSWER: required("朝の質問への返信"),
  BSKY_WHIMSICAL_REPLY: required("定期ポストへの返信"),
  NAGI_REPLY_ATTEMPT_EARLY: required("Nagi の返信（全肯定・会話と同じ生成関数）"),
  NAGI_REPLY_ATTEMPT_MID: required("Nagi の返信（全肯定・会話と同じ生成関数）"),
  NAGI_REPLY_ATTEMPT_LATE: required("Nagi の返信（全肯定・会話と同じ生成関数）"),
  OLLAMA_PREDEFINED_AFFIRMATION: partial("定型文から選ぶだけ。死・喪失・強い悪態には静かな文面だけ、笑いの文面は相手が笑っているときだけ（#464）。negative の文面に回復の約束を置かない（テストで固定）"),

  // ── 利用者の投稿を材料に、本人のことを書く ──
  COMMON_USER_DIARY: required("ユーザー日記"),
  NAGI_HOME_DIGEST_SUMMARY: required("おるすばんbotたんの1文。フォローしている人の投稿を材料に、その人のことを書く"),
  COMMON_DIARY_ATTEMPT_EARLY: required("ユーザー日記の再試行"),
  COMMON_DIARY_ATTEMPT_MID: required("ユーザー日記の再試行"),
  COMMON_DIARY_ATTEMPT_LATE: required("ユーザー日記の再試行"),
  BSKY_ANALYZE: required("性格分析の本文と称号"),
  NAGI_ANALYSIS: required("性格分析と名刺"),
  NAGI_WRAPPED_REVIEW: required("ふりかえりの総評"),
  NAGI_CHRONICLE_MONTH: required("自分年表の節目の見出し"),
  BSKY_ANNIVERSARY: required("記念日。1年前と直近の投稿が材料"),
  BSKY_OMIKUJI: required("元旦のおみくじ。1年前の投稿が材料"),
  BSKY_RECAP: required("1年のまとめ"),
  BSKY_CHEER_SUBJECT: required("応援（拡散）するかどうかの判定"),
  BSKY_CHEER_RESULT: required("応援。投稿を紹介して広める"),
  BSKY_ROOM_WELCOME: required("お部屋の歓迎。直近の投稿が材料"),
  NAGI_ZENKATSU: required("ゼンカツの総評。本人の答えが材料"),
  BIORHYTHM_GOOD_NIGHT: required("おやすみ。その日の投稿を名前付きで紹介する"),
  COMMON_MOOD_SONG_LOCAL: required("ラジオの紹介文。同じキーの選曲とタグ付けは文章を書かない"),
  BSKY_RECOMMENDED_SONG: required("DJ の曲紹介"),
  BIORHYTHM_WHIMSICAL_POST_PLAN: required("気まぐれポストの企画。フォロワーの返信と記憶が材料"),
  BIORHYTHM_WHIMSICAL_POST_WRITE: required("気まぐれポストの執筆。フォロワーの返信と記憶が材料"),

  // ── 目的に合った配慮を別に持つ ──
  NAGI_WRAPPED_BUZZWORD: partial("流行語大賞。センシティブな話題を選ばない指示がある"),
  NAGI_ADVENT_PICK: partial("アドカレの紹介。センシティブな投稿を選ばない指示がある"),
  NAGI_ADVENT_PRESENT: partial("アドカレのプレゼント。センシティブな話題を避ける指示がある"),
  OLLAMA_POST_ASSIST: partial("投稿アシストと3行日記アシスト。本人が書くのを助ける場で、寄り添いを優先する指示がある"),
  NAGI_ZENKATSU_AWARD: partial("ナギカツ部長の選出。お題は架空の場面で、本人の打ち明け話を材料にしない"),
  NAGI_WELCOME: partial("初投稿への歓迎。返信に続くお礼のひと言で、投稿の中身に触れない指示がある"),
  BIORHYTHM_STATUS: partial("botたん自身の様子。フォロワーの未読返信も材料なので、つらい話を渡す前に除く"),

  // ── 本人に向けた文章を書かない、または利用者の投稿を材料にしない ──
  BSKY_FORTUNE: exempt("占い。利用者の投稿を材料にしない"),
  NAGI_CARD_COMMENT: exempt("カードのひとこと。利用者の投稿を材料にしない"),
  NAGI_OMIKUJI: exempt("初凪のおみくじ。利用者の情報を渡さない"),
  BSKY_BOT_DIARY: exempt("botたん自身の日記"),
  BIORHYTHM_DAILY_PLAN: exempt("botたん自身の予定"),
  BIORHYTHM_MONOLOGUE: exempt("botたん自身のひとりごと"),
  BIORHYTHM_QUESTION: exempt("全員への質問。利用者の投稿を材料にしない"),
  BIORHYTHM_SEASONAL_WORKS: exempt("今期の作品の一覧"),
  BIORHYTHM_SPRITE_SCENE: exempt("ドット絵の描写"),
  BIORHYTHM_MEMORY_IMPRESSIONS: exempt("作品名と印象語の抽出"),
  BIORHYTHM_MEMORY_DIGEST: exempt("botたん自身の記憶の要約。そのまま投稿しない"),
  BIORHYTHM_TTS_PRONUNCIATIONS: exempt("読みがなの生成"),
  BSKY_IMAGE_PROMPT: exempt("画像生成のタグ"),
  BSKY_IMAGE_INSPECT: exempt("画像の検査"),
  BSKY_DRAWING_REQUEST: exempt("お絵描きの依頼の判定"),
  NAGI_DRAWING_GIFT: exempt("贈る絵の判定と場面。文章を書かない"),
  NAGI_CHRONICLE_NEWS: exempt("世の中の出来事の選出"),
  NAGI_POST_MOOD: exempt("気分の採点"),
  NAGI_AUTO_REACTION: exempt("絵文字の選択"),
  NAGI_MONOLOGUE_EMOJI: exempt("botたん自身のひとりごとへの絵文字の差し込み。本文は変えない"),
  NAGI_EMOJI_CAPTION: exempt("絵文字の読み取り"),
  NAGI_HOME_DIGEST_IMAGE: exempt("画像の種類の判定。答えは種類だけで文章を書かない"),
  NAGI_EMOJI_EXPLAIN: exempt("絵文字の解説。利用者の投稿を材料にしない"),
  NEWS_POSITIVE_GATE: exempt("ニュースの判定"),
  NEWS_POSITIVE_COMMENT: exempt("ニュースへのコメント。利用者の投稿を材料にしない"),
  GROUNDING_RESEARCH: exempt("検索結果の要約"),
  OLLAMA_FEATURE_INTENT: exempt("呼びたい機能の判定"),
  OLLAMA_NEWS_PRESCREEN: exempt("ニュースの下見"),
  OLLAMA_ACTOR_THEMES: exempt("関心テーマの抽出"),
  OLLAMA_NEWS_THEME_MATCH: exempt("ニュースと関心の突合"),
  OLLAMA_NEWS_INTEREST_TOPICS: exempt("ニュースジャンルへの一般化"),
  OLLAMA_EMBED: exempt("検索用の埋め込み"),
  OLLAMA_QUERY_EXPANSION: exempt("検索語の展開"),
  OLLAMA_TRANSLATION: exempt("本人の文章の翻訳。言い換えない"),
  OLLAMA_BOT_TRANSLATION: exempt("botたんの投稿の翻訳。言い換えない"),
};
