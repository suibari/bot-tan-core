/**
 * 「どの機能にどのモデル / ServiceTier を充てるか」の唯一の一覧表。
 *
 * 機能側のコードにはモデル名を書かない。各AI呼び出しは自分の機能キー（AiFeatureKey）を
 * 名乗るだけで、実際のモデルと ServiceTier はこのファイルが決める。
 * モデルを変えたいときに触るのは、
 *   - このファイルの AI_FEATURES の1行、または
 *   - 環境変数 AI_ROUTE_<機能キー>（例: AI_ROUTE_BSKY_CONVERSATION=flash-standard）
 * のどちらかだけ。conversation.ts などの機能コードは一切いじらない。
 *
 * 【重要】このファイルは module scope で process.env を読んではいけない。
 * 各アプリの dotenv.config() はモジュール本体で走る = ESM では全 import 評価の「後」。
 * トップレベルで env を読むと .env の上書きが黙って無視される。
 * そのため解決は resolveAiRoute() の初回呼び出し時に行い、メモ化する。
 */

// ---------------------------------------------------------------------------
// 層1: モデル別名 → 実モデルID
// 実際のモデル名が登場するのはこの表だけ。
// ---------------------------------------------------------------------------

export type ModelAliasName =
  | "gemini-lite"
  | "gemini-flash"
  | "gemini-35-lite"
  | "gemini-36-flash"
  | "gemini-image"
  | "ollama-chat"
  | "ollama-embed"
  | "ollama-translate"
  | "ollama-bot-translate";

export type AiTextProvider = "ollama" | "gemini";

/**
 * ローカル生成の既定モデル。
 *
 * **同じ Ollama を bot-tan-youtuber（ARDY）と共用している。あちらの LOCAL_LLM_MODEL と
 * 必ず揃えること。** ずらすと 2 つの runner が立ち、16GB の VRAM に収まらないまま
 * モデルが交互に読み直される（2026-09-02 の実測で load_tensors が1時間に114回）。
 *
 * 2026-09-05 に 26B-A4B の IQ3_S からここへ移した。26B は MoE でアクティブ 4B、
 * さらに 3bit まで削っていたため、口調は保てても投稿の主体と時制を取り違えていた
 * （「子供がつけた名前」を本人の手柄にする／「終わらせたら」を「クリアおめでとう」）。
 * 読み取り評価 12ケース×10回では誤読が 4/120 → 2/120 に半減し、VRAM も
 * 11.82GB → 7.44GB へ減った。生成速度は 140 → 83 tok/s と落ちる。
 * 測り直すときは `pnpm reading:evaluate`（scripts/fixtures/readingComprehensionCases.json）。
 */
export const DEFAULT_OLLAMA_TEXT_MODEL =
  "hf.co/unsloth/gemma-4-12B-it-qat-GGUF:UD-Q4_K_XL";

/** `OLLAMA_TEXT_CONTEXT_LENGTH` 未設定時の既定。サーバの OLLAMA_CONTEXT_LENGTH と同値。 */
export const DEFAULT_OLLAMA_TEXT_CONTEXT_LENGTH = 32_768;

let contextLengthCache: number | undefined;

/**
 * プロンプト予算の計算に使う num_ctx。**サーバ側 `OLLAMA_CONTEXT_LENGTH` のミラーであって、
 * リクエストに載せる値ではない。**
 *
 * ## この値を Ollama へ送ってはいけない
 *
 * Ollama は num_ctx が違うと同じモデルでも runner を作り直す。以前は全クライアントが
 * この値を明示送信し、systemd の override・本ファイル・bot-tan-youtuber の
 * `common/llm.py` の3箇所を人手で 32768 に揃えていた。1箇所ずれるだけで、リプライ生成と
 * 分類・翻訳が交互に来るたびに26Bモデルが5〜8秒かけてリロードされる
 * （2026-09-02 の実測: `load_tensors` が1時間に114回、%iowait 36%）。
 *
 * いまは **クライアントから num_ctx を送らない**。サーバの `OLLAMA_CONTEXT_LENGTH` が
 * 唯一の源で、送らないクライアントは全員そこに乗る。揃え忘れが構造的に起きなくなった。
 * 実効値のズレは healthMonitor が `/api/ps` の `context_length` と突き合わせて WARN を出す。
 *
 * ## それでもこの関数が要る理由
 *
 * Ollama は **num_predict を考慮せず**プロンプトを num_ctx まで詰める。出力枠は
 * ollamaBudget.ts が先に取り置く必要があり、そのために「サーバがいくつで動いているか」を
 * 知らないといけない。ここが実際より大きいと出力枠が足りず、リプライが**空文字**になる
 * （エラーにならないので気付けない）。
 *
 * 定数ではなく関数なのは、env をモジュール評価時に読むと `dotenv.config()` より先に
 * 走ってしまうため（アプリの index.ts は ESM の import 解決後に dotenv を呼ぶ）。
 *
 * ホスト側の VRAM が足りなくなったら、**まず systemd の `OLLAMA_CONTEXT_LENGTH` を下げ、
 * それから** `OLLAMA_TEXT_CONTEXT_LENGTH` を同じ値に合わせること。順序を逆にすると
 * 予算計算だけが小さくなり、プロンプトが無駄に切り詰められる。
 */
export function ollamaTextContextLength(): number {
  if (contextLengthCache !== undefined) return contextLengthCache;
  const raw = process.env.OLLAMA_TEXT_CONTEXT_LENGTH?.trim();
  const parsed = raw ? Number(raw) : NaN;
  if (raw && (!Number.isFinite(parsed) || parsed < 4_096)) {
    console.warn(
      `[WARN][AI_ROUTE] OLLAMA_TEXT_CONTEXT_LENGTH="${raw}" は無効。既定の ${DEFAULT_OLLAMA_TEXT_CONTEXT_LENGTH} を使う。`,
    );
  }
  contextLengthCache =
    raw && Number.isFinite(parsed) && parsed >= 4_096
      ? Math.floor(parsed)
      : DEFAULT_OLLAMA_TEXT_CONTEXT_LENGTH;
  return contextLengthCache;
}

/**
 * OLLAMA_BASE_URL（OpenAI互換なので末尾に /v1 が付く）から、Ollamaネイティブの
 * ルートURLを作る。
 *
 * テキスト生成は必ずネイティブ `/api/chat` を使うこと。OpenAI互換の
 * `/v1/chat/completions` では `num_ctx` を指定する方法がなく（`options` は黙って
 * 無視される）、context が 4096 に落ちたrunnerが別途ロードされてしまう。
 * 埋め込みと死活監視は /v1 のままでよい（num_ctx が要らず、モデルも別）。
 */
export function ollamaNativeUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

type ModelAliasSpec = {
  /** このモデル別名を差し替える環境変数名 */
  env: string;
  /** env 未設定時の既定。呼び出し時に評価される（module scope で env を読まないため） */
  fallback: () => string;
};

const MODEL_ALIAS_SPECS: Record<ModelAliasName, ModelAliasSpec> = {
  "gemini-lite": { env: "MODEL_GEMINI_LITE", fallback: () => "gemini-2.5-flash-lite" },
  "gemini-flash": { env: "MODEL_GEMINI_FLASH", fallback: () => "gemini-2.5-flash" },
  "gemini-35-lite": { env: "MODEL_GEMINI_35_LITE", fallback: () => "gemini-3.5-flash-lite" },
  "gemini-36-flash": { env: "MODEL_GEMINI_36_FLASH", fallback: () => "gemini-3.6-flash" },
  "gemini-image": { env: "MODEL_GEMINI_IMAGE", fallback: () => "gemini-2.5-flash-image-preview" },
  "ollama-chat": { env: "OLLAMA_MODEL", fallback: () => DEFAULT_OLLAMA_TEXT_MODEL },
  "ollama-embed": { env: "OLLAMA_EMBED_MODEL", fallback: () => "snowflake-arctic-embed2" },
  "ollama-translate": {
    env: "OLLAMA_TRANSLATION_MODEL",
    fallback: () => process.env.OLLAMA_MODEL?.trim() || DEFAULT_OLLAMA_TEXT_MODEL,
  },
  // botたん翻訳は「専用env → 汎用OLLAMA_MODEL → 既定」の三段フォールバックを維持する
  "ollama-bot-translate": {
    env: "OLLAMA_BOT_TRANSLATION_MODEL",
    fallback: () => process.env.OLLAMA_MODEL?.trim() || DEFAULT_OLLAMA_TEXT_MODEL,
  },
};

// ---------------------------------------------------------------------------
// 層2: ルート = モデル別名 × ServiceTier
// ---------------------------------------------------------------------------

export type AiProvider = "gemini" | "ollama";

/**
 * "auto" は「serviceTier を送らない（Google 既定に任せる）」の意味。
 * 現状 serviceTier を設定していない呼び出しを挙動そのままで移行するために必要。
 */
export type AiTier = "flex" | "standard" | "auto";

export type AiRouteName =
  | "lite-flex"
  | "lite-standard"
  | "lite-auto"
  | "flash-flex"
  | "flash-standard"
  | "flash-auto"
  | "35-lite-flex"
  | "35-lite-standard"
  | "36-flash-flex"
  | "36-flash-standard"
  | "ollama-chat"
  | "ollama-embed"
  | "ollama-translate"
  | "ollama-bot-translate";

type AiRouteSpec = { provider: AiProvider; alias: ModelAliasName; tier: AiTier };

export const AI_ROUTES = {
  "lite-flex": { provider: "gemini", alias: "gemini-lite", tier: "flex" },
  "lite-standard": { provider: "gemini", alias: "gemini-lite", tier: "standard" },
  "lite-auto": { provider: "gemini", alias: "gemini-lite", tier: "auto" },
  "flash-flex": { provider: "gemini", alias: "gemini-flash", tier: "flex" },
  "flash-standard": { provider: "gemini", alias: "gemini-flash", tier: "standard" },
  "flash-auto": { provider: "gemini", alias: "gemini-flash", tier: "auto" },
  "35-lite-flex": { provider: "gemini", alias: "gemini-35-lite", tier: "flex" },
  "35-lite-standard": { provider: "gemini", alias: "gemini-35-lite", tier: "standard" },
  "36-flash-flex": { provider: "gemini", alias: "gemini-36-flash", tier: "flex" },
  "36-flash-standard": { provider: "gemini", alias: "gemini-36-flash", tier: "standard" },
  // Ollama はローカル実行なので ServiceTier の概念がない
  "ollama-chat": { provider: "ollama", alias: "ollama-chat", tier: "auto" },
  "ollama-embed": { provider: "ollama", alias: "ollama-embed", tier: "auto" },
  "ollama-translate": { provider: "ollama", alias: "ollama-translate", tier: "auto" },
  "ollama-bot-translate": { provider: "ollama", alias: "ollama-bot-translate", tier: "auto" },
} as const satisfies Record<AiRouteName, AiRouteSpec>;

export const AI_ROUTE_NAMES = Object.keys(AI_ROUTES) as AiRouteName[];

// ---------------------------------------------------------------------------
// 層3: 機能 → ルート  ★これが一覧表の本体★
//
// 上書き:  AI_ROUTE_<キー名>=<ルート名>   例) AI_ROUTE_BSKY_CONVERSATION=flash-standard
// 各既定値は「リファクタ前の実効挙動」をそのまま写したもの。
// ---------------------------------------------------------------------------

export const AI_FEATURES = {
  // ══════ 共通（Bluesky botたん と Nagi の両方に効く） ═══════════════
  // ここを変えると両方のbotに効く。片方だけ変えたいなら機能キーの分割が必要。
  // ユーザ日記の本文。実運用の呼び出し（generateUserDiaryResilient）は必ず下の
  // COMMON_DIARY_ATTEMPT_* を requestOptions で明示上書きするので、このキーが効くのは
  // ラダーを通さず generateUserDiary を直接呼んだときだけ。
  COMMON_USER_DIARY: "35-lite-flex", // ユーザ日記 本文（bsky DiaryFeature + NagiDiaryFeature）
  // 日記の再試行ラダー。1日1回しか機会が無いので、詰まったら段を上げて必ず書き切る。
  // 品質比較後は3.5 Flash-Liteに固定し、tierだけを上げる。
  COMMON_DIARY_ATTEMPT_EARLY: "35-lite-flex", // 日記 1〜2回目
  COMMON_DIARY_ATTEMPT_MID: "35-lite-standard", // 日記 3〜4回目
  COMMON_DIARY_ATTEMPT_LATE: "35-lite-standard", // 日記 5回目以降
  // DJ・ラジオの選曲解析・安全確認・紹介文と、実績プールのタグ付け。外部知識はカタログAPIから得るため必ずローカル。
  COMMON_MOOD_SONG_LOCAL: "ollama-chat",

  // ══════ Bluesky 全肯定botたん（bsky_bot_server のみ） ══════════════
  //
  // 肯定返信と会話の実装（generateAffirmativeWord / conversation）は Nagi からも呼ばれるが、
  // Nagi は必ず requestOptions で model/serviceTier を明示上書きする（再試行ラダー）。
  // つまり下の2キーが実際に効くのは Bluesky 側だけ。
  // Nagi 側を変えたいときは NAGI_REPLY_ATTEMPT_{EARLY,MID,LATE} を触ること。
  BSKY_AFFIRMATIVE_REPLY: "lite-standard", // 通常AIリプライ（スコア付き）
  BSKY_CONVERSATION: "lite-standard", // 会話モード（chats.create）
  BSKY_ANALYZE: "lite-flex", // botたん分析
  BSKY_FORTUNE: "lite-flex", // 占い
  BSKY_BOT_DIARY: "lite-flex", // botたん自身の日記（Leaflet/Zenn 投稿）
  BSKY_QUESTIONS_ANSWER: "lite-flex", // 質問への回答
  BSKY_RECOMMENDED_SONG: "lite-flex", // おすすめソング（DJ機能）
  BSKY_WHIMSICAL_REPLY: "lite-flex", // 気まぐれ投稿へのリプライ
  BSKY_CHEER_SUBJECT: "lite-flex", // 応援対象かどうかの判定
  BSKY_CHEER_RESULT: "lite-flex", // 応援メッセージ
  BSKY_OMIKUJI: "lite-flex", // おみくじ
  BSKY_ANNIVERSARY: "lite-flex", // 記念日
  BSKY_RECAP: "lite-flex", // 1年のまとめ
  BSKY_ROOM_WELCOME: "lite-flex", // お部屋招待のお出迎えメッセージ
  // 画像生成用: 日本語の情景文 → booru タグ。**必ずローカルで回す。**
  // 拡散モデルの CLIP は日本語をほぼ読まないので変換層が要るが、これは抽出作業で
  // Gemini を使う理由が無く、しかも1日1回しか走らない。
  // 画像そのもののルーティングは AI_IMAGE_FEATURES 側（この表はテキスト専用）。
  BSKY_IMAGE_PROMPT: "ollama-chat",
  // 画像生成の出口検査: 描けた絵に腕の左右逆・本数違いなどの破綻が無いかを見る（inspectImage.ts）。
  // 画像生成と同じく1枚ごとに1〜2回しか走らない。生成した絵を外へ出す理由が無いのでローカル。
  BSKY_IMAGE_INSPECT: "ollama-chat",
  // お絵描き機能: botたんに絵を頼んでいるか・何を描くかの判定（Nagi の依頼もこのキー）。
  // キーワードで足切りした投稿にしか走らず、返信本文も生成しない抽出作業なのでローカルで回す。
  BSKY_DRAWING_REQUEST: "ollama-chat",

  // ══════ biorhythm_server（定期ポスト生成） ═════════════════════════
  // 今期の話題作リスト（grounding）。日次予定表を作るときだけ呼び、さらに7日キャッシュするので実質週1回。
  BIORHYTHM_SEASONAL_WORKS: "flash-flex",
  BIORHYTHM_MEMORY_IMPRESSIONS: "lite-flex", // 公開会話から作品名・印象語を非同期抽出
  BIORHYTHM_MEMORY_DIGEST: "lite-flex", // 短期記憶: 前日の出来事を1日1回まとめる
  BIORHYTHM_TTS_PRONUNCIATIONS: "lite-flex", // 作品名・固有名詞の発話用かなを非同期生成
  // 今日の予定表。1日1回しか撃たず、落ちると丸1日プラン無しで走ることになるので
  // NAGI_ANALYSIS と同じ理由で standard に置く（flex は 503 を踏みやすい）。
  BIORHYTHM_DAILY_PLAN: "flash-standard",
  // botたんの現在状況（三人称の描写文）。1日24〜48回と呼び出しが多いが、今日の予定表が
  // 「何を・誰と・何分」を決めているので、ここに残るのは決まった予定を情景に起こす作業だけ。
  // systemInstruction も BOT_SCENE_BRIEF_JA（約1,000字）に絞ってあるので lite で足りる。
  BIORHYTHM_STATUS: "lite-flex",
  // Nagi の「いまのbotたん」のドット絵: mood から見えている動作・小物・服を英文で起こす（moodSprite.ts）。
  // mood の更新ごと（1日約30回、Sleep は呼ばない）に走る抽出作業で、描くのも GPU 機なのでローカル。
  BIORHYTHM_SPRITE_SCENE: "ollama-chat",
  BIORHYTHM_GOOD_NIGHT: "flash-flex", // おやすみポスト
  BIORHYTHM_QUESTION: "flash-flex", // 質問生成
  BIORHYTHM_WHIMSICAL_POST_PLAN: "flash-flex", // 気まぐれ投稿: 企画フェーズ（function calling）
  BIORHYTHM_WHIMSICAL_POST_WRITE: "flash-flex", // 気まぐれ投稿: 執筆フェーズ（構造化JSON）
  // Nagi 専用のひとりごと。1日4〜8件の短文で、材料は botたんの「いま」だけ（外部の文章を
  // 読まない）。件数のわりに1件が軽く、外へ出す理由も無いのでローカルで回す。
  BIORHYTHM_MONOLOGUE: "ollama-chat",

  // ══════ Nagi ═══════════════════════════════════════════════════════
  // ユーザーが画面上で待つ通常リプライ。Flex の混雑時に約10分滞留し、直列ワーカーの
  // 後続ジョブまで塞いだ実績があるため、初回から Standard で応答時間を優先する。
  NAGI_REPLY_ATTEMPT_EARLY: "lite-standard", // リプライ 1〜2回目
  NAGI_REPLY_ATTEMPT_MID: "lite-standard", // リプライ 3〜4回目
  NAGI_REPLY_ATTEMPT_LATE: "flash-standard", // リプライ 5回目以降 + 会話は初回から
  // 自動アクター分析（名刺）。発火は「初回登録 + Nagi投稿10件 + 100件ごと」と頻度が低く、
  // 失敗すると名刺が出ないまま次の機会まで待つことになるので、flex ではなく standard に置く。
  // flex は割引と引き換えのベストエフォート枠で 503(UNAVAILABLE) を踏みやすい。
  NAGI_ANALYSIS: "lite-standard", // 自動アクター分析
  NAGI_CARD_COMMENT: "lite-standard", // カードのbotたんコメント
  // ゼンカツ！の総評。カードコメントと同じく、ユーザーは提出直後に結果を見ながら
  // 待っているので FLEX にしない。呼び出しは1人1日1回なので総量は誤差。
  NAGI_ZENKATSU: "lite-standard",
  // 前日ぶんの「今日のナギカツ部長」を1日1回選ぶ。候補はサーバが数件へ絞ってから渡す。
  NAGI_ZENKATSU_AWARD: "lite-standard",
  // アドベントカレンダー（12/1〜25）のカードを1日1回選ぶ。候補はサーバが数件へ絞って渡す。
  // 部長賞と同じく、落ちるとその日の枠が空くので standard。読むのは公開ポストだけ。
  NAGI_ADVENT_PICK: "lite-standard",
  // アドカレ25日のプレゼントカードの個別の文面。12/24 23:00 からの取り込みに続けて、
  // 公開投稿のある対象者1人につき1〜3回。読むのは本人の公開ポストだけ。
  NAGI_ADVENT_PRESENT: "lite-standard",
  // お絵描きの贈り物: 投稿者の気持ちが大きく動いているかの判定と、贈る絵の場面。
  // 返信とは別の直列キューで回す（nagiDrawing.ts）。今日まだ描いていない人の
  // トップレベル投稿にしか走らない。
  NAGI_DRAWING_GIFT: "ollama-chat",
  // 自分年表の月次ロールアップ。前月ぶんの日記をまとめて読み、「大きな出来事」と
  // 「そのころ世の中では」を選ぶ。**必ずローカルで回す。**
  // 理由は GROUNDING_RESEARCH と同じで、本人しか読まない私的な日記を過去数か月ぶん
  // まとめて**もう一度、大量に**外へ出す処理だから（日記本文の初回生成とは性質が違う）。
  // バックフィルでは全ユーザー × 全月ぶん走るので、総量から見ても自前が妥当。
  NAGI_CHRONICLE_MONTH: "ollama-chat",
  // 年表の「そのころ世の中では」。**月ごとに全体で1回**だけ走る（人数には比例しない）。
  NAGI_CHRONICLE_NEWS: "ollama-chat",
  // ふりかえりの botたんの総評。本人の1年ぶんの公開投稿をまとめて読むので、年表と同じく
  // **必ずローカルで回す。** 12/26 に全員ぶんが積まれるが、待っている人はいない（ワーカーで順に）。
  NAGI_WRAPPED_REVIEW: "ollama-chat",
  // ふりかえりの全肯定流行語大賞の選考と一言。総評と同じく本人の1年ぶんの公開投稿の抜粋を
  // 読むので**必ずローカルで回す。** 1人1年に選考1回＋一言3回まで。
  NAGI_WRAPPED_BUZZWORD: "ollama-chat",
  // 初凪のおみくじの解説。利用者の情報は渡さない（タイトルと3項目だけ）。
  // 引いた本人が紙を開いて待っているので standard。1人1年1回。
  NAGI_OMIKUJI: "lite-standard",
  // 日記の感情グラフ用に、投稿1件ずつの気分を -5〜+5 で採点する。**必ずローカルで回す。**
  // 全投稿に走り（過去分のバックフィルも同じワーカーが兼ねる）、本人しか見ない値なので外へ出す理由が無い。
  NAGI_POST_MOOD: "ollama-chat",
  // botたんの「最初の1件」リアクションの絵文字選び。候補から1つ選ぶだけの分類作業で、
  // 投稿後1〜6時間の未反応投稿にしか走らない。**必ずローカルで回す。**
  NAGI_AUTO_REACTION: "ollama-chat",
  // botたんの短文のひとりごとに入れるカスタム絵文字選び（#433）。意味検索で出した候補から
  // 0〜5個選んで本文へ差し込むだけ。ひとりごと1本につき1回。**ローカルで回す**（候補選びは分類作業）。
  NAGI_MONOLOGUE_EMOJI: "ollama-chat",
  // カスタム絵文字の画像から、描かれた文字と連想語を読み取る（絵文字の意味検索の材料）。
  // 絵文字1件につき1回（画像が差し替わったときだけ再実行）。**必ずローカルで回す。**
  NAGI_EMOJI_CAPTION: "ollama-chat",
  // おるすばんbotたん（#423）で、画像付きの投稿が創作物かどうかを見る。本文に創作の手がかりがある
  // 画像付き投稿だけに、要約を作るときに1枚ずつ走る。答えは画像の種類だけ。他人の投稿の画像なので
  // **必ずローカルで回す。**
  NAGI_HOME_DIGEST_IMAGE: "ollama-chat",
  // おるすばんbotたん（#423）の1件ごとの1文（「昨日の夜、〇〇さんが〜って言ってたよ！」）と、その固有名詞の抜き出し・
  // 根拠の照合。要約を作るときに選ばれた件だけ（最大5件、1件につき最大5回）。他人の投稿なので**必ずローカルで回す。**
  NAGI_HOME_DIGEST_SUMMARY: "ollama-chat",
  // カスタム絵文字の解説（botたんのひとこと、日英）。判定が allow の絵文字1件につき1回
  // （画像が差し替わったときだけ再実行）。読むのは公開の絵文字だけだが、全件のバックフィルを
  // 外へ出す理由も無いので**ローカルで回す。**（nagi_client #480）
  NAGI_EMOJI_EXPLAIN: "ollama-chat",
  // Nagi への初投稿に、返信のあとへ足すようこそのひと言。1人につき一生に1回しか走らない。
  // 返信と同じ直列ワーカーで待つ短文なので、返信と同じローカルで回す。
  NAGI_WELCOME: "ollama-chat",

  // ══════ ニュース ═══════════════════════════════════════════════════
  NEWS_POSITIVE_GATE: "lite-flex", // ポジニュース判定（構造化JSON）
  NEWS_POSITIVE_COMMENT: "lite-flex", // ポジニュースのbotたんコメント

  // 検索・URL調査だけの経路。人格や最終文面は生成しない。Grounding に Gemini は使わない
  // （利用者が第三者AIサービスの規約に同意する関係を作らないため。docs/ai-routes.md 参照）。
  GROUNDING_RESEARCH: "ollama-chat", // SearXNGで集めた素材の要約（自前ホスト）

  // ══════ ローカル Ollama（ServiceTier なし） ════════════════════════
  OLLAMA_PREDEFINED_AFFIRMATION: "ollama-chat", // 定型文リプライの分類/LLM選択
  OLLAMA_FEATURE_INTENT: "ollama-chat", // 投稿が呼んでいる機能（占い・日記など）の判定
  OLLAMA_NEWS_PRESCREEN: "ollama-chat", // ニュースの事前スクリーニング
  OLLAMA_ACTOR_THEMES: "ollama-chat", // 投稿から関心テーマを抽出（動的枠の理由づけ）
  OLLAMA_NEWS_THEME_MATCH: "ollama-chat", // 関心テーマとニュース見出しの突合
  OLLAMA_NEWS_INTEREST_TOPICS: "ollama-chat", // 記憶した固有名を広いニュースジャンルへ一般化
  OLLAMA_EMBED: "ollama-embed", // 埋め込み（投稿/ユーザ/チャンネル/ニュース）
  OLLAMA_QUERY_EXPANSION: "ollama-chat", // 検索クエリの別名展開（略称→正式名称）
  OLLAMA_TRANSLATION: "ollama-translate", // 投稿の一般翻訳
  OLLAMA_BOT_TRANSLATION: "ollama-bot-translate", // botたん投稿のペルソナ翻訳
  OLLAMA_POST_ASSIST: "ollama-chat", // Nagi ポストおたすけ（書きかけへの声かけ）
} as const satisfies Record<string, AiRouteName>;

export type AiFeatureKey = keyof typeof AI_FEATURES;

export const AI_FEATURE_KEYS = Object.keys(AI_FEATURES) as AiFeatureKey[];

// ---------------------------------------------------------------------------
// リゾルバ（遅延解決 + メモ化）
// ---------------------------------------------------------------------------

export type ResolvedAiRoute = {
  feature: AiFeatureKey;
  route: AiRouteName;
  provider: AiProvider;
  model: string;
  /** undefined = serviceTier を送らない（ルートが "auto" のとき） */
  serviceTier?: "flex" | "standard";
  /** 既定値か env 上書きか、env が不正／本番で未知の機能キーからフォールバックしたか */
  source: "default" | "env" | "env-invalid" | "unknown-feature";
};

/**
 * 本番で機能キーやルート定義を引けなかったときの最終フォールバック。
 * 開発・テストでは未知の機能キーを実装バグとして即座に検出する。
 */
const FALLBACK_ROUTE: AiRouteName = "lite-flex";

let cache: Map<AiFeatureKey, ResolvedAiRoute> | undefined;

function isAiRouteName(value: string): value is AiRouteName {
  return Object.prototype.hasOwnProperty.call(AI_ROUTES, value);
}

/**
 * テキスト生成の全体スイッチ。未設定時は Ollama を使い、`gemini` を明示すると
 * AI_FEATURES に残してある従来の Gemini モデル/tier 割り当てへ一括で戻る。
 * 画像生成と埋め込みは互換性がないため、このスイッチの対象外。
 */
export function aiTextProvider(): AiTextProvider {
  const value = process.env.AI_TEXT_PROVIDER?.trim().toLowerCase();
  if (!value || value === "ollama") return "ollama";
  if (value === "gemini") return "gemini";
  console.warn(
    `[WARN][AI_ROUTE] AI_TEXT_PROVIDER="${value}" は無効。既定の "ollama" を使う。`,
  );
  return "ollama";
}

/**
 * `off` なら検索を完全に止める。未設定時は自宅ホストの SearXNG を使う。
 *
 * 止めた場合、バッチの実在確認（required / preferred）は「調べられなかった」ノートを
 * 受け取り、リプライは元から同期検索しないので非同期リサーチだけが止まる。
 */
export function isAiGroundingEnabled(): boolean {
  const value = process.env.AI_GROUNDING_PROVIDER?.trim().toLowerCase();
  if (!value || value === "searxng") return true;
  if (value === "off") return false;
  if (value === "gemini") {
    // 古い .env をそのまま持ってきたケース。検索は自前化済みなので黙って有効扱いに
    // するが、値が実態と違うことは知らせる。ここで落とすと bot が丸ごと止まる。
    console.warn(
      '[WARN][AI_ROUTE] AI_GROUNDING_PROVIDER="gemini" は撤去済み。SearXNG を使う。',
    );
    return true;
  }
  console.warn(
    `[WARN][AI_ROUTE] AI_GROUNDING_PROVIDER="${value}" は無効。既定の "searxng" を使う。`,
  );
  return true;
}

export function aiRouteEnvName(feature: AiFeatureKey): string {
  return `AI_ROUTE_${feature}`;
}

function resolveUncached(feature: AiFeatureKey): ResolvedAiRoute {
  let route: AiRouteName | undefined = AI_FEATURES[feature];
  let source: ResolvedAiRoute["source"] = "default";

  // 型上は起こらないが、JS や型アサーション経由のタイプミス、またはビルド不整合で
  // 未知のキーが来ることがある。開発・テストでは前者を隠さず、本番だけ可用性を優先する。
  if (!route) {
    const message = `[AI_ROUTE] 未知の機能キー "${feature}"。AI_FEATURES への登録または呼び出し側を確認してください。`;
    if (process.env.NODE_ENV !== "production") {
      throw new Error(message);
    }
    console.warn(
      `[WARN]${message} 本番環境のためフォールバック "${FALLBACK_ROUTE}" で続行する。`,
    );
    route = FALLBACK_ROUTE;
    source = "unknown-feature";
  }

  const raw = process.env[aiRouteEnvName(feature)]?.trim();
  if (raw) {
    if (isAiRouteName(raw)) {
      route = raw;
      source = "env";
    } else {
      // 24時間動き続けるbotをタイポで落とさない。warn して既定にフォールバックし、
      // 起動時の logAiRouteTable() でまとめて目立たせる。
      source = "env-invalid";
      console.warn(
        `[WARN][AI_ROUTE] ${aiRouteEnvName(feature)}="${raw}" は未知のルート名。既定 "${route}" を使う。` +
          ` 有効な値: ${AI_ROUTE_NAMES.join(", ")}`,
      );
    }
  }

  // AI_ROUTES / MODEL_ALIAS_SPECS 側も同じ理由で防御する。ここは絶対に throw させない。
  let spec: AiRouteSpec = AI_ROUTES[route] ?? AI_ROUTES[FALLBACK_ROUTE];

  // Gemini のテキスト生成ルートを、呼び出し側を変えずに Ollama へ一括移行する。
  // grounding は SearXNG 自前化で、embedding は ollama-embed で置き換え済み。
  //
  // 以前はここに `spec.alias !== "gemini-image"` という例外があった。画像生成だけは
  // モデル能力と API 契約が違うので巻き込めなかったため。画像は下の第2レジストリへ
  // 移したので、この表にはもうテキストしか無く、例外は要らなくなった。
  // AI_TEXT_PROVIDER は未指定機能の一括既定。AI_ROUTE_<feature> が明示された
  // 場合はそちらを優先し、grounding が必要な一機能だけ Gemini へ戻せるようにする。
  if (spec.provider === "gemini" && aiTextProvider() === "ollama" && source !== "env") {
    spec = AI_ROUTES["ollama-chat"];
  }

  const alias = MODEL_ALIAS_SPECS[spec.alias] ?? MODEL_ALIAS_SPECS["gemini-lite"];
  const model = process.env[alias.env]?.trim() || alias.fallback();

  return {
    feature,
    route,
    provider: spec.provider,
    model,
    ...(spec.tier === "auto" ? {} : { serviceTier: spec.tier }),
    source,
  };
}

/** 機能キーから、実際に使うモデルと ServiceTier を解決する。初回呼び出し時に解決してメモ化。 */
export function resolveAiRoute(feature: AiFeatureKey): ResolvedAiRoute {
  if (!cache) cache = new Map();
  let hit = cache.get(feature);
  if (!hit) {
    hit = resolveUncached(feature);
    cache.set(feature, hit);
  }
  return hit;
}

/**
 * ルート名から直接モデルと ServiceTier を解く。
 *
 * 通常は機能キーから引く（resolveAiRoute）。これを使うのは、同じ機能を複数のルートで
 * 撃ち比べたいときだけ。実モデル名を呼び出し側に書かせないために置いている。
 * 機能キーを経由しないのでメモ化もしない（比較用途で頻度が低い）。
 */
export function resolveAiRouteByName(
  route: AiRouteName,
): { model: string; serviceTier?: "flex" | "standard" } {
  const spec: AiRouteSpec = AI_ROUTES[route] ?? AI_ROUTES[FALLBACK_ROUTE];
  const alias = MODEL_ALIAS_SPECS[spec.alias] ?? MODEL_ALIAS_SPECS["gemini-lite"];
  return {
    model: process.env[alias.env]?.trim() || alias.fallback(),
    ...(spec.tier === "auto" ? {} : { serviceTier: spec.tier }),
  };
}

/** 機能キー → 実モデルID。DBに記録する model カラムもこれを使う。 */
export function aiModel(feature: AiFeatureKey): string {
  return resolveAiRoute(feature).model;
}

/** 機能キー → ServiceTier。undefined なら送らない。 */
export function aiServiceTier(feature: AiFeatureKey): "flex" | "standard" | undefined {
  return resolveAiRoute(feature).serviceTier;
}

/** テスト用。process.env を書き換えたあとに呼ぶ。画像側のキャッシュもここで消す。 */
export function resetAiRouteCache(): void {
  cache = undefined;
  contextLengthCache = undefined;
  imageRouteCache.clear();
}

/**
 * 起動時に1回だけ、解決済みの割り当て表をログに出す。
 * dotenv.config() の「後」に呼ぶこと。
 * prefixes を渡すと、そのアプリが使う機能だけに絞れる（例: ["BSKY_", "OLLAMA_"]）。
 */
export function logAiRouteTable(options: { prefixes?: string[] } = {}): void {
  const { prefixes } = options;
  const keys = AI_FEATURE_KEYS.filter(
    (key) => !prefixes?.length || prefixes.some((prefix) => key.startsWith(prefix)),
  );
  const rows = keys.map((key) => {
    const resolved = resolveAiRoute(key);
    return {
      feature: key,
      route: resolved.route,
      model: resolved.model,
      tier: resolved.serviceTier ?? "(auto)",
      source: resolved.source,
    };
  });

  console.log("[INFO][AI_ROUTE] resolved AI routing table");
  console.table(rows);

  const invalid = rows.filter((row) => row.source === "env-invalid");
  if (invalid.length) {
    console.warn(
      `[WARN][AI_ROUTE] 無効な AI_ROUTE_* が ${invalid.length} 件あり既定にフォールバックした:`,
      invalid.map((row) => row.feature).join(", "),
    );
  }
}

// ---------------------------------------------------------------------------
// 画像生成のルーティング（テキストとは別レジストリ）
//
// テキスト側の AI_ROUTES / AI_FEATURES に混ぜていない。混ぜると壊れるものが3つある。
//   1. generateContentForProvider() は provider を "ollama" かそれ以外かで二分岐する。
//      画像の provider を足しても黙って Gemini 側へ落ちる。
//   2. AI_ROUTE_NAMES は AI_ROUTE_<機能キー> env の検証テーブル。画像ルート名を混ぜると、
//      テキスト機能に画像ルートを指定しても検証を通ってしまう。
//   3. resolveUncached() の gemini→ollama 一括差し替えは「表にテキストしか無い」ことに
//      依存している。以前は alias !== "gemini-image" という例外でそれを保っていた。
//
// 3層の形（別名 → ルート → 機能）は真似る。モデル名が書いてある場所を1箇所に
// 閉じ込めるという原則は画像でも同じだから。
// ---------------------------------------------------------------------------

export type AiImageProvider = "local" | "gemini";

export type AiImageRouteName = "image-local" | "image-gemini";

type AiImageRouteSpec = { provider: AiImageProvider; alias: ModelAliasName | null };

export const AI_IMAGE_ROUTES = {
  // ローカルは実モデル名をサイドカー側が持つ（チェックポイントと LoRA のファイル名）。
  // ここに書くと2箇所を人手で合わせることになるので alias は持たせない。
  "image-local": { provider: "local", alias: null },
  "image-gemini": { provider: "gemini", alias: "gemini-image" },
} as const satisfies Record<AiImageRouteName, AiImageRouteSpec>;

export const AI_IMAGE_ROUTE_NAMES = Object.keys(AI_IMAGE_ROUTES) as AiImageRouteName[];

export const AI_IMAGE_FEATURES = {
  // botたんが「その日の印象的な出来事」を1日1枚描く。おやすみポストに添える。
  BSKY_IMAGE: "image-local",
} as const satisfies Record<string, AiImageRouteName>;

export type AiImageFeatureKey = keyof typeof AI_IMAGE_FEATURES;

export function isAiImageRouteName(value: string): value is AiImageRouteName {
  return (AI_IMAGE_ROUTE_NAMES as string[]).includes(value);
}

export type ResolvedAiImageRoute = {
  feature: AiImageFeatureKey;
  route: AiImageRouteName;
  provider: AiImageProvider;
  /** provider === "gemini" のときだけ入る。ローカルはサイドカーがモデルを持つ。 */
  model?: string;
  source: "default" | "env" | "env-invalid";
};

const imageRouteCache = new Map<AiImageFeatureKey, ResolvedAiImageRoute>();

/**
 * 機能キー → 実際に使う画像ルート。
 *
 * **Gemini へ自動フォールバックしない。** 2025-09 に費用の問題で止めた経路
 * （ea19880 / ccf265d）で、落ちたときに黙って課金経路へ戻ると、絵は出続けるので
 * 気付けない。切り戻すときは AI_ROUTE_BSKY_IMAGE=image-gemini を明示すること。
 *
 * テキスト側と同じく module scope で env を読まない。dotenv.config() は ESM では
 * 全 import 評価の「後」に走るので、トップレベルで読むと .env の上書きが黙って無視される。
 */
export function resolveAiImageRoute(feature: AiImageFeatureKey): ResolvedAiImageRoute {
  const cached = imageRouteCache.get(feature);
  if (cached) return cached;

  const fallback = AI_IMAGE_FEATURES[feature];
  const override = process.env[`AI_ROUTE_${feature}`]?.trim();
  let route: AiImageRouteName = fallback;
  let source: ResolvedAiImageRoute["source"] = "default";
  if (override) {
    if (isAiImageRouteName(override)) {
      route = override;
      source = "env";
    } else {
      source = "env-invalid";
      console.warn(
        `[WARN][AI_ROUTE] AI_ROUTE_${feature}="${override}" は画像ルートとして無効。${fallback} を使う。`,
      );
    }
  }

  const spec = AI_IMAGE_ROUTES[route];
  const alias = spec.alias ? MODEL_ALIAS_SPECS[spec.alias] : undefined;
  const resolved: ResolvedAiImageRoute = {
    feature,
    route,
    provider: spec.provider,
    ...(alias ? { model: process.env[alias.env]?.trim() || alias.fallback() } : {}),
    source,
  };
  imageRouteCache.set(feature, resolved);
  return resolved;
}

/** 起動ログ用。テキスト側の logAiRouteTable と同じ位置で呼ぶ。 */
export function logAiImageRouteTable(): void {
  const rows = (Object.keys(AI_IMAGE_FEATURES) as AiImageFeatureKey[]).map((key) => {
    const resolved = resolveAiImageRoute(key);
    return {
      feature: key,
      route: resolved.route,
      provider: resolved.provider,
      model: resolved.model ?? "(sidecar)",
      source: resolved.source,
    };
  });
  console.log("[INFO][AI_ROUTE] resolved image routing table");
  console.table(rows);
}
