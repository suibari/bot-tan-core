import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const nagiSchema = pgSchema("nagi");

// pgvector 型（affirmative_bot 側 schema.ts と同じ定義）。snowflake-arctic-embed2 = 1024次元。
const vector = customType<{
  data: number[];
  driverData: string;
  config: { dimensions: number };
}>({
  dataType(config) {
    return `vector(${config?.dimensions ?? 1024})`;
  },
  toDriver(value: number[]): string {
    return `[${value.join(",")}]`;
  },
  fromDriver(value: string): number[] {
    return value.replace(/^\[/, "").replace(/\]$/, "").split(",").map(Number);
  },
});
export const notificationType = nagiSchema.enum("notification_type", [
  "reply",
  "reaction",
  "mention",
  "diary",
  // 自動分析（名刺）の更新。ingest 起点ではなく nagi_bot_server → AppView の
  // 内部エンドポイント経由で作られる。
  "analysis",
  // おすそわけボードに置いたカードが誰かに届いた。AppView の受け取り処理が直接作る。
  "gift",
  // 絵文字の生成が終わった。AppView の生成ワーカーが直接作る。
  "emoji",
  // 年表に週のトピックが載った。nagi_bot_server → AppView の内部エンドポイント経由。
  "chronicle",
  // 新しく始めた人の最初の気持ちが感情グラフに載った。nagi_bot_server（採点ワーカー）→
  // AppView の内部エンドポイント経由。1人1回だけ。
  "mood",
  // アドベントカレンダーのカードに選ばれた。nagi_bot_server（選出ワーカー）→
  // AppView の内部エンドポイント経由。公開時刻（JST 0:00）を過ぎてから1日1通。
  "advent",
  // 名刺の候補ができた（#406）。nagi_bot_server（分析ワーカー）→ AppView の内部エンドポイント経由。
  // 1人1件だけ残し、候補を選ぶ・置き換わると消す。Push は送らない。設定は analysis（名刺）に従う。
  "cardCandidate",
]);
/** Ƶ（全肯定ポイント）の台帳の理由。docs/zenkatsu.md 13.3。 */
export const zennyLedgerReason = nagiSchema.enum("zenny_ledger_reason", [
  "donate",
  "take",
  "shelf",
  "welcome",
]);
/** 絵文字生成ジョブ。docs/emoji-generation.md。 */
export const emojiGenerationState = nagiSchema.enum("emoji_generation_state", [
  "queued",
  "running",
  "done",
  "failed",
]);
export const botJobState = nagiSchema.enum("bot_job_state", [
  "pending",
  "processing",
  "posted",
  "failed",
]);
export const newsReviewState = nagiSchema.enum("news_review_state", [
  "pending",
  "processing",
  "approved",
  "rejected",
  "failed",
  "cancelled",
]);
export const nagiAiReplyMode = nagiSchema.enum("ai_reply_mode", [
  "ai",
  "template",
]);
export const cardDrawSource = nagiSchema.enum("card_draw_source", [
  "my_nagi",
  "reaction",
]);
/**
 * ミュート対象の種別。actor は相手の DID、tag はハッシュタグ（先頭の # を除いた小文字）を指す。
 * channel は廃止したチャンネルの AT-URI で、tag へ移行済み（0087）。enum の値は Postgres で
 * 消せないので残しているが、新しい行は書かない。
 */
export const muteSubjectType = nagiSchema.enum("mute_subject_type", [
  "actor",
  "channel",
  "tag",
  // 通報時に「自分には表示しない」を選んだ投稿・リアクション（"<送り手DID> <投稿URI>"）・絵文字。
  "post",
  "reaction",
  "emoji",
]);

export const nagiActors = nagiSchema.table("actors", {
  did: text("did").primaryKey(),
  handle: text("handle").notNull(),
  pdsUrl: text("pds_url").notNull(),
  status: text("status").default("active").notNull(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  /**
   * テーマ抽出を最後に「試した」時刻。NagiThemeWorker のスケジューリング専用。
   *
   * 結果が空でも入れる。「書けた行があるか」で実行済みを判定すると、テーマが
   * 1つも取れない人が候補に残り続けて10秒ごとに回り続ける。
   */
  themesCheckedAt: timestamp("themes_checked_at", { withTimezone: true }),
  /** ニュース突合が全件完了した時刻。再チェックの TTL 用。テーマ更新時は null に戻す。 */
  newsReasonsCheckedAt: timestamp("news_reasons_checked_at", {
    withTimezone: true,
  }),
  /** 各バッチの開始時刻。未完了・失敗でも更新し、古い試行から順番に処理する。 */
  newsReasonsAttemptedAt: timestamp("news_reasons_attempted_at", {
    withTimezone: true,
  }),
});
export const nagiPosts = nagiSchema.table(
  "posts",
  {
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    rkey: text("rkey").notNull(),
    did: text("did").notNull(),
    text: text("text").notNull(),
    facets: jsonb("facets"),
    // facets の #tag feature から抽出した小文字タグ配列。タグ絞り込み（/search）用。
    // 既存行は NULL（バックフィルなし）。新規/更新投稿から populate される。
    tags: text("tags").array(),
    langs: jsonb("langs"),
    recordJson: jsonb("record_json"),
    /** 現在CIDについて自動判定が付けた表示用ラベル。 */
    moderationLabels: text("moderation_labels").array().default([]).notNull(),
    /** null=判定待ち（ワーカーが拾う） / 'skipped'=対象外 / それ以外はルールバージョン。 */
    moderationVersion: text("moderation_version").default("legacy"),
    /**
     * 投稿者自身がレコードへ付けたセルフラベル。record_json からも取れるが、
     * 未成年ビューアへのフィルタを SQL で書くために列として持つ。
     */
    selfLabels: text("self_labels").array().default([]).notNull(),
    replyRootUri: text("reply_root_uri"),
    replyParentUri: text("reply_parent_uri"),
    embedImages: jsonb("embed_images"),
    /** #video・#gallery・#quote の動画。#gallery 由来なら embed_images と同時に入る。 */
    embedVideo: jsonb("embed_video"),
    quoteUri: text("quote_uri"),
    quoteCid: text("quote_cid"),
    quoteValid: boolean("quote_valid").default(false).notNull(),
    // こっそりはスレッドルートだけが所有する。返信の共有可否はこの行自身ではなく
    // replyRootUri の参照先から解決し、プロフィール・スレッドからは引き続き見える。
    kossori: boolean("kossori").default(false).notNull(),
    // 所属チャンネル（com.suibari.nagi.channel）の AT-URI。こっそりと同じくスレッドルートが
    // 所有し、返信はレコードに channel を持たない。取り込み時に reply_root_uri から解決して
    // ここへ非正規化コピーするので、CH TL はこの1列だけで引ける（ルート取り込み時に配下へ伝播）。
    channelUri: text("channel_uri"),
    // 正本が PDS ではなくこのテーブルにしかない行（＝新方式のこっそり投稿と、その返信）。
    // 可視性の判定は kossori 列が持つので、この列は「保管場所」だけを表す:
    // reconcile の削除対象から外し、削除は PDS ではなく XRPC 経由にする。
    // 既存のこっそり投稿は PDS に正本があるので false のまま（バックフィルなし）。
    appviewOnly: boolean("appview_only").default(false).notNull(),
    repoRev: text("repo_rev"),
    recordCreatedAt: timestamp("record_created_at", {
      withTimezone: true,
    }).notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // 投稿後編集の検知フラグ。ライブで cid 変化を観測した編集で true になり、以後戻さない
    // （単調）。バックフィルなし＝機能導入後に観測した編集のみ。UI の「編集済み」バッジ用。
    edited: boolean("edited").default(false).notNull(),
    // 意味検索(NL検索の土台)用の本文埋め込み。Ollama(snowflake-arctic-embed2/1024次元)で
    // 生成し、EmbeddingWorker が embedding IS NULL を非同期で埋める。編集(cid変化)時は NULL に
    // 戻して再生成対象化する。バックフィルは同 worker が兼ねる。
    embedding: vector("embedding", { dimensions: 1024 }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("nagi_posts_timeline_idx").on(t.indexedAt, t.uri),
    index("nagi_posts_parent_idx").on(t.replyParentUri),
    // ルート取り込み時に配下の返信へ channel_uri を配るための索引。
    index("nagi_posts_reply_root_idx").on(t.replyRootUri),
    // ニュースのパーマリンクに、そのニュースを引用したコメントを並べるため。
    index("nagi_posts_quote_idx").on(t.quoteUri, t.indexedAt),
    index("nagi_posts_actor_idx").on(t.did, t.indexedAt),
    index("nagi_posts_channel_idx").on(t.channelUri, t.indexedAt),
    index("nagi_posts_tags_idx").using("gin", t.tags),
    // 意味検索: cosine 近傍。小さいテーブルでも使える HNSW。
    index("nagi_posts_embedding_hnsw_idx").using(
      "hnsw",
      t.embedding.op("vector_cosine_ops"),
    ),
    // 語彙検索: 日本語も部分一致できるよう trigram GIN（要 pg_trgm 拡張）。
    index("nagi_posts_text_trgm_idx").using("gin", t.text.op("gin_trgm_ops")),
  ],
);

/**
 * モデレーション判定の記録。allow / label / reject を問わず全件残す。
 *
 * 同一 CID・同一ルールバージョンなら再判定しないための冪等キーであり、
 * drop 閾値を実データの分布から決めるための材料でもある。本文・画像・
 * OpenAI の raw response は保持しない（PDS が真実源のため）。
 */
export const nagiModerationDecisions = nagiSchema.table(
  "moderation_decisions",
  {
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    did: text("did").notNull(),
    collection: text("collection").notNull(),
    /** allow | label | reject-policy | reject-invalid */
    decision: text("decision").notNull(),
    labels: text("labels").array().default([]).notNull(),
    /** 最高スコアのカテゴリ。判定なしの経路では null。 */
    category: text("category"),
    /** そのカテゴリのスコア。閾値見直しの材料。 */
    score: doublePrecision("score"),
    ruleVersion: text("rule_version").notNull(),
    /**
     * 運用者による上書き。'allow' は Discord の解除ボタンから入る（将来 BAN を足す）。
     * override_cid と今の cid が一致する間だけ効き、編集されたら通常の判定へ戻る。
     */
    override: text("override"),
    overrideCid: text("override_cid"),
    /** 上書きした Discord ユーザー。`tag (id)` 形式。 */
    overrideBy: text("override_by"),
    overrideAt: timestamp("override_at", { withTimezone: true }),
    /**
     * 解除に伴う復元（PDS からの取り直し・判定待ちへの戻し）が終わった時刻。
     * NULL の間は途中で失敗した可能性があるので、もう一度押せば復元をやり直す。
     */
    overrideAppliedAt: timestamp("override_applied_at", { withTimezone: true }),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_moderation_decisions_did_idx").on(t.did),
    index("nagi_moderation_decisions_decision_idx").on(t.decision, t.decidedAt),
  ],
);

/**
 * 年齢確認。生年月日は PDS レコードにすると誰でも読めてしまうので AppView だけが持つ。
 *
 * 行が無い／birth_date が null なら未成年として扱う。source='legacy' は
 * この機能を入れる前からいたユーザーで、一律に成人として扱う。
 * 成人判定は birth_date との日付比較なので、18歳到達時に行を更新する必要はない。
 */
export const nagiAgeAssurance = nagiSchema.table("age_assurance", {
  did: text("did").primaryKey(),
  /** null は未申告（＝未成年扱い）。設定できるのは1度だけ。 */
  birthDate: date("birth_date"),
  /** 廃止した保護者同意の自己申告。書き込まず、既存値も消去済み。列の削除は別に行う。 */
  parentalConsentAt: timestamp("parental_consent_at", { withTimezone: true }),
  /** self | legacy */
  source: text("source").notNull(),
  assuredAt: timestamp("assured_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
/**
 * ユーザーが作るチャンネル（com.suibari.nagi.channel）。作成者の PDS が真実源。
 * 機能はハッシュタグへ統合して廃止した。channel_uri を持つ既存投稿をチャンネル名の
 * タグとして引くために、名前の解決用としてだけ残している。
 */
export const nagiChannels = nagiSchema.table(
  "channels",
  {
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    rkey: text("rkey").notNull(),
    did: text("did").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    bannerCid: text("banner_cid"),
    /** 現在CIDについて自動判定が付けた表示用ラベル。 */
    moderationLabels: text("moderation_labels").array().default([]).notNull(),
    /** null=判定待ち（ワーカーが拾う） / 'skipped'=対象外 / それ以外はルールバージョン。 */
    moderationVersion: text("moderation_version").default("legacy"),
    pinnedPostUri: text("pinned_post_uri"),
    pinnedPostCid: text("pinned_post_cid"),
    recordCreatedAt: timestamp("record_created_at", {
      withTimezone: true,
    }).notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("nagi_channels_idx").on(t.indexedAt),
  ],
);
/** PDSから取り込んだニュース本体。承認はCID単位で別表に保持する。 */
export const nagiNews = nagiSchema.table(
  "news",
  {
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    rkey: text("rkey").notNull(),
    did: text("did").notNull(),
    articleId: text("article_id").notNull(),
    url: text("url").notNull(),
    normalizedUrl: text("normalized_url").notNull(),
    titleJa: text("title_ja").notNull(),
    sourceName: text("source_name"),
    sourceUrl: text("source_url"),
    /** 現在CIDについて自動判定が付けた表示用ラベル。 */
    moderationLabels: text("moderation_labels").array().default([]).notNull(),
    /** null=判定待ち（ワーカーが拾う） / 'skipped'=対象外 / それ以外はルールバージョン。 */
    moderationVersion: text("moderation_version").default("legacy"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    langs: jsonb("langs"),
    // NL検索(意味検索)用。ソースは titleJa[+sourceName]。EmbeddingWorker が生成し、titleJa が
    // 変わったら NULL に戻して再生成する。
    embedding: vector("embedding", { dimensions: 1024 }),
    recordCreatedAt: timestamp("record_created_at", {
      withTimezone: true,
    }).notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("nagi_news_article_id_idx").on(t.articleId),
    index("nagi_news_normalized_url_idx").on(t.normalizedUrl),
    index("nagi_news_feed_idx").on(t.indexedAt, t.uri),
    index("nagi_news_embedding_hnsw_idx").using(
      "hnsw",
      t.embedding.op("vector_cosine_ops"),
    ),
    index("nagi_news_title_trgm_idx").using(
      "gin",
      t.titleJa.op("gin_trgm_ops"),
    ),
  ],
);
/** AI・管理者による審査結果。ニュース編集でCIDが変わると古い承認は適用されない。 */
export const nagiNewsApprovals = nagiSchema.table(
  "news_approvals",
  {
    newsUri: text("news_uri").notNull(),
    newsCid: text("news_cid").notNull(),
    status: text("status").notNull(),
    reasonCode: text("reason_code"),
    botCommentJa: text("bot_comment_ja"),
    titleEn: text("title_en"),
    botCommentEn: text("bot_comment_en"),
    /**
     * 「話しやすさ」0〜4。審査ゲートが4つの観点（専門知識なしで話せる・自分の経験や好みに
     * つながる・成功体験がなくても答えられる・意見の正しさを争いにくい）のうち満たす数を数える。
     * my Nagi に1件だけ出すニュースの選定に使う。null は導入前の承認。
     */
    talkScore: integer("talk_score"),
    snapshotArticleId: text("snapshot_article_id"),
    snapshotUrl: text("snapshot_url"),
    snapshotTitleJa: text("snapshot_title_ja"),
    snapshotSourceName: text("snapshot_source_name"),
    snapshotSourceUrl: text("snapshot_source_url"),
    /** OGP画像の参照先。画像データ自体は保持せず、クライアントが配信元から直接読む。 */
    snapshotImageUrl: text("snapshot_image_url"),
    snapshotPublishedAt: timestamp("snapshot_published_at", {
      withTimezone: true,
    }),
    snapshotCreatedAt: timestamp("snapshot_created_at", { withTimezone: true }),
    model: text("model"),
    promptVersion: text("prompt_version"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    hiddenAt: timestamp("hidden_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.newsUri, t.newsCid] })],
);
/** ユーザーが明示的に審査依頼したニュースだけを処理する非公開ジョブ。 */
export const nagiNewsReviewJobs = nagiSchema.table(
  "news_review_jobs",
  {
    newsUri: text("news_uri").notNull(),
    newsCid: text("news_cid").notNull(),
    did: text("did").notNull(),
    normalizedUrl: text("normalized_url").notNull(),
    status: newsReviewState("status").default("pending").notNull(),
    reasonCode: text("reason_code"),
    attemptCount: integer("attempt_count").default(0).notNull(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.newsUri, t.newsCid] }),
    index("nagi_news_review_jobs_pending_idx").on(t.status, t.requestedAt),
    index("nagi_news_review_jobs_did_idx").on(t.did, t.requestedAt),
  ],
);
/** 24時間の不採用・Gemma判定キャッシュ。 */
export const nagiNewsScreening = nagiSchema.table("news_screening", {
  cacheKey: text("cache_key").primaryKey(),
  articleId: text("article_id").notNull(),
  decision: text("decision").notNull(),
  reasonCode: text("reason_code").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
/**
 * 取り込んだが今回のスロットでは掲載しなかったニュース候補の在庫。
 *
 * これまでは NewsData から取った記事のうち、粗選別を通っても MAX_PER_SLOT の枠から
 * あふれたぶんは**その場で捨てていた**（news_screening は判定結果しか持たず、タイトルも
 * URL も残らない）。クレジットを払って取得済みの記事を毎回捨てて次のスロットで取り直す形に
 * なっていて、掲載の母数が上限（日20件）に遠く届かない原因になっていた。
 *
 * ここに積んでおくと、次のスロットは NewsData を叩く前に在庫から審査へ回せる。
 * **在庫は「粗選別を通った未掲載の記事」だけ**。gate が落とした記事（政治・事故・暗い等）は
 * 入れない。ここを緩めると全肯定ニュースの前提が崩れる。
 */
export const nagiNewsCandidates = nagiSchema.table(
  "news_candidates",
  {
    articleId: text("article_id").primaryKey(),
    normalizedUrl: text("normalized_url"),
    url: text("url").notNull(),
    titleJa: text("title_ja").notNull(),
    description: text("description"),
    sourceName: text("source_name"),
    sourceUrl: text("source_url"),
    /** 配信元が返したOGP相当の画像URL。画像データ自体は保存しない。 */
    imageUrl: text("image_url"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    /** 在庫の賞味期限。過ぎたら掃除する（古いニュースを今さら出さない）。 */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** 掲載に成功したら埋める。以後は在庫から出さない。 */
    promotedNewsUri: text("promoted_news_uri"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_news_candidates_ready_idx").on(t.promotedNewsUri, t.expiresAt),
    index("nagi_news_candidates_url_idx").on(t.normalizedUrl),
  ],
);
/** 6時間枠の排他と日次上限集計に使う更新実行記録。 */
export const nagiNewsUpdateRuns = nagiSchema.table("news_update_runs", {
  slot: timestamp("slot", { withTimezone: true }).primaryKey(),
  status: text("status").notNull(),
  publishedCount: integer("published_count").default(0).notNull(),
  newsDataCredits: integer("newsdata_credits").default(0).notNull(),
  retryCount: integer("retry_count").default(0).notNull(),
  lastError: text("last_error"),
  startedAt: timestamp("started_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});
export const nagiPostScores = nagiSchema.table("post_scores", {
  postUri: text("post_uri").primaryKey(),
  score: integer("score").notNull(),
  botReplyUri: text("bot_reply_uri"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
/**
 * 投稿ごとの気分（日記の感情グラフ用）。NagiPostMoodWorker が非同期に埋める。
 *
 * posts の列にしないのは、採点がボットサーバ側の都合（Ollama）で決まるから。
 * 取り込み経路（applyMutation）は触らず、編集は cid の不一致、採点基準の変更は
 * version の不一致として、ワーカーが拾い直す。投稿の削除は posts.deleted_at で除外する。
 */
export const nagiPostMoods = nagiSchema.table(
  "post_moods",
  {
    postUri: text("post_uri").primaryKey(),
    did: text("did").notNull(),
    /** 採点した時点の投稿の cid。posts.cid と違えば編集後なので採点し直す。 */
    cid: text("cid").notNull(),
    /** -5（深く落ち込んでいる）〜 +5（最高に嬉しい）。本文が空などで採点できなければ null。 */
    valence: smallint("valence"),
    /** 書き手の気分が読み取れたか。false は告知・事実共有などの中立で、グラフの帯には入れない。 */
    expressive: boolean("expressive").default(false).notNull(),
    /** 採点プロンプトの版。POST_MOOD_VERSION と違えば採点し直す。 */
    version: text("version").notNull(),
    scoredAt: timestamp("scored_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    /**
     * 本人が感情グラフで直した値（-5〜+5、0 なし）。null なら LLM の valence を使う。
     * valence と分けておくのは、版上げの採点し直しで本人の修正を消さないため。
     * 投稿が編集された（cid が変わった）ときだけ、ワーカーが null に戻す。
     */
    userValence: smallint("user_valence"),
    userEditedAt: timestamp("user_edited_at", { withTimezone: true }),
  },
  (t) => [
    index("nagi_post_moods_did_idx").on(t.did),
    check(
      "nagi_post_moods_valence_range",
      sql`${t.valence} IS NULL OR ${t.valence} BETWEEN -5 AND 5`,
    ),
    check(
      "nagi_post_moods_user_valence_range",
      sql`${t.userValence} IS NULL OR (${t.userValence} BETWEEN -5 AND 5 AND ${t.userValence} <> 0)`,
    ),
  ],
);
/**
 * Bluesky の過去投稿から作る感情グラフの初期表示（nagi_client#365）の取り込みジョブ。1人1行。
 *
 * オプトイン（本人が startBlueskyMoodImport を呼んだときだけ）で、対象は本人の Bluesky 投稿の
 * 直近90日・最大300件（返信・引用を含み、リポストとラベル付き投稿は除く）。
 * state: queued（取得待ち）→ scoring（採点中）→ done。投稿が少なければ insufficient、
 * 取得に失敗し続ければ failed、本人が止めれば canceled。行を消すと「未開始」に戻る。
 */
export const nagiBlueskyMoodImports = nagiSchema.table(
  "bluesky_mood_imports",
  {
    did: text("did").primaryKey(),
    state: text("state").notNull(),
    /** 取得の失敗回数。上限を超えたら failed。 */
    attempts: integer("attempts").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    /** 失敗・不足の理由（機械向けの短いコード）。 */
    error: text("error"),
    /** 取得した対象期間。取得が済むまで null。 */
    windowStart: timestamp("window_start", { withTimezone: true }),
    windowEnd: timestamp("window_end", { withTimezone: true }),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("nagi_bluesky_mood_imports_state_idx").on(t.state, t.requestedAt)],
);
/**
 * Bluesky 投稿1件ごとの気分（由来 source=bluesky）。post_moods とは表を分ける。
 *
 * **ここは感情グラフの表示だけが読む。** ふりかえり・botたんの日記／相談・初めての気持ち通知は
 * post_moods / posts を読むので、表が別ならうっかり混ざらない（オーナー決定、2026-12-09）。
 *
 * 保存は採点結果だけのスナップショットで、Bluesky 側の削除・編集には追随しない。
 * 本文は採点待ちの間だけ pending_text に置き、採点したら null に戻す（抜粋も持たない）。
 */
export const nagiBlueskyPostMoods = nagiSchema.table(
  "bluesky_post_moods",
  {
    /** Bluesky 投稿の AT-URI（at://did/app.bsky.feed.post/rkey）。 */
    postUri: text("post_uri").primaryKey(),
    did: text("did").notNull(),
    postCreatedAt: timestamp("post_created_at", { withTimezone: true }).notNull(),
    /** 採点待ちの本文。採点したら null。 */
    pendingText: text("pending_text"),
    /** -5〜+5。採点不能なら null。 */
    valence: smallint("valence"),
    expressive: boolean("expressive").default(false).notNull(),
    /** 採点した基準の版（POST_MOOD_VERSION）。スナップショットなので版上げで採点し直さない。 */
    version: text("version"),
    /** 採点した時刻。null なら採点待ち。 */
    scoredAt: timestamp("scored_at", { withTimezone: true }),
  },
  (t) => [
    index("nagi_bluesky_post_moods_did_idx").on(t.did, t.postCreatedAt),
    check(
      "nagi_bluesky_post_moods_valence_range",
      sql`${t.valence} IS NULL OR ${t.valence} BETWEEN -5 AND 5`,
    ),
  ],
);
export const nagiReactions = nagiSchema.table(
  "reactions",
  {
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    did: text("did").notNull(),
    subjectUri: text("subject_uri").notNull(),
    // Unicode 絵文字そのもの、またはカスタム絵文字のフォールバックテキスト（":name:"）。
    emoji: text("emoji").notNull(),
    // カスタム絵文字のとき blue.moji.collection.item の AT-URI。Unicode なら null。
    emojiUri: text("emoji_uri"),
    // 重複判定用のキー。emojiUri ?? emoji。
    emojiKey: text("emoji_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("nagi_reaction_actor_subject_emoji_key_idx").on(
      t.did,
      t.subjectUri,
      t.emojiKey,
    ),
    index("nagi_reaction_subject_idx").on(t.subjectUri),
  ],
);
export const nagiEmojis = nagiSchema.table(
  "emojis",
  {
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    did: text("did").notNull(),
    // ":name:" 形式のエイリアス。
    name: text("name").notNull(),
    alt: text("alt"),
    // 固定 Bluemoji Lexicon から選んだ表示資産 { version: 1, asset: ... }。
    formats: jsonb("formats").notNull(),
    adultOnly: boolean("adult_only").default(false).notNull(),
    /** 現在CIDについて自動判定が付けた表示用ラベル。 */
    moderationLabels: text("moderation_labels").array().default([]).notNull(),
    /** null=判定待ち（ワーカーが拾う） / 'skipped'=対象外 / それ以外はルールバージョン。 */
    moderationVersion: text("moderation_version").default("legacy"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // 意味検索用に視覚モデルが画像から読み取った文字と連想語（"残念\nがっかり\n惜しい"）。
    // 本番の絵文字は alt がほぼ無く名前もローマ字なので、これが無いと意味が引けない。
    // EmojiCaptionWorker が埋める。読み取れない画像（Lottie など）は空文字で確定させる。
    searchText: text("search_text"),
    /** searchText を作ったときの cid。cid と違えば作り直す（画像の差し替え）。 */
    searchTextCid: text("search_text_cid"),
    // 名前 + alt + searchText + 解説の短い版（日英、#380）の埋め込み。searchText を書き直すときに
    // NULL へ戻し、EmbeddingWorker が埋め直す。
    embedding: vector("embedding", { dimensions: 1024 }),
    /**
     * embedding を作ったときの埋め込み文の版（CUSTOM_EMOJI_EMBED_VERSION）。今の版と違う行は、
     * embedding を残したまま（意味検索から消さずに）EmbeddingWorker が作り直す。解説の公開・取り下げで
     * NULL に戻す。導入前の行は NULL なので、デプロイ後に全件が一度だけ作り直される。
     */
    embeddingVersion: integer("embedding_version"),
    // 絵文字の解説（botたんの解説、nagi_client #480）。判定が allow の絵文字にだけ
    // EmojiExplainWorker が書く。返すときも allow を確かめる（判定は後から変わりうる）。
    // 短い版（ホバー・長押し）と長い版（えもじずかん）を同じ根拠から書き、4列とも揃えて書く。
    explanationShortJa: text("explanation_short_ja"),
    explanationShortEn: text("explanation_short_en"),
    explanationLongJa: text("explanation_long_ja"),
    explanationLongEn: text("explanation_long_en"),
    /** 解説を作ったときの cid。cid と違えば作り直し、それまでは返さない（画像の差し替え）。 */
    explanationCid: text("explanation_cid"),
    /** 解説の根拠（検索語・裏の取れた作品名・根拠の URL とドメイン）。API には出さない。 */
    explanationSources: jsonb("explanation_sources"),
    /**
     * この絵文字の解説に使った Web 検索の累計。保存に至らなかった回も足す。全行の合計が
     * 検索の累計の上限（EmojiExplainWorker）で、1行の値が絵文字ごとの上限になる。
     */
    explanationSearches: integer("explanation_searches").notNull().default(0),
    /**
     * 自動で公開せず運営の確認に回した解説（性別・容姿・差別などに関わる語を含むもの）。
     * { status: pending | rejected | regenerate | approved | failed, cid, short?: {ja, en}, long?: {ja, en}, reasons, sources?,
     *   heldAt, decidedAt?, extraSearches?, hint?, phrase?, description? }。API には出さない。failed は書けないまま打ち切ったもの（文は無い）。
     * pending・rejected・failed の間は同じ cid で作り直さない。
     */
    explanationReview: jsonb("explanation_review"),
    /**
     * 公開の列の解説を書いた時刻（生成した時刻。承認したものは確認に回したときの heldAt）。
     * botたんの PDS の解説レコード（com.suibari.nagi.emojiExplanation）の createdAt に入れ、レコードの cid を
     * 中身だけで決めるために使う。null の行（この列を足す前に書いた解説）は indexed_at を使う（2026-12-22 オーナー決定）。
     */
    explanationWrittenAt: timestamp("explanation_written_at", { withTimezone: true }),
    /**
     * 公開したい解説（#385、docs/emoji-explanation-records.md 5節）。生成・承認の結果をここに書き、
     * 調整ワーカーがここから botたんの解説レコードを作る。正本の切り替え（NAGI_EMOJI_EXPLANATION_SOURCE）が
     * db でも pds でも常に書くので、行き来しても移し替えは要らない。取り下げ・作り直しでは公開の列と一緒に空にする。
     * API には出さない。
     */
    desiredShortJa: text("desired_short_ja"),
    desiredShortEn: text("desired_short_en"),
    desiredLongJa: text("desired_long_ja"),
    desiredLongEn: text("desired_long_en"),
    /** 公開したい解説を書いたときの画像の cid。 */
    desiredCid: text("desired_cid"),
    /** 公開したい解説を書いた時刻（レコードの createdAt になる）。 */
    desiredWrittenAt: timestamp("desired_written_at", { withTimezone: true }),
    /**
     * 公開の列と同じ中身の botたんの解説レコード（取り込んだもの）。getEmojiExplanations が出典として返す。
     * 削除イベントは URI しか持たず、rkey（sha256）から絵文字を逆に引けないので、URI に索引を張る。
     */
    explanationRecordUri: text("explanation_record_uri"),
    explanationRecordCid: text("explanation_record_cid"),
  },
  // embedding に HNSW は張らない。行数が千単位なら全件の厳密計算で数ms で、
  // 近似探索に距離の WHERE を重ねると近い行を取りこぼす（2026-10-28 に「かなしい」で 😢 が消えた）。
  (t) => [
    index("nagi_emoji_did_name_idx").on(t.did, t.name),
    index("nagi_emoji_name_idx").on(t.name),
    index("nagi_emoji_explanation_record_uri_idx").on(t.explanationRecordUri),
  ],
);
/**
 * botたんの PDS に書いた絵文字の解説レコードの印（bot-tan-core #384、docs/emoji-explanation-records.md 4節）。
 * 調整ワーカー（emojiExplanationPublisher）だけが書く。あるべき状態とこの印が違う絵文字だけを処理する。
 * nagi.emojis とは結び付けない（絵文字の削除や退会で行が消えても、レコードを消す手がかりを残すため）。
 * 行があれば「PDS にこの cid のレコードを書いた」、無ければ「書いていない（消した）」。
 */
export const nagiEmojiExplanationRecords = nagiSchema.table("emoji_explanation_records", {
  emojiUri: text("emoji_uri").primaryKey(),
  rkey: text("rkey").notNull(),
  /** 書いたレコードの cid。 */
  recordCid: text("record_cid").notNull(),
  /** PDS に書いた時刻。 */
  writtenAt: timestamp("written_at", { withTimezone: true }).defaultNow().notNull(),
});
/**
 * 絵文字の解説の公開の履歴（docs/emoji-explanation-records.md 4節・7.3節）。
 * 調整ワーカーがレコードを書き、その cid がその絵文字で前に公開した cid と違うときだけ1行足す
 * （同じ cid に戻っただけでは足さない）。コメント欄の「解説が更新されました」の区切りと、前の解説の本文はここから作る。
 * 取り下げ（withdrawn_at）の版は、前の解説として本文を返さない（決定12）。
 */
export const nagiEmojiExplanationHistory = nagiSchema.table(
  "emoji_explanation_history",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    emojiUri: text("emoji_uri").notNull(),
    /** 解説レコードの cid。 */
    recordCid: text("record_cid").notNull(),
    shortJa: text("short_ja").notNull(),
    shortEn: text("short_en").notNull(),
    longJa: text("long_ja").notNull(),
    longEn: text("long_en").notNull(),
    /** 解説を書いたときの画像の cid（レコードの subject.cid）。 */
    subjectCid: text("subject_cid").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).defaultNow().notNull(),
    /** 次の版に置き換わった時刻。今の版（と、消えたまま次の版が無い版）は null。 */
    replacedAt: timestamp("replaced_at", { withTimezone: true }),
    /** 運営が取り下げた（`--withdraw`、Discord の「取り下げる」）時刻。 */
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
  },
  (t) => [index("nagi_emoji_explanation_history_emoji_idx").on(t.emojiUri, t.publishedAt)],
);
/**
 * 利用者からの絵文字の解説の報告（nagi_client #480）。報告では解説を消さず、運営の確認の一覧に載せるだけ。
 * 1人が同じ絵文字の同じ解説（explanation_cid）に送れるのは1件で、送り直すと理由（と、書いてあれば元ネタの記入）を置き換える。
 * 運営が「そのまま」と決めた報告（dismissed_at）は、同じ人が送り直しても開き直さない。
 */
export const nagiEmojiExplanationReports = nagiSchema.table(
  "emoji_explanation_reports",
  {
    emojiUri: text("emoji_uri").notNull(),
    reporterDid: text("reporter_did").notNull(),
    /** 報告した解説を書いたときの画像の cid。解説が書き直されたら別の報告になる。 */
    explanationCid: text("explanation_cid").notNull(),
    /** wrongOrigin | hurtful | other */
    reason: text("reason").notNull(),
    /** 報告した人が書いた正しい元ネタ（任意、500文字まで）。運営が作り直しを選ぶときの材料で、根拠にはしない。 */
    hint: text("hint"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.emojiUri, t.reporterDid, t.explanationCid] }),
    index("nagi_emoji_explanation_reports_open_idx").on(t.emojiUri, t.explanationCid, t.dismissedAt),
  ],
);
/**
 * 絵文字検索で Unicode 絵文字をカスタム絵文字と同じクエリ埋め込みで引くための表。
 * 中身は emoji-picker-element-data（クライアントのピッカーと同じデータ）から
 * 起動時に同期する。データ版が変わったら upsert し、埋め込み文が変わった行だけ作り直す。
 */
export const nagiUnicodeEmojis = nagiSchema.table(
  "unicode_emojis",
  {
    emoji: text("emoji").primaryKey(),
    labelJa: text("label_ja").notNull(),
    labelEn: text("label_en").notNull(),
    /** 正規化済みの表示名（ja/en）。改行区切り。語彙一致の最上位判定に使う。 */
    labels: text("labels").notNull(),
    /** 正規化済みの表示名・ショートコード・タグ（ja/en）。改行区切り。 */
    keywords: text("keywords").notNull(),
    /** emojibase の並び順。同点時の並びに使う。 */
    sortOrder: integer("sort_order").notNull(),
    /** 埋め込む文。これが変わったら embedding を NULL に戻す。 */
    embedText: text("embed_text").notNull(),
    // 約1,900行なので索引は張らない（nagiEmojis と同じ理由）。
    embedding: vector("embedding", { dimensions: 1024 }),
    dataVersion: text("data_version").notNull(),
  },
);
export const nagiProfiles = nagiSchema.table(
  "profiles",
  {
    did: text("did").primaryKey(),
    displayName: text("display_name").notNull(),
    description: text("description"),
    avatarCid: text("avatar_cid"),
    /** 現在CIDについて自動判定が付けた表示用ラベル。 */
    moderationLabels: text("moderation_labels").array().default([]).notNull(),
    /** null=判定待ち（ワーカーが拾う） / 'skipped'=対象外 / それ以外はルールバージョン。 */
    moderationVersion: text("moderation_version").default("legacy"),
    // NL検索(意味検索)用のプロフィール埋め込み。ソースは displayName+description に、あれば
    // botたん分析(nagiActorAnalyses.analysisJa)を連結したもの。EmbeddingWorker が生成し、
    // プロフィール編集・分析更新で NULL に戻して再生成する。
    embedding: vector("embedding", { dimensions: 1024 }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_profiles_embedding_hnsw_idx").using(
      "hnsw",
      t.embedding.op("vector_cosine_ops"),
    ),
    index("nagi_profiles_display_name_trgm_idx").using(
      "gin",
      t.displayName.op("gin_trgm_ops"),
    ),
  ],
);
/**
 * Nagi の利用登録。誰が Nagi の利用者かの正本は PDS ではなくここにある。
 *
 * PDS の profile は誰でも直接書けるので、登録の証拠にならない（2026-12-01 には Nagi を
 * 使っていないアカウントが site.standard.publication の url を Nagi に向けて記事を書き、
 * そのまま Nagi のブログとして載って botたんが返信していた）。行が入るのは、本人の
 * service auth 付きで com.suibari.nagi.register を呼んだときだけ。
 *
 * 取り込みは、この行が無い DID の作成・更新をすべて捨てる（削除は通す）。
 * 退会は「全データを削除」（deleteAccountData）がこの行ごと消す。
 */
export const nagiRegistrations = nagiSchema.table("registrations", {
  did: text("did").primaryKey(),
  /** 初めて登録した時刻。登録し直しても動かさない。 */
  registeredAt: timestamp("registered_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  /** 同意した利用規約の版。導入前からの利用者は 'legacy'。 */
  termsVersion: text("terms_version").notNull(),
  /** 登録時点の profile レコード（at://<did>/com.suibari.nagi.profile/self）。 */
  profileUri: text("profile_uri"),
});
/**
 * botたんが書いたユーザーの日記（com.suibari.nagi.diary）。本人だけが読む。
 * ポストではないのでタイムラインには一切出ず、通知と本人の日記ページからのみ参照する。
 * PDS には置かず、AppView にだけある（2026-09 以前に PDS へ書いた分は移行スクリプトで移す）。
 */
export const nagiDiaries = nagiSchema.table(
  "diaries",
  {
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    /** 書き手。bot 以外は取り込まない。 */
    did: text("did").notNull(),
    /** 日記の対象ユーザー。 */
    subjectDid: text("subject_did").notNull(),
    /** ユーザーのローカル日付 "YYYY-MM-DD"。 */
    diaryDate: text("diary_date").notNull(),
    text: text("text").notNull(),
    titleJa: text("title_ja"),
    titleEn: text("title_en"),
    emoji: text("emoji"),
    postCount: integer("post_count"),
    // その日の材料にこっそり投稿が1つ以上含まれていたかの記録。日記はどれも本人限定に
    // なったので、表示の出し分けには使わない。既存行は false のまま（バックフィルなし）。
    isPrivate: boolean("is_private").default(false).notNull(),
    langs: jsonb("langs"),
    recordCreatedAt: timestamp("record_created_at", {
      withTimezone: true,
    }).notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      "nagi_diaries_post_count_positive",
      sql`${t.postCount} IS NULL OR ${t.postCount} > 0`,
    ),
    uniqueIndex("nagi_diary_subject_date_idx").on(t.subjectDid, t.diaryDate),
    index("nagi_diary_subject_idx").on(t.subjectDid, t.diaryDate),
  ],
);

/** 本人だけに届けるDJ履歴。放送枠ごとに保持する。 */
export const nagiRadioTracks = nagiSchema.table("radio_tracks", {
  subjectDid: text("subject_did").notNull(),
  /** JST の YYYY-MM-DD-HH（08/14/20）。文字列順が時刻順になる。 */
  slotKey: text("slot_key").notNull(),
  status: text("status").notNull(),
  claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull(),
  title: text("title"),
  artist: text("artist"),
  commentJa: text("comment_ja"),
  commentEn: text("comment_en"),
  videoId: text("video_id"),
  videoTitle: text("video_title"),
  songUrl: text("song_url"),
  thumbnailUrl: text("thumbnail_url"),
  sourceUrl: text("source_url"),
  publishedAt: timestamp("published_at", { withTimezone: true }),
}, (t) => [
  primaryKey({ columns: [t.subjectDid, t.slotKey] }),
  index("nagi_radio_tracks_history_idx").on(t.subjectDid, t.slotKey),
  check("nagi_radio_tracks_status_check", sql`${t.status} IN ('pending', 'ready')`),
]);
/**
 * 本人が公開した放送枠（com.suibari.nagi.radio の索引）。ポストの引用カードはこれと
 * radio_tracks を突き合わせて作る。行があるのは「本人の ready な放送」と照合できたものだけ。
 */
export const nagiRadioShares = nagiSchema.table("radio_shares", {
  /** at://did/com.suibari.nagi.radio/{slotKey}。rkey は slotKey と同じ。 */
  uri: text("uri").primaryKey(),
  cid: text("cid").notNull(),
  did: text("did").notNull(),
  slotKey: text("slot_key").notNull(),
  indexedAt: timestamp("indexed_at", { withTimezone: true }).defaultNow().notNull(),
  /** 本人がレコードを消したら引用カードを出さない。 */
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (t) => [
  index("nagi_radio_shares_did_idx").on(t.did),
]);
export const nagiRadioReadStates = nagiSchema.table("radio_read_states", {
  subjectDid: text("subject_did").primaryKey(),
  lastSeenSlotKey: text("last_seen_slot_key").notNull(),
});
export const nagiNotifications = nagiSchema.table(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    recipientDid: text("recipient_did").notNull(),
    type: notificationType("type").notNull(),
    actorDid: text("actor_did").notNull(),
    subjectUri: text("subject_uri").notNull(),
    reasonUri: text("reason_uri").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    /**
     * 一覧で1件にまとめる単位。リアクションだけが持ち、同じ相手・同じ対象への
     * 最初の反応から5分間を同じ値にする（reactionNoticeLedger.groupId）。
     * null の行はそれ単独で1件。
     */
    groupKey: uuid("group_key"),
  },
  (t) => [
    uniqueIndex("nagi_notification_reason_idx").on(t.recipientDid, t.reasonUri),
    index("nagi_notification_inbox_idx").on(t.recipientDid, t.createdAt),
    index("nagi_notification_group_idx").on(t.recipientDid, t.groupKey),
  ],
);
/**
 * リアクション通知を一度出したことの記録。リアクションを外しても**消さない**。
 * 通知行はリアクションと一緒に消えるので、これが無いと付け外しのたびに
 * 新しい通知と Push が飛び、いたずらに使えてしまう。
 *
 * 同じ (受け手, 相手, 対象) の行は groupId でまとまり、グループの開始時刻は
 * min(notifiedAt)。行を消さないので、開始時刻は後から動かない。
 */
export const nagiReactionNoticeLedger = nagiSchema.table(
  "reaction_notice_ledger",
  {
    recipientDid: text("recipient_did").notNull(),
    actorDid: text("actor_did").notNull(),
    subjectUri: text("subject_uri").notNull(),
    /** nagiReactions.emojiKey と同じ（Unicode は NFC の文字、Bluemoji は URI）。 */
    emojiKey: text("emoji_key").notNull(),
    groupId: uuid("group_id").notNull(),
    notifiedAt: timestamp("notified_at", { withTimezone: true }).notNull(),
    /**
     * 受け手が既読にした時刻。updateSeen が通知行と同じ条件で付ける。
     * 付け直しの通知行はこれを引き継ぐので、未読は未読のまま、既読は既読のまま戻る。
     */
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({
      name: "reaction_notice_ledger_pk",
      columns: [t.recipientDid, t.actorDid, t.subjectUri, t.emojiKey],
    }),
    index("nagi_reaction_notice_actor_idx").on(t.actorDid),
    index("nagi_reaction_notice_subject_idx").on(t.subjectUri),
  ],
);
export const nagiTranslations = nagiSchema.table(
  "translations",
  {
    postUri: text("post_uri").notNull(),
    targetLang: text("target_lang").notNull(),
    text: text("text").notNull(),
    cacheVersion: integer("cache_version").default(1).notNull(),
    // "mt" = 翻訳モデルの出力。"authored" = botたん本人が生成した対訳の投入。
    // 投稿直後の英訳プリウォームが数秒遅れて完了するため、何もしないと MT が
    // シード済みの対訳を上書きしてしまう。authored は MT に上書きさせない
    // （generateAndCache の setWhere で守る）。
    source: text("source").default("mt").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.postUri, t.targetLang] })],
);
export const nagiIngestState = nagiSchema.table("ingest_state", {
  key: text("key").primaryKey(),
  cursor: bigint("cursor", { mode: "number" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
/**
 * API プロセスから indexer（取り込み・worker の1本）への依頼（#274）。
 *
 * API を分けた後は、照合の優先依頼やクライアントの再ビルドをプロセス内の関数呼び出しで
 * 渡せない。HTTP で渡すと indexer の再起動中に落ちるので、DB に積んで indexer が拾う。
 * 同じ依頼は (kind, subject) で1行にまとまる。indexer が止まっていても行は残る。
 *
 * - kind=reconcile: subject は DID。照合が済んだら消す（reconcileWorker）。
 * - kind=client_rebuild: subject は "article"、payload は理由。拾った時点で消す。
 */
export const nagiIndexerRequests = nagiSchema.table(
  "indexer_requests",
  {
    kind: text("kind").notNull(),
    subject: text("subject").notNull(),
    payload: text("payload"),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.subject] })],
);
export const nagiProcessedEvents = nagiSchema.table("processed_events", {
  id: text("id").primaryKey(),
  timeUs: bigint("time_us", { mode: "number" }).notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
export const nagiBotReplyJobs = nagiSchema.table(
  "bot_reply_jobs",
  {
    sourceUri: text("source_uri").primaryKey(),
    sourceCid: text("source_cid").notNull(),
    authorDid: text("author_did").notNull(),
    recordJson: jsonb("record_json").notNull(),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    replyUri: text("reply_uri"),
    score: integer("score"),
    lastError: text("last_error"),
    generationMode: nagiAiReplyMode("generation_mode"),
    limitReason: text("limit_reason"),
    modeDecidedAt: timestamp("mode_decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_bot_jobs_ready_idx").on(t.state, t.nextAttemptAt),
    index("nagi_bot_jobs_ai_quota_idx").on(
      t.authorDid,
      t.generationMode,
      t.modeDecidedAt,
    ),
  ],
);
/**
 * botたんの「最初の1件」リアクションの台帳（nagi_bot_server の nagiAutoReaction.ts）。
 *
 * botたんが返信・ゼンカツ総評を書いた直後に、絵文字を1つ付ける。送り主が見えるのは
 * 受け取った本人だけなので、第三者には「誰かが最初に反応した」ようにしか見えない。
 * 行は skipped / reacted / failed になっても残し、同じ subject を二度判定しない。
 *
 * scheduledAt / attempts / leaseExpiresAt は投稿後1〜6時間に遅らせていた頃の名残で、
 * いまは判定時刻を入れるだけ（attempts と lease は使わない）。
 */
export const nagiBotAutoReactions = nagiSchema.table(
  "bot_auto_reactions",
  {
    subjectUri: text("subject_uri").primaryKey(),
    subjectCid: text("subject_cid").notNull(),
    subjectDid: text("subject_did").notNull(),
    /**
     * "post" | "zenkatsu" | "welcome"。ブログ記事は投稿テーブルに入るので "post"。
     * "welcome" は Nagi への初投稿に付けたようこそ系の絵文字（nagiWelcome.ts）。
     */
    kind: text("kind").notNull(),
    /**
     * "processing" | "reacted" | "skipped" | "failed"。回収するワーカーが無いので既定値は持たせず、
     * 書き手に明示させる（省略して宙に浮いた行を作らない）。
     */
    state: text("state").notNull(),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    /** botたんのリアクションの URI。 */
    reactionUri: text("reaction_uri"),
    /** 付けた絵文字の表示上の値（":name:" か Unicode）。同じ人へ同じ絵文字を続けないために見る。 */
    emojiKey: text("emoji_key"),
    /** skipped の理由、または failed の最後のエラー。 */
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_bot_auto_reactions_ready_idx").on(
      t.state,
      t.scheduledAt,
      t.leaseExpiresAt,
    ),
    /** 同じ人へ直近に付けた絵文字を引くため。 */
    index("nagi_bot_auto_reactions_recipient_idx").on(
      t.subjectDid,
      t.state,
      t.updatedAt,
    ),
  ],
);
/**
 * Nagi の有料AI返信が Gemini へ実際に送信される直前の予約台帳。
 * サービス全体枠だけに使うため、DID・投稿URI・本文は保存しない。
 */
export const nagiAiReplyRequests = nagiSchema.table(
  "ai_reply_requests",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("nagi_ai_reply_requests_time_idx").on(t.requestedAt)],
);

/**
 * 未サインイン利用者へ返す、期限付きの全肯定ジョブ。
 *
 * 投稿の正本はブラウザの IndexedDB にあり、この表は返信を生成して端末へ渡す間だけの
 * 作業領域。DID や公開 URI は発行せず、accessToken はハッシュだけを保持する。
 */
export const nagiGuestAffirmationJobs = nagiSchema.table(
  "guest_affirmation_jobs",
  {
    id: uuid("id").primaryKey(),
    accessTokenHash: text("access_token_hash").notNull(),
    text: text("text").notNull(),
    language: text("language").notNull(),
    state: botJobState("state").default("pending").notNull(),
    reply: text("reply"),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_guest_affirmation_jobs_ready_idx").on(
      t.state,
      t.nextAttemptAt,
      t.leaseExpiresAt,
    ),
    index("nagi_guest_affirmation_jobs_expiry_idx").on(t.expiresAt),
  ],
);
/**
 * botたんの自動分析（プロフィールの「ひとこと」吹き出し）。did 単位で最新1件を upsert 保存する。
 * source='bluesky'（Nagi初回登録時、Bluesky投稿を分析）/ 'nagi'（Nagi投稿100到達ごと、Nagi投稿+リアクションを分析）。
 * 称号(currentTitle)には干渉しない（本文のみ）。閲覧者の lang で ja/en を出し分ける。
 */
export const nagiActorAnalyses = nagiSchema.table("actor_analyses", {
  did: text("did").primaryKey(),
  analysisJa: text("analysis_ja").notNull(),
  analysisEn: text("analysis_en").notNull(),
  // 以下4列は名刺カード用（prompt_version >= nagi-analysis-v2 で埋まる）。
  // v1 時代の既存行は NULL のままバックフィルしない（次の分析で自然に埋まる）。
  taglineJa: text("tagline_ja"),
  taglineEn: text("tagline_en"),
  tagsJa: text("tags_ja").array(),
  tagsEn: text("tags_en").array(),
  source: text("source").notNull(),
  postCountAt: integer("post_count_at"),
  model: text("model"),
  promptVersion: text("prompt_version"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  /**
   * 本人が名刺を非表示にした時刻（#406）。入っていれば、この行はどこにも出さない（プロフィール・
   * ホバー・ひとこと・人物検索の埋め込み）。行は消さない（削除は退会のときだけ）。
   * 名刺を再開しても null に戻さず、次に候補を「これにする」で選んだときに上書きされて戻る。
   * 読み書きは database の businessCard.ts を通す。
   */
  withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
});
/**
 * 名刺の候補（#406）。自動の分析はここへ書き、本人が「これにする」を選んだときだけ
 * actor_analyses（公開する名刺）へ写す。1人1件（最新だけ）。新しい候補ができたら置き換える。
 * 列は actor_analyses と同じ。id は「見ていた候補」と「いまの候補」が同じかを確かめるためのもの。
 */
export const nagiActorCardCandidates = nagiSchema.table("actor_card_candidates", {
  did: text("did").primaryKey(),
  id: uuid("id").defaultRandom().notNull(),
  analysisJa: text("analysis_ja").notNull(),
  analysisEn: text("analysis_en").notNull(),
  taglineJa: text("tagline_ja"),
  taglineEn: text("tagline_en"),
  tagsJa: text("tags_ja").array(),
  tagsEn: text("tags_en").array(),
  source: text("source").notNull(),
  postCountAt: integer("post_count_at"),
  model: text("model"),
  promptVersion: text("prompt_version"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
/**
 * 「おすすめの理由：〜」に出すテーマ。重心は 1024 次元のベクトルなので言葉を持たない。
 *
 * 出典は2つ:
 * - `theme`   … 本人の投稿からローカルLLMが抽出した話題（nagi_bot_server の NagiThemeWorker）
 * - `hashtag` … 本人が実際に付けたハッシュタグ。明示的に自分で選んだテーマなので併存させる
 *
 * **ここに埋め込みは持たせない。** 裸の語のベクトルは記事のベクトルと尺度が合わず
 * （実測で 0.91〜1.06 に潰れ、順位もほぼ乱数）、距離で突合すると平然と嘘の理由が出る。
 * 記事との突合はローカルLLMが nagi.news_reasons へ書き出す。
 */
export const nagiActorInterestKeywords = nagiSchema.table(
  "actor_interest_keywords",
  {
    did: text("did").notNull(),
    keyword: text("keyword").notNull(),
    /** "theme" | "hashtag" */
    source: text("source").notNull(),
    /** hashtag のとき、その語を付けた本人の投稿数。theme では null。 */
    postCount: integer("post_count"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.keyword] })],
);

/**
 * 全肯定ニュースの推薦に使う、ユーザーごとの広い関心ジャンル。
 *
 * actor_interest_keywords はプロフィールにも出す具体的な話題なので、そのまま残す。
 * 推薦では「作品名と記事見出し」のような細すぎる突合を避けるため、投稿群から別途
 * NEWS_INTEREST_GENRES の語彙へ一般化した結果だけをこの表へ保存する。
 */
export const nagiActorInterestGenres = nagiSchema.table(
  "actor_interest_genres",
  {
    did: text("did").notNull(),
    genre: text("genre").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.genre] })],
);
/**
 * おすすめの「興味の近さ」を測る材料のうち、Bluesky 由来のもの。
 *
 * Nagi の埋め込み済み投稿がまだ足りない新規登録者のために、登録時の分析で読んだ
 * Bluesky 投稿（返信・リポストを除く直近10件）の埋め込みだけを持つ。本文は持たない。
 * Nagi 投稿で測れるようになったら削除する（NagiThemeWorker）。
 */
export const nagiActorInterestProbes = nagiSchema.table(
  "actor_interest_probes",
  {
    did: text("did").notNull(),
    /** 材料の並び（0 が最新）。 */
    position: integer("position").notNull(),
    embedding: vector("embedding", { dimensions: 1024 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.position] })],
);
/**
 * 「この人の関心ジャンルのうち、この記事はどれに当たるか」のローカルLLM判定結果。
 *
 * リクエスト経路でLLMを呼ぶと直列キューが詰まるので、ワーカーが先に計算して置いておく
 * （モデレーションと同じ「保存してから判定」の形）。`genre` が NULL なら
 * 「どのジャンルにも当たらない」＝理由を出さない、という判定済みの記録。
 */
export const nagiNewsReasons = nagiSchema.table(
  "news_reasons",
  {
    did: text("did").notNull(),
    newsUri: text("news_uri").notNull(),
    /** 当たったジャンル。NULL は「当たらないと判定済み」。 */
    genre: text("genre"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.newsUri] })],
);
/**
 * 自動分析のリースキュー（nagiBotReplyJobs と同型）。エンキューは AppView ingest が担い、
 * 処理は nagi_bot_server の NagiAnalysisWorker が担う。id は冪等キー
 * （初回=`${did}#first` / 100到達=`${did}#nagi#${count}`）で二重投入を防ぐ。
 */
export const nagiAnalysisJobs = nagiSchema.table(
  "analysis_jobs",
  {
    id: text("id").primaryKey(),
    did: text("did").notNull(),
    source: text("source").notNull(),
    postCountAt: integer("post_count_at"),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("nagi_analysis_jobs_ready_idx").on(t.state, t.nextAttemptAt)],
);
// Web Push の購読。endpoint がプッシュサービス上の宛先で自然な一意キー。同一ユーザーが
// 複数デバイス/ブラウザから購読するため did ごとに複数行を持ちうる（did で索引）。
export const nagiPushSubscriptions = nagiSchema.table(
  "push_subscriptions",
  {
    endpoint: text("endpoint").notNull(),
    recipientDid: text("recipient_did").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    /** ブラウザ/PWAの1 installation。旧クライアント行は次回登録まで null のまま許容する。 */
    installationId: uuid("installation_id"),
    /** OAuthなしで同じ installation の購読だけを更新するbearer capabilityのSHA-256。 */
    capabilityHash: text("capability_hash"),
    /** 通知の文面の言語（"ja" | "en"）。登録時のクライアントのUI言語。null は日本語。 */
    locale: text("locale"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastConfirmedAt: timestamp("last_confirmed_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    invalidationReason: text("invalidation_reason"),
  },
  (t) => [
    // 同じ端末（endpoint）を、その端末で使った複数アカウントがそれぞれ購読する。
    primaryKey({ columns: [t.endpoint, t.recipientDid] }),
    index("nagi_push_subscription_did_idx").on(t.recipientDid),
    uniqueIndex("nagi_push_subscription_installation_idx")
      .on(t.installationId)
      .where(sql`${t.installationId} is not null`),
  ],
);
/**
 * ビューア単位のミュート。**他ユーザーに公開してはならない情報**なので、PDS レコード
 * （= listRecords で誰でも読める）にはせず AppView だけが持つ。所有者本人の getMutes
 * 以外からは決して外に出さないこと。ミュートは PDS に残らないので他アプリとは共有されず、
 * この DB を作り直すと失われる（Bluesky のミュートと同じトレードオフ）。
 */
export const nagiMutes = nagiSchema.table(
  "mutes",
  {
    muterDid: text("muter_did").notNull(),
    subjectType: muteSubjectType("subject_type").notNull(),
    /** actor なら対象の DID、tag なら小文字のハッシュタグ。 */
    subject: text("subject").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.muterDid, t.subjectType, t.subject] }),
    index("nagi_mutes_muter_idx").on(t.muterDid, t.subjectType),
  ],
);

/**
 * 運営が通報の通知から取った全体措置（nagi_client API-19・API-20）。BAN は持たない。
 * target_type と target_key:
 * - post: 投稿の URI。action は blur（全体にぼかす）か hide（全体非表示）。
 * - reaction: "<送り手DID> <投稿URI>"。その人がその投稿に付けたリアクションを、付け直しも含めて hide。
 * - emoji: Bluemoji の URI。hide（全体非表示）。
 * - emoji_author: 絵文字の作者の DID。hide（既存・今後の絵文字すべてを全体非表示）。
 *   全体非表示にする前の記録は exclude のまま残ることがあり、同じ扱いにする。
 * - emoji_comment: えもじずかんのコメントの URI。hide（全体非表示、#386）。
 * 投稿・絵文字・コメントは URI に結び付け、編集されても外れない。元に戻すと行を消す。
 * コメントの行とは独立していて、コメントの行が消えて取り込み直されても措置は残る。
 *
 * CHECK 制約の中身の違いは drizzle-kit push では反映されない（#350）。
 * emoji_comment を足した定義と、0111 の emoji_author hide は、本番ではオーナーが
 * 手で CHECK を張り替える（PR #391 本文の SQL。#350 へ吸収する記録）。
 */
export const nagiOperatorActions = nagiSchema.table(
  "operator_actions",
  {
    targetType: text("target_type").notNull(),
    targetKey: text("target_key").notNull(),
    action: text("action").notNull(),
    /** Discord で押した人。`tag (id)` 形式。 */
    actor: text("actor").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.targetType, t.targetKey] }),
    check(
      "nagi_operator_actions_target_check",
      sql`(${t.targetType} = 'post' AND ${t.action} IN ('blur', 'hide'))
        OR (${t.targetType} IN ('reaction', 'emoji', 'emoji_comment') AND ${t.action} = 'hide')
        OR (${t.targetType} = 'emoji_author' AND ${t.action} IN ('hide', 'exclude'))`,
    ),
  ],
);

/**
 * えもじずかんのコメントの索引（docs/emoji-explanation-records.md 7節、#386）。
 * 正本は書いた人の PDS の com.suibari.nagi.emojiExplanationComment。作りはゼンカツの作者の意図
 * （zenkatsu_submissions.note）に合わせ、判定が済むまで出さない。
 *
 * 表示してよいかは queries/emojiComments.ts の visibleEmojiComment 1か所で決める。
 * 出さないコメントも行は消さない（条件が戻ればまた出る）。消すのは本人の削除・退会・絵文字の削除だけ。
 */
export const nagiEmojiComments = nagiSchema.table(
  "emoji_comments",
  {
    /** at://<書いた人>/com.suibari.nagi.emojiExplanationComment/<tid>。 */
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    /** 書いた人。 */
    did: text("did").notNull(),
    /** 絵文字の URI（blue.moji.collection.item）。解説の版には結び付けない（決定3）。 */
    subjectUri: text("subject_uri").notNull(),
    /**
     * 本文。自動判定で却下しても消さない（moderation_rejected で出さない）。照合で取り込み直すたびに
     * 戻ってしまうのと、運営の解除で判定し直す材料を残すため。
     */
    text: text("text").notNull(),
    /** レコードの langs。翻訳の原文言語に使う。 */
    langs: text("langs").array(),
    /**
     * nagi-lexicon の emojiCommentTextStatus で数えた書記素の数。150を超える・0・バイト数の
     * 上限を超えるものは text_displayable が false になり、表示しない（7.4節）。
     */
    textGraphemes: integer("text_graphemes").notNull(),
    /** 長さの条件（emojiCommentTextStatus の ok）。SQL では書記素を数えられないので取り込み時に決める。 */
    textDisplayable: boolean("text_displayable").notNull(),
    /** レコードに書かれた値。書いた人のクライアントが付けるので、並びには使わない。 */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** AppView が最初に受け取った時刻。更新では変えない。 */
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    /**
     * 並べる時刻。created_at と最初に受け取った時刻の早いほう（7.3節）。未来の createdAt で
     * 先頭や末尾に居座れないようにする。更新では変えない。
     */
    sortAt: timestamp("sort_at", { withTimezone: true }).notNull(),
    moderationLabels: text("moderation_labels").array().default([]).notNull(),
    /** null=判定待ち（ワーカーが拾う）。それ以外はルールの版。 */
    moderationVersion: text("moderation_version"),
    /** 自動判定で却下した（決定7。label と同じく出さない）。 */
    moderationRejected: boolean("moderation_rejected").default(false).notNull(),
  },
  (t) => [
    // 絵文字ごとの一覧（書かれた順・カーソル）。
    index("nagi_emoji_comment_subject_idx").on(t.subjectUri, t.sortAt, t.uri),
    // 退会・照合で書いた人ごとに引く。
    index("nagi_emoji_comment_did_idx").on(t.did),
    // 判定待ちの回収（moderationWorker）。
    index("nagi_emoji_comment_pending_idx")
      .on(t.indexedAt)
      .where(sql`${t.moderationVersion} is null`),
  ],
);

/**
 * ホームに表示するユーザーの非公開リスト。PDS に置くと listRecords で関係が公開されるため、
 * AppView だけが持つ。owner 本人の認証済み API とホーム抽出条件以外から参照しないこと。
 *
 * v1 は owner ごとに1リスト。将来複数リスト化するときは list_id を追加し、既存行を既定の
 * ホームリストへ移す。相互性・承認・通知を持たない一方向の表示設定である。
 */
export const nagiPrivateListMembers = nagiSchema.table(
  "private_list_members",
  {
    ownerDid: text("owner_did").notNull(),
    memberDid: text("member_did").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerDid, t.memberDid] }),
    check(
      "private_list_members_not_self",
      sql`${t.ownerDid} <> ${t.memberDid}`,
    ),
    index("nagi_private_list_owner_idx").on(t.ownerDid, t.createdAt),
    index("nagi_private_list_member_idx").on(t.memberDid),
  ],
);

/**
 * 本人だけが見られるブックマークフォルダ。PDS へ置くと保存対象が公開されるため、
 * private_list_members と同じく AppView だけが保持する。
 */
export const nagiBookmarkFolders = nagiSchema.table(
  "bookmark_folders",
  {
    // UUID はフォルダ全体で一意。所有権は全操作で ownerDid と合わせて検証する。
    id: uuid("id").defaultRandom().primaryKey(),
    ownerDid: text("owner_did").notNull(),
    name: text("name").notNull(),
    isDefault: boolean("is_default").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("nagi_bookmark_folders_default_idx")
      .on(t.ownerDid)
      .where(sql`${t.isDefault} = true`),
    index("nagi_bookmark_folders_owner_idx").on(t.ownerDid, t.createdAt),
  ],
);

/** URI だけを保持し、本文/CID のスナップショットは保存しない。 */
export const nagiBookmarks = nagiSchema.table(
  "bookmarks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerDid: text("owner_did").notNull(),
    folderId: uuid("folder_id").notNull(),
    subjectUri: text("subject_uri").notNull(),
    subjectType: text("subject_type").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.folderId],
      foreignColumns: [nagiBookmarkFolders.id],
      name: "nagi_bookmarks_folder_fk",
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    uniqueIndex("nagi_bookmarks_owner_subject_idx").on(
      t.ownerDid,
      t.subjectUri,
    ),
    index("nagi_bookmarks_owner_created_idx").on(t.ownerDid, t.createdAt, t.id),
    index("nagi_bookmarks_subject_idx").on(t.subjectUri),
    check(
      "nagi_bookmarks_subject_type_check",
      sql`${t.subjectType} IN ('post', 'news', 'diary')`,
    ),
  ],
);

/** 最後に使ったブックマークフォルダ。本人の端末間だけで同期する。 */
export const nagiBookmarkPreferences = nagiSchema.table(
  "bookmark_preferences",
  {
    did: text("did").primaryKey(),
    lastFolderId: uuid("last_folder_id").references(
      () => nagiBookmarkFolders.id,
      {
        onDelete: "set null",
      },
    ),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("nagi_bookmark_preferences_updated_idx").on(t.updatedAt)],
);

/**
 * 本人限定の投稿下書き。画像やサムネイルのバイナリは保存しない。
 * content は AppView が検証したテキスト・参照情報だけを保持する。
 */
export const nagiDrafts = nagiSchema.table(
  "drafts",
  {
    id: uuid("id").primaryKey(),
    ownerDid: text("owner_did").notNull(),
    content: jsonb("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("nagi_drafts_owner_updated_idx").on(t.ownerDid, t.updatedAt)],
);

/** 投稿・翻訳に関するアカウント設定。UI言語とテーマは端末設定のまま。 */
export const nagiLanguagePreferences = nagiSchema.table(
  "language_preferences",
  {
    did: text("did").primaryKey(),
    postLanguage: text("post_language").notNull(),
    translationLanguage: text("translation_language").notNull(),
    translationProvider: text("translation_provider").notNull(),
    autoTranslate: boolean("auto_translate").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("nagi_language_preferences_updated_idx").on(t.updatedAt)],
);

/** モデレーションラベルの表示方法。本人の端末間だけで同期する。 */
export const nagiModerationPreferences = nagiSchema.table(
  "moderation_preferences",
  {
    did: text("did").primaryKey(),
    automatic: text("automatic").notNull(),
    selfAi: text("self_ai").notNull(),
    selfNsfw: text("self_nsfw").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      "nagi_moderation_preferences_values_check",
      sql`${t.automatic} IN ('warn', 'hide', 'ignore') AND ${t.selfAi} IN ('warn', 'hide', 'ignore') AND ${t.selfNsfw} IN ('warn', 'hide', 'ignore')`,
    ),
    index("nagi_moderation_preferences_updated_idx").on(t.updatedAt),
  ],
);
/**
 * 通知設定（種別ごとの list / push）。端末をまたいで同期し、AppView が通知一覧と
 * プッシュ配信の両方で参照する。中身は NotificationPreferences（nagi-lexicon）で、
 * 省略したカテゴリは既定（両方 true）。putPreferences で丸ごと置き換え、updatedAt の後勝ち。
 */
export const nagiNotificationPreferences = nagiSchema.table(
  "notification_preferences",
  {
    did: text("did").primaryKey(),
    preferences: jsonb("preferences").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
);

/**
 * 本人の非公開データ（ミュート・非公開リスト・ブックマーク・下書き・同期設定）の正本の置き場所。
 * 行が無い＝appview（従来どおり AppView が正本）。docs/atproto-spaces-migration.md。
 *
 * storage が migrating / space のあいだ、AppView の従来の書き込み API はその種類の
 * データを受け付けない（423 / 409）。古いタブが AppView にだけ書いて PDS と分岐するのを防ぐため。
 * 読み取りは保存先によらず同じテーブル（space から取り込んだコピー）を見る。
 *
 * 行は消さずに appview へ戻す。space は本人の PDS の持ち物なので、AppView からは消さない。
 */
export const nagiPrivateSpaces = nagiSchema.table(
  "private_spaces",
  {
    did: text("did").primaryKey(),
    storage: text("storage").notNull(),
    /** at:space/<did>/com.suibari.nagi.private/self。appview に戻しても残す（次回の再開用）。 */
    spaceUri: text("space_uri").notNull(),
    /** storage を最後に変えた時刻。移行が途中で止まった人を見つけるのにも使う。 */
    changedAt: timestamp("changed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    /**
     * space host（本人の PDS）へ登録した通知の token。notifySpaceUpdate / confirmRegistration の
     * 本文に載って届くので、これで誰の space の通知かを引き、他人の通知を受け付けない。
     * 登録は (endpoint, token) で識別されるので、再認可でも同じ値を使い続ける。
     */
    notifyToken: text("notify_token").notNull(),
    /** 最後に取り込んだ space repo の rev。同じなら getRepo を省く。 */
    syncedRev: text("synced_rev"),
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    /** 通知が来たのに credential が切れていて取り込めていない。次の受け渡しで取り込む。 */
    dirtyAt: timestamp("dirty_at", { withTimezone: true }),
    /** 直近の同期の失敗理由。運用確認用。 */
    lastError: text("last_error"),
    /** 直近の取り込みで検証に通らず飛ばしたレコード数。 */
    skippedRecords: integer("skipped_records").default(0).notNull(),
    /**
     * botたんの自動機能の ON/OFF とアクティビティ解析の停止期間（#421）も space へ移し、照合が一致した時刻。
     * null のあいだは storage が space でも設定の正本は AppView の表で、取り込みは space の設定を読まない
     * （段階移行前の人の OFF が、空の space で消えないようにする）。appview に戻すと null に戻す。
     */
    settingsMovedAt: timestamp("settings_moved_at", { withTimezone: true }),
    /**
     * space への書き込みに失敗したクライアントから AppView が受け付けた OFF（キー → 受け付けた時刻の ISO 文字列）。
     * space にその時刻以降の記録が入るまで、取り込みは止めた状態を優先する。
     */
    pendingFeatureOffs: jsonb("pending_feature_offs")
      .$type<Record<string, string>>()
      .default({})
      .notNull(),
    /** 直近の取り込みで、停止期間が上限を超えたため古い側から1つに束ねた期間の数。 */
    bundledPausePeriods: integer("bundled_pause_periods").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    check(
      "nagi_private_spaces_storage_check",
      sql`${t.storage} IN ('appview', 'migrating', 'space')`,
    ),
    index("nagi_private_spaces_storage_idx").on(t.storage, t.changedAt),
    uniqueIndex("nagi_private_spaces_notify_idx").on(t.spaceUri, t.notifyToken),
  ],
);

/**
 * 全肯定カード（1日1回引けるトレカ）の「世界に1枚」の実体。
 *
 * **PDS レコードにはしない**（ミュートと同じ判断だが理由は別）。ガチャ結果をユーザー自身の
 * repo に置くと、クライアントが createRecord で AAR を自作できてしまい非改竄性が保てない。
 * またおすそわけボードの受け渡しは2つの repo にまたがるため原子的に行えない。よって AppView が
 * 権威を持つ。この DB を作り直すと所持カードは失われる。
 *
 * 行は「1人×1種」の集合で、枚数は duplicate_count が持つ。1枚単位の実体ではないので、
 * owner_did を差し替えて受け渡すことはできない（相手が同じカードを持っていれば一意索引に衝突し、
 * だぶりの1枚だけを渡すこともできない）。受け渡しは「渡す側の duplicate_count を減らし、
 * 受け取る側の行を作る」を1トランザクションで行う（docs/zenkatsu.md 13章）。
 * どのカードかは (card_volume, card_number) で決まり、shared-configs の cards_v{n}.json を指す。
 * **一度リリースした番号は変更禁止**（振り直すとこの列の指す先が変わる）。
 *
 * card_volume = 0 は記念日カードの段。ガチャではなくその日ログインした人に配るもので、
 * card_number = 西暦 * 100 + slot（shared-configs の ANNIVERSARY_SLOTS）。下の一意索引が
 * そのまま「同じ記念日は1年に1枚」を強制するので、記念日は card_draws を使わない。
 */
export const nagiCardInstances = nagiSchema.table(
  "card_instances",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** カード段。cards_v{volume}.json に対応。 */
    cardVolume: integer("card_volume").notNull(),
    /** 段内の通し番号。定義本体（名前/フレーバー/ATK）は JSON 側が真実源で DB には持たない。 */
    cardNumber: integer("card_number").notNull(),
    /** 所有者。受け渡しでも書き換えない（受け取る側には新しい行を作る）。 */
    ownerDid: text("owner_did").notNull(),
    /**
     * この行を最初に得た人。行は受け渡しで所有者が変わらないので owner_did と常に同じ。
     * ボードから受け取ったカードの出どころは received_from_did が持つ。
     */
    firstOwnerDid: text("first_owner_did").notNull(),
    /** 引いた瞬間に botたんが付けるコメント。NULL = まだ生成待ち（UI はコメント無しで表示）。 */
    commentJa: text("comment_ja"),
    commentEn: text("comment_en"),
    commentModel: text("comment_model"),
    commentPromptVersion: text("comment_prompt_version"),
    /** 所持枚数（初回=1）。ゼンカツの在庫で、4枚目以降はおすそわけボードに置ける。 */
    duplicateCount: integer("duplicate_count").default(1).notNull(),
    /**
     * 累計枚数（docs/zenkatsu.md 13.11）。2026-12 の導入後に自分で引いた枚数と、ボードで初めて
     * 受け取った1枚を数える。置いても減らさない。導入前の所持は埋め戻さず 0 から始める。
     */
    drawnTotal: integer("drawn_total").default(0).notNull(),
    /**
     * 記念日カード（card_volume = 0）のうち、ユーザーが自分で登録した記念日の名前。
     * 受け取った時点の名前を焼き付けるので、あとで本人が改名しても過去のカードは変わらない。
     * プリセット祝日と Nagi 登録記念日は NULL で、名前は card_number の slot から引く。
     */
    anniversaryLabel: text("anniversary_label"),
    /**
     * おすそわけボードから受け取ったカードの提供者。常設棚の AAR は botたん の DID。
     * NULL = 自分で引いた。ボードからは未所持のカードしか取れないので、行を作った経路が
     * そのまま「〜からもらった」になり、あとで同じカードを引き直しても書き換えない。
     * 提供者が退会したら RECEIVED_FROM_ANONYMOUS に置き換える。
     */
    receivedFromDid: text("received_from_did"),
    /** 所有者がこのカードを最後に手にした時刻（引き直し・受け取りで更新される）。 */
    acquiredAt: timestamp("acquired_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // コレクションは「集合」。同種を引き直しても行は増やさず duplicate_count を上げる。
    // 先頭が owner_did なので、コレクション一覧の owner_did 検索もこの索引で足りる。
    uniqueIndex("nagi_card_instance_owner_card_idx").on(
      t.ownerDid,
      t.cardVolume,
      t.cardNumber,
    ),
  ],
);

/** 退会した提供者の代わりに received_from_did / donor_did へ入れる印。DID ではない。 */
export const RECEIVED_FROM_ANONYMOUS = "anonymous";

/**
 * おすそわけボードの在庫（docs/zenkatsu.md 13章）。提供者ごとに枚数を持つ。
 *
 * 1枚ずつの行にしないのは、まとめ置きで数百枚が一度に来るから。受け取るときは
 * 提供者を枚数で重み付けして選ぶので、1枚ずつが等しく選ばれる。表示は「ある／ない」だけ。
 */
export const nagiCardBoardStock = nagiSchema.table(
  "card_board_stock",
  {
    donorDid: text("donor_did").notNull(),
    cardVolume: integer("card_volume").notNull(),
    cardNumber: integer("card_number").notNull(),
    count: integer("count").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.donorDid, t.cardVolume, t.cardNumber] }),
    // 受け取り時にカードごとの在庫行をまとめてロックする。
    index("nagi_card_board_stock_card_idx").on(t.cardVolume, t.cardNumber),
    check("nagi_card_board_stock_count_check", sql`${t.count} >= 0`),
  ],
);

/**
 * ほしい宣言（docs/zenkatsu.md 13.12）。未所持のカードにだけ付き、引くか受け取ったら消す。
 * ボードには「自分以外に付けた人がいるか」の真偽値だけを返し、人数と DID は出さない。
 */
export const nagiCardWants = nagiSchema.table(
  "card_wants",
  {
    did: text("did").notNull(),
    cardVolume: integer("card_volume").notNull(),
    cardNumber: integer("card_number").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.did, t.cardVolume, t.cardNumber] }),
    index("nagi_card_wants_card_idx").on(t.cardVolume, t.cardNumber),
  ],
);

/**
 * Ƶ の残高。受け取りの二重払いを防ぐため、使う側はこの行を FOR UPDATE で押さえる。
 * 本人にだけ見せる（公開すると比べ合いになる。docs/zenkatsu.md 1章）。
 */
export const nagiZennyBalances = nagiSchema.table(
  "zenny_balances",
  {
    did: text("did").primaryKey(),
    balance: integer("balance").default(0).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [check("nagi_zenny_balances_balance_check", sql`${t.balance} >= 0`)],
);

/**
 * Ƶ の台帳。残高の内訳と、受け取り通知の宛先（counterparty_did = 選ばれた提供者）を残す。
 * はじめての Ƶ（welcome）は1人1回だけで、部分一意索引がそれを担保する。
 */
export const nagiZennyLedger = nagiSchema.table(
  "zenny_ledger",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    did: text("did").notNull(),
    delta: integer("delta").notNull(),
    reason: zennyLedgerReason("reason").notNull(),
    /** 置いた・受け取ったカード。welcome では NULL。 */
    cardVolume: integer("card_volume"),
    cardNumber: integer("card_number"),
    /** 置いた・受け取った枚数。 */
    quantity: integer("quantity").default(1).notNull(),
    /** take では選ばれた提供者、shelf では botたん。 */
    counterpartyDid: text("counterparty_did"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_zenny_ledger_did_idx").on(t.did, t.createdAt),
    uniqueIndex("nagi_zenny_ledger_welcome_idx")
      .on(t.did)
      .where(sql`${t.reason} = 'welcome'`),
  ],
);

/**
 * 日次ドローの記録。(did, draw_date, draw_source) の一意索引が通常枠とリアクション枠を
 * それぞれ1日1回に強制する（同時押しでも各枠1枚に収束する）。
 * draw_date は JST 4:00 始まりの "YYYY-MM-DD"（shared-configs の cardDrawDate が算出）。
 */
export const nagiCardDraws = nagiSchema.table(
  "card_draws",
  {
    did: text("did").notNull(),
    drawDate: text("draw_date").notNull(),
    drawSource: cardDrawSource("draw_source").default("my_nagi").notNull(),
    /** リアクション枠を解放した本人所有の reaction AT-URI。通常枠では null。 */
    triggerUri: text("trigger_uri"),
    cardVolume: integer("card_volume").notNull(),
    cardNumber: integer("card_number").notNull(),
    /**
     * 引き当てた実体。日次ロックを先に取る必要があるので insert 時点では未確定で、
     * 同一トランザクション内の直後に埋める（= 実際に NULL のまま残ることはない）。
     */
    instanceId: uuid("instance_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  // 新規列を含む複合PKは drizzle-kit push が列追加前に適用して失敗するため、
  // 同等の排他保証を列追加後に作られる一意索引で持つ。
  (t) => [
    uniqueIndex("nagi_card_draw_did_date_source_idx").on(
      t.did,
      t.drawDate,
      t.drawSource,
    ),
    check(
      "card_draws_reaction_trigger_check",
      sql`(${t.drawSource} = 'my_nagi' AND ${t.triggerUri} IS NULL) OR (${t.drawSource} = 'reaction' AND ${t.triggerUri} IS NOT NULL)`,
    ),
  ],
);

/**
 * DID をまだ持たない端末が引いた「今日の1枚」。端末の秘密値は生で保存せずハッシュだけを持つ。
 * expires_at は通常カードと同じ JST 4:00 境界で、期限を越えた行は次の抽選時に削除する。
 * サインイン後は同日の my_nagi 枠へ同じカードを移し、claimed_by_did を記録して再利用を防ぐ。
 */
export const nagiGuestCardDraws = nagiSchema.table(
  "guest_card_draws",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    deviceTokenHash: text("device_token_hash").notNull(),
    drawDate: text("draw_date").notNull(),
    cardVolume: integer("card_volume").notNull(),
    cardNumber: integer("card_number").notNull(),
    claimedByDid: text("claimed_by_did"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("nagi_guest_card_draw_device_date_idx").on(
      t.deviceTokenHash,
      t.drawDate,
    ),
    index("nagi_guest_card_draw_expiry_idx").on(t.expiresAt),
  ],
);

/**
 * botたんコメント生成のリースキュー（nagiAnalysisJobs と同型）。
 * エンキューは AppView の drawCard、処理は nagi_bot_server の NagiCardCommentWorker。
 * instance_id が主キーなので、同じ1枚に対するジョブは常に1件（引き直しでも上書き）。
 */
export const nagiCardCommentJobs = nagiSchema.table(
  "card_comment_jobs",
  {
    instanceId: uuid("instance_id").primaryKey(),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_card_comment_jobs_ready_idx").on(t.state, t.nextAttemptAt),
  ],
);

/**
 * おるすばんbotたん（#423）。閲覧者1人につき、まだ「わかった」を押していない要約を最大1件だけ持つ。
 *
 * 置き場所はサーバー DB（公開レコードにも Spaces にも置かない）。理由:
 * - 中身は、AppView がその閲覧者のために読める範囲（ホームTLと同じ可視性）から作った他人の投稿の URI で、
 *   公開すると「誰が誰をホームに入れているか」と、閲覧者だけが見られる投稿の存在が漏れる。
 * - 投稿の削除・公開範囲の変更・ホームからの除外を、表示のたびに AppView 側で当て直す必要がある。
 * - いつでも作り直せる一時的なもので、本人のデータの正本ではない。「わかった」で行ごと消す。
 *
 * items は選ばれたグループの一覧（services/homeDigest の HomeDigestStoredItem）。本文は持たない。
 */
export const nagiHomeDigests = nagiSchema.table(
  "home_digests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    viewerDid: text("viewer_did").notNull(),
    /** この要約が覆う範囲（coveredFrom < indexed_at <= coveredUntil）。 */
    coveredFrom: timestamp("covered_from", { withTimezone: true }).notNull(),
    coveredUntil: timestamp("covered_until", { withTimezone: true }).notNull(),
    items: jsonb("items").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    /** Push を送った時刻。送らないと決めた（設定で止めている・端末が無い）ときも入れる。 */
    pushedAt: timestamp("pushed_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("nagi_home_digests_viewer_idx").on(t.viewerDid)],
);

/**
 * おるすばんbotたんの「どこまで見たか」と Push の記録。次の要約の範囲と条件はここから数える。
 * 置き場所がサーバー DB なのは、条件の判定を AppView のワーカーが行うため（本人がいないときに読む）。
 *
 * 「見た」は、ホームTLを開いた（getHomeTimeline の先頭を読んだ）か、要約の「わかった」を押したこと。
 * 行が無い人（機能を入れてからまだホームを開いていない人）には要約を作らない。
 */
export const nagiHomeDigestStates = nagiSchema.table("home_digest_states", {
  viewerDid: text("viewer_did").primaryKey(),
  /** ここまでの投稿は見た。次の要約はこれより後の投稿だけから選ぶ（範囲に上限は置かない）。 */
  seenUntil: timestamp("seen_until", { withTimezone: true }).notNull(),
  /** 最後に見た時刻。「3時間以上」の起点で、Push を続けて送らない判定にも使う。 */
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull(),
  /** 最後に Push を送った時刻。これより後に見ていなければ、次の Push は送らない。 */
  lastPushedAt: timestamp("last_pushed_at", { withTimezone: true }),
  /** 最後に Push を送った日（閲覧者のタイムゾーンでの YYYY-MM-DD）。1日1回の判定に使う。 */
  lastPushDate: text("last_push_date"),
});

/** 年表の既読は年ごとの内容ハッシュを上書きする。過去の版は蓄積しない。 */
export const nagiChronicleReadYears = nagiSchema.table(
  "chronicle_read_years",
  {
    did: text("did").notNull(),
    year: integer("year").notNull(),
    revision: text("revision").notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.year] })],
);

/**
 * 端末をまたいで同期する「ここまで読んだ」位置。my Nagi の各セクションのドットに使う。
 * ミュートや非公開リストと同じく、PDS レコードにすると「いつ何を読んだか」が公開されて
 * しまうので AppView だけが持ち、認証した本人にしか返さない。
 *
 * 書き込みは単調（monotonic）。(indexed_at, uri) が現在値より進むときだけ更新するため、
 * 復帰の遅れた端末が古い位置を送っても既読が巻き戻らず、端末間のロックが要らない。
 */
export const nagiReadPositions = nagiSchema.table(
  "read_positions",
  {
    did: text("did").notNull(),
    /** "bot" | "community" | "list" | "channels" | "news"。将来の追加に備えて text のまま。 */
    section: text("section").notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true }).notNull(),
    uri: text("uri").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  // 主キーがそのまま「本人の全セクションを引く」索引なので、追加の索引は要らない。
  (t) => [primaryKey({ columns: [t.did, t.section] })],
);

/**
 * お気に入り絵文字パレット。順序のある1本の配列で、部分マージに意味が無いため
 * updated_at による後勝ち（last-write-wins）で丸ごと差し替える。
 * choices はクライアントの localStorage と同じ形（ReactionChoice[]）をそのまま入れる。
 */
/**
 * botたんに呼んでほしい名前。
 *
 * これが無かった頃、botたんは displayName から毎回勝手に愛称を作り、同じ相手の
 * 呼び方が数日のうちに何通りにも揺れた。本人が訂正しても、その訂正を「改名依頼」と
 * 誤解してさらに悪化し、離脱につながった実例がある。
 * displayName 固定にしてブレは止めたが、本人が別の呼び名を望んだときに応える先がここ。
 *
 * **PDS レコードにはしない。** 呼び名は他人に見せる情報ではないうえ、
 * permission-set の再公開コストに見合わない（お気に入り絵文字と同じ判断）。
 *
 * DID をキーにしているので Bluesky 側のリプライからも同じ行を引ける。
 * 書き込むのは Nagi の設定画面（AppView の preferences）だけ。
 *
 * source は由来。manual = 設定画面で本人が入力。declared = 会話から判定して
 * 書いていたころの行（2026-12-04 廃止）。画像だけの投稿から「怒った」を
 * 呼び名として拾うなど判定が安定しなかったため、会話からは書かない。
 * model / prompt_version は declared の行がどの判定で入ったかを追うために残している。
 */
export const nagiPreferredNames = nagiSchema.table("preferred_names", {
  did: text("did").primaryKey(),
  name: text("name").notNull(),
  source: text("source").notNull(),
  model: text("model"),
  promptVersion: text("prompt_version"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * プロフィールに出す「使っているアプリ」（nagi_client PROFILE-13）。
 *
 * last_used は { アプリID: 最後に使った日時（ISO） }。AppView の判定ワーカーが本人の PDS の
 * 公開レコードを読んで書く。中身そのものは持たない。3行日記は posts に取り込み済みなので入れない。
 * hidden は本人の「表示しない」の設定で、ワーカーは書き換えない。
 */
export const nagiActorApps = nagiSchema.table("actor_apps", {
  did: text("did").primaryKey(),
  hidden: boolean("hidden").default(false).notNull(),
  lastUsed: jsonb("last_used")
    .$type<Record<string, string>>()
    .default({})
    .notNull(),
  /** 本人が選んだ、アプリごとの表示の有無。無いアプリは既定に従う。ワーカーは書き換えない。 */
  choices: jsonb("choices")
    .$type<Record<string, boolean>>()
    .default({})
    .notNull(),
  /** 最後に判定を試した時刻。読めなかったときも進める。null はまだ一度も試していない。 */
  checkedAt: timestamp("checked_at", { withTimezone: true }),
});

export const nagiEmojiFavorites = nagiSchema.table("emoji_favorites", {
  did: text("did").primaryKey(),
  choices: jsonb("choices").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * お気に入りタグ（投稿画面のタグパレット）。正規形（# なし小文字）の配列で、順序がそのまま表示順。
 * 絵文字と同じく1本の配列なので updated_at による後勝ち。性質の違う設定と updated_at を
 * 共有しないよう、絵文字やタブとは別の行にする。
 */
export const nagiTagFavorites = nagiSchema.table("tag_favorites", {
  did: text("did").primaryKey(),
  tags: jsonb("tags").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * フィードのタブ構成（並び順と、追加したチャンネル/検索タブ）。
 * お気に入り絵文字と同じく順序のある1本の配列なので updated_at による後勝ち。
 * 絵文字と同居させないのは、性質の違う2つの設定が1行の updated_at を共有すると
 * 片方の更新でもう片方の後勝ち判定が壊れるため。
 * 行が無い＝一度もカスタムしていない（クライアントは既定タブを使う）。
 */
export const nagiFeedTabs = nagiSchema.table("feed_tabs", {
  did: text("did").primaryKey(),
  tabs: jsonb("tabs").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * 全肯定ニュースの取得クエリを寄せるための、みんなの関心ジャンル。
 *
 * bot_memory の印象語（作品名・固有名詞）をローカルLLMがジャンルへ一般化した結果を置く。
 * 作品名ではなく「アニメ」のようなジャンルが入る表。取得は広く、選択は細かく、という分担で、
 * 個々の記事が誰に届くかは news_reasons と埋め込み最近傍が決める。
 *
 * 行はワーカーが全入れ替えする（関心は入れ替わるので、古いジャンルを残さない）。
 * ただし last_used_at は入れ替えても持ち越す。消してしまうと、毎回スコア最上位の
 * ジャンルだけが選ばれ続けて回らなくなる。
 */
export const nagiNewsInterestTopics = nagiSchema.table(
  "news_interest_topics",
  {
    /** bot-brain の NEWS_INTEREST_TOPICS に載っているジャンル名だけが入る。 */
    topic: text("topic").primaryKey(),
    /** そのジャンルへ寄せられた印象語の重みの合計。取得の優先順位。 */
    score: integer("score").default(0).notNull(),
    /** そのジャンルへ寄せられた印象語の数。運用確認用。 */
    labelCount: integer("label_count").default(0).notNull(),
    /** 直近でこのジャンルを取得に使った時刻。NULL は未使用。 */
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    /** 直近の取得で粗選別を通った件数。空振りが続くジャンルを見つけるため。 */
    lastAcceptedCount: integer("last_accepted_count"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("nagi_news_interest_topics_pick_idx").on(t.lastUsedAt, t.score)],
);

/**
 * ゼンカツ！（1日1回、お題に手持ちのカード1〜3枚で答える遊び）。
 * 設計の経緯と理由は docs/zenkatsu.md を参照。
 *
 * 提出そのものは**ユーザー自身の PDS レコード**（com.suibari.nagi.zenkatsu）で、
 * ここにあるのはその索引。ドローと違い、提出は「既に所持している札を参照するだけ」なので、
 * 所持・お休み・1日1回のすべてを AppView が取り込み時に照合して弾ける
 * （ドローは乱数から価値を生むので照合先が無く、PDS 権威にできない。card_instances 参照）。
 */

/**
 * その日のお題を不変に焼き付ける。
 *
 * お題を「日付 % お題数」で都度計算すると、**themes_v{n}.json にお題を足した瞬間に
 * 過去の日のお題が全部ずれる。** 日付パーマリンクでさかのぼれる仕様なのでアーカイブの破壊になる
 * （リリース済みのカード番号を変更禁止にしているのと同じクラスの問題）。
 *
 * その日を初めて開いたときに INSERT ... ON CONFLICT DO NOTHING で確定させる。以後は変えない。
 */
export const nagiZenkatsuDaily = nagiSchema.table("zenkatsu_daily", {
  /** JST 4:00 始まりの "YYYY-MM-DD"（shared-configs の cardDrawDate が算出）。 */
  themeDate: text("theme_date").primaryKey(),
  /** お題の段。themes_v{volume}.json に対応。 */
  themeVolume: integer("theme_volume").notNull(),
  /** 段内の通し番号。定義本体（本文・追い風）は JSON 側が真実源。 */
  themeNumber: integer("theme_number").notNull(),
  assignedAt: timestamp("assigned_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/** ユーザーの PDS にある提出レコードの索引。1人1日1件。 */
export const nagiZenkatsuSubmissions = nagiSchema.table(
  "zenkatsu_submissions",
  {
    /** at://did/com.suibari.nagi.zenkatsu/{themeDate}。rkey が日付なので repo 側でも1日1本。 */
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    did: text("did").notNull(),
    themeDate: text("theme_date").notNull(),
    /** 提出時点のお題を焼き付ける（zenkatsu_daily と同じ値。表示のたびに join しないため）。 */
    themeVolume: integer("theme_volume").notNull(),
    themeNumber: integer("theme_number").notNull(),
    /** botたんの総評。NULL = 生成待ち（UI はコメント無しで先に記録を出す）。 */
    commentJa: text("comment_ja"),
    commentEn: text("comment_en"),
    commentModel: text("comment_model"),
    commentPromptVersion: text("comment_prompt_version"),
    /**
     * 作者の意図（レコードの note）。公開される自由記述なので投稿と同じ自動判定に載せる。
     * 判定で却下されたら NULL に戻す（札と総評は残す）。
     */
    note: text("note"),
    /** note の言語（レコードの langs）。翻訳の原文言語に使う。 */
    noteLangs: text("note_langs").array(),
    noteModerationLabels: text("note_moderation_labels").array().default([]).notNull(),
    /**
     * null=判定待ち（ワーカーが拾う） / 'skipped'=note 無し / それ以外はルールバージョン。
     * **note 付きの提出は判定が済むまで総評ジョブを作らない**（未判定の文を LLM に渡さない）。
     */
    noteModerationVersion: text("note_moderation_version").default("legacy"),
    /**
     * サーバ側で決定論的に計算した「読み」のラベル（追い風の枚数、編成の傾向、初登板など）。
     * 量子化モデルに算術をさせないためにプロンプトへ渡すものだが、
     * ニュースの選別（isHighlight）と記録表示でも使い回すので保存する。
     */
    reading: jsonb("reading").notNull(),
    /** ニュースタブに載せるか。reading から決まる。 */
    isHighlight: boolean("is_highlight").default(false).notNull(),
    /**
     * 隠し得点（1.00 = 100 の整数）。**プレイヤーには絶対に見せない。**
     * 用途は翌朝の「今日のナギカツ部長」の候補を数件に絞ることだけで、合計点も順位も出さない。
     * ATK/DEF は意図的に入れていない（入れると低レアが完全に死ぬ。docs/zenkatsu.md 5章）。
     */
    score: integer("score").default(100).notNull(),
    /** 成立したコンボ（combos_v{n}.json の {volume, id}）。リザルトと発見記録に使う。 */
    combos: jsonb("combos").default([]).notNull(),
    /** レコードに書かれた値。表示用。ユーザーが自由に書けるので並び順には使わない。 */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /**
     * 本人がレコードを消した時刻。**行は消さない。**
     *
     * 物理削除にすると、消して出し直せてしまう（しかも zenkatsu_cards ごと消えるので
     * クールダウンまでリセットされ、気に入る総評が出るまで引き直せる）。
     * 行を残すことで (did, theme_date) の一意索引が再提出を止め、
     * 出した札のクールダウンも生き続ける。記録から見えなくなるだけ。
     */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /**
     * AppView が索引した時刻。**新着順はこちらで並べる。**
     * createdAt はユーザーが自由に書けるので、フィード上位を取るために遡られる。
     */
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // 1日1回・先着のみ。レコードが削除されてもこの行は残すので、再提出はできない
    // （「1日1回・確定」を保つ）。
    uniqueIndex("nagi_zenkatsu_submission_did_date_idx").on(t.did, t.themeDate),
    // 日付ページの新着順ページング。
    index("nagi_zenkatsu_submission_feed_idx").on(
      t.themeDate,
      t.indexedAt,
      t.uri,
    ),
    // クールタイム判定（直近7日ぶんの提出を引く）。
    index("nagi_zenkatsu_submission_owner_idx").on(t.did, t.indexedAt),
    // ニュースタブ。
    index("nagi_zenkatsu_submission_highlight_idx").on(
      t.isHighlight,
      t.indexedAt,
    ),
  ],
);

/**
 * 提出した1〜3枚。
 *
 * 子テーブルに分けるのは、クールタイム判定が「この札を直近 D 日に何回出したか」という
 * 札単位の集計だから。カラムに3枚並べるとこの集計が書けない。
 */
export const nagiZenkatsuCards = nagiSchema.table(
  "zenkatsu_cards",
  {
    submissionUri: text("submission_uri").notNull(),
    /** 1..3。プレイヤーが置いた順は意味を持つ（botたんの総評でも順に読む）ので保つ。 */
    position: integer("position").notNull(),
    cardVolume: integer("card_volume").notNull(),
    cardNumber: integer("card_number").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.submissionUri, t.position] }),
    // 「その札が何回出されたか」の逆引き（図鑑やカード詳細から辿る用）。
    index("nagi_zenkatsu_cards_card_idx").on(t.cardVolume, t.cardNumber),
  ],
);

/**
 * botたんの総評を生成するリースキュー（card_comment_jobs と同型）。
 * enqueue は提出レコードを索引した時点、処理は nagi_bot_server の NagiZenkatsuWorker。
 */
export const nagiZenkatsuCommentJobs = nagiSchema.table(
  "zenkatsu_comment_jobs",
  {
    submissionUri: text("submission_uri").primaryKey(),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("nagi_zenkatsu_comment_jobs_ready_idx").on(t.state, t.nextAttemptAt),
  ],
);

/**
 * ドローの控え（com.suibari.nagi.cardGet）の索引。
 *
 * レコードは**ユーザー自身の repo** にあるが、**権威ではなく控え**。ドローの結果を決めるのは
 * AppView で、ここに来るのは「引いた」という申告にすぎない。card_draws / card_instances と
 * 突き合わせて一致しないものは索引しない。
 *
 * ユーザーの repo に置く理由は、リアクションの subject（strongRef）が実在の PDS レコードを
 * 要求するから。botたん の repo に置くと通知の宛先が botたん になってしまうが、
 * 本人の repo なら「レコードの持ち主＝宛先」で済む。
 */
export const nagiCardGets = nagiSchema.table(
  "card_gets",
  {
    /** at://did/com.suibari.nagi.cardGet/{drawDate}-{source}。rkey は決定論的。 */
    uri: text("uri").primaryKey(),
    cid: text("cid").notNull(),
    did: text("did").notNull(),
    cardVolume: integer("card_volume").notNull(),
    cardNumber: integer("card_number").notNull(),
    /** JST 4:00 始まりの "YYYY-MM-DD"。card_draws と突き合わせるキー。 */
    drawDate: text("draw_date").notNull(),
    /**
     * "my_nagi" | "reaction" | "anniversary"。
     * card_draws の enum を広げずに text で持つのは、記念日が card_draws を使わないため
     * （既存 enum に値を足すと ALTER TYPE が要る）。
     */
    source: text("source").notNull(),
    /** ニュースの絞り込み（SR以上）に使う。定義から引けるが、SQL で絞りたいので焼き付ける。 */
    rarity: text("rarity").notNull(),
    /**
     * 実際に引いた時刻（card_draws.created_at / card_instances.acquired_at）。**照合済み**。
     * ニュースはこれで並べる。過去ぶんを後から控えても、今日のニュースには出ない。
     */
    drawnAt: timestamp("drawn_at", { withTimezone: true }).notNull(),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    /** 本人がレコードを消したら記録から隠す。所持そのものは card_instances 側が権威。 */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    // 同じドローを別の rkey で二重に控えさせない。
    uniqueIndex("nagi_card_gets_draw_idx").on(
      t.did,
      t.drawDate,
      t.source,
      t.cardVolume,
      t.cardNumber,
    ),
    // ニュースタブ（レアリティで絞って実時刻順）。
    index("nagi_card_gets_news_idx").on(t.rarity, t.drawnAt),
    index("nagi_card_gets_owner_idx").on(t.did, t.drawnAt),
  ],
);

/**
 * コンボの初回発見。**誰が最初にその組み合わせを出したか**を1コンボ1行で持つ。
 *
 * コンボは隠し要素で、30枚から3枚は4060通りあるため自力での全探索は現実的でない。
 * 一度誰かが出したら記録に出して伝播させることで「攻略」が成立する。
 * 発見者は後から変わらないので、行は作られたら不変。
 */
export const nagiZenkatsuComboDiscoveries = nagiSchema.table(
  "zenkatsu_combo_discoveries",
  {
    comboVolume: integer("combo_volume").notNull(),
    comboNumber: integer("combo_number").notNull(),
    /** 最初に出した人。 */
    did: text("did").notNull(),
    /** そのときの提出。記録へ飛べるように持つ。 */
    submissionUri: text("submission_uri").notNull(),
    discoveredAt: timestamp("discovered_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // 「最初の1人」なので、コンボごとに1行しか作らせない。
    primaryKey({ columns: [t.comboVolume, t.comboNumber] }),
    index("nagi_zenkatsu_combo_discoveries_did_idx").on(t.did, t.discoveredAt),
  ],
);

/**
 * ゼンカツ！のトロフィー。部長賞だけを翌朝確定し、ほかは提出時に付与する。
 * kind は旧データと同じ値を使い、廃止した賞の履歴も読めるようにする。
 */
export const nagiZenkatsuTrophies = nagiSchema.table(
  "zenkatsu_trophies",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** 対象の日（前日ぶん）。 */
    themeDate: text("theme_date").notNull(),
    did: text("did").notNull(),
    /**
     * 賞の種類。'bottan' は「今日のナギカツ部長」。
     * 文字列で持つのは、賞を足すたびに enum の ALTER を挟みたくないため。
     */
    kind: text("kind").notNull(),
    submissionUri: text("submission_uri").notNull(),
    /** 今日のナギカツ部長に選んだ理由のひとこと。 */
    commentJa: text("comment_ja"),
    commentEn: text("comment_en"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // 部長賞だけは1日1人。再試行で選出が変わっても1人に収束する。
    uniqueIndex("nagi_zenkatsu_trophies_bottan_day_idx")
      .on(t.themeDate)
      .where(sql`${t.kind} = 'bottan'`),
    // 同じ日・同じ賞・同じ人は1回まで（ジョブの再実行でも増えない）。
    uniqueIndex("nagi_zenkatsu_trophies_day_kind_did_idx").on(
      t.themeDate,
      t.kind,
      t.did,
    ),
    index("nagi_zenkatsu_trophies_owner_idx").on(t.did, t.createdAt),
  ],
);

/** 日次の部長賞確定ジョブ。1日1件で、二重確定を主キーで防ぐ。 */
export const nagiZenkatsuAwardJobs = nagiSchema.table(
  "zenkatsu_award_jobs",
  {
    themeDate: text("theme_date").primaryKey(),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("nagi_zenkatsu_award_jobs_ready_idx").on(t.state, t.nextAttemptAt)],
);

/**
 * アドベントカレンダーのカード。1年・1日に1枚。
 *
 * **選んだ時点の見出しと一言、名前とアバターを控えとして持つ。** 元のポストが後から
 * 消えても編集されても、カレンダーに空欄を作らないため（カードは原文を載せないので、
 * 消えたポストの本文が残ることはない）。表示は現在のプロフィールを優先し、
 * 引けないときだけ控えを使う。
 *
 * publish_at（JST 0:00）より前の行は、どの API からも返さない。
 */
export const nagiAdventCards = nagiSchema.table(
  "advent_cards",
  {
    year: integer("year").notNull(),
    day: integer("day").notNull(),
    /** 本人の列は、全データ削除で抜け殻にした行（withdrawn_at あり）だけ null になる。 */
    did: text("did"),
    postUri: text("post_uri"),
    postCid: text("post_cid"),
    /** 嬉しい「もの・できごと」の見出し。 */
    titleJa: text("title_ja"),
    titleEn: text("title_en"),
    /** botたんの一言。 */
    commentJa: text("comment_ja"),
    commentEn: text("comment_en"),
    displayName: text("display_name"),
    handle: text("handle"),
    avatarCid: text("avatar_cid"),
    publishAt: timestamp("publish_at", { withTimezone: true }).notNull(),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    /** 書いた人が全データ削除をした時刻。日付だけを残す（SEASON-16）。 */
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.year, t.day] }),
    index("nagi_advent_cards_did_idx").on(t.did),
    // 同じポストは2度選ばない。
    uniqueIndex("nagi_advent_cards_post_idx").on(t.postUri),
    check(
      "nagi_advent_cards_author_present",
      sql`${t.withdrawnAt} IS NOT NULL OR (${t.did} IS NOT NULL AND ${t.postUri} IS NOT NULL
        AND ${t.postCid} IS NOT NULL AND ${t.titleJa} IS NOT NULL AND ${t.titleEn} IS NOT NULL
        AND ${t.commentJa} IS NOT NULL AND ${t.commentEn} IS NOT NULL
        AND ${t.displayName} IS NOT NULL AND ${t.handle} IS NOT NULL)`,
    ),
  ],
);

/**
 * botたんが「どれも載せられない」と判断した回に入っていたポスト。その年はもう候補にしない。
 *
 * 候補が減ってくると同じポストを何度も見せ直すことになり、モデルの判断が揺れて
 * いつか通ってしまう（2026-11-08 のシミュレーションで、17日目に不採用だった病気の話と
 * 中身のない英文が、21日目・24日目に採用された）。
 */
export const nagiAdventRejections = nagiSchema.table(
  "advent_rejections",
  {
    year: integer("year").notNull(),
    postUri: text("post_uri").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.year, t.postUri] })],
);

/** アドカレの選出ジョブ。1年・1日に1件。 */
export const nagiAdventJobs = nagiSchema.table(
  "advent_jobs",
  {
    year: integer("year").notNull(),
    day: integer("day").notNull(),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.year, t.day] })],
);

/**
 * ふりかえり（nagi_client openspec SEASON-04〜07）の1人1年ぶんの結果。
 *
 * 12/25 24:00 JST を過ぎたら botたんのワーカーが集計（stats）を作り、総評（review）を書く。
 * 集計はその時点の公開投稿と送ったリアクションで固定し、あとから投稿や気分を直しても作り直さない。
 * shared_at が入っている間だけ、本人以外にも（回数を除いて）返す。
 */
export const nagiWrappedResults = nagiSchema.table(
  "wrapped_results",
  {
    did: text("did").notNull(),
    year: integer("year").notNull(),
    /** pending: 総評待ち / processing: 生成中 / ready: 表示できる / failed: 総評を諦めた（集計は出す）/ empty: その年の公開投稿が無い。 */
    state: text("state").default("pending").notNull(),
    /** WrappedStats（shared-configs）。回数も含む。 */
    stats: jsonb("stats").notNull(),
    /**
     * 総評の材料（WrappedReviewInput）。集計と同じ時点で作って固定する。
     * 総評を書くのが後になっても、12/26 以降の編集や削除を材料に混ぜないため。
     */
    reviewInput: jsonb("review_input"),
    review: text("review"),
    /**
     * 全肯定流行語大賞（WrappedBuzzword[]、先頭が大賞）。null はまだ選んでいない、空配列は出さない。
     * 総評より先に作って保存し、総評の再試行で作り直さない。
     */
    buzzwords: jsonb("buzzwords"),
    /** 総評の言語（"ja" / "en"）。 */
    reviewLang: text("review_lang"),
    promptVersion: text("prompt_version"),
    sharedAt: timestamp("shared_at", { withTimezone: true }),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.did, t.year] }),
    index("nagi_wrapped_results_state_idx").on(t.state, t.nextAttemptAt),
  ],
);

/**
 * 季節イベントの既読（ふりかえり・初凪）。メニューとタブの点に使う。
 * アドカレと同じく getPreferences / putPreferences で読み書きし、専用の XRPC を作らない。
 */
export const nagiSeasonalReadStates = nagiSchema.table(
  "seasonal_read_states",
  {
    did: text("did").notNull(),
    /** "wrapped" / "hatsunagi"。 */
    event: text("event").notNull(),
    year: integer("year").notNull(),
    seenAt: timestamp("seen_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.event, t.year] })],
);

/** 閉じたお知らせ（UI-20）。本文は AppView の announcements.json にあるので、id だけを持つ。 */
export const nagiAnnouncementClosures = nagiSchema.table(
  "announcement_closures",
  {
    did: text("did").notNull(),
    announcementId: text("announcement_id").notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.announcementId] })],
);

/** お知らせの Push の台帳（NOTIFY-13）。行があるお知らせは二度と送らない。個人の記録は持たない。 */
export const nagiAnnouncementPushes = nagiSchema.table("announcement_pushes", {
  announcementId: text("announcement_id").primaryKey(),
  startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

/**
 * 初凪のおみくじ（SEASON-08〜12）。1人1年1枚。
 *
 * 内容（タイトル・3項目・botたんの解説）は引いたときに AppView が決めて固定する。
 * 本人の repo の com.suibari.nagi.omikuji は「結んだ」という申告で、表示には使わない
 * （書き換えても紙の内容は変わらない）。record_uri が入っている間だけ紐に並べる。
 */
export const nagiOmikujiDraws = nagiSchema.table(
  "omikuji_draws",
  {
    did: text("did").notNull(),
    year: integer("year").notNull(),
    title: text("title").notNull(),
    /** 特によかった3項目のキー（OMIKUJI_ITEMS）。 */
    items: text("items").array().notNull(),
    /** 締めの一言。 */
    commentJa: text("comment_ja"),
    commentEn: text("comment_en"),
    /** 項目ごとの欄に書く一言。[{ key, ja, en }]（items と同じ順）。 */
    itemComments: jsonb("item_comments"),
    /** 解説の生成。pending / processing / ready / failed。 */
    commentState: text("comment_state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    /** 結んだ結び目（0 始まり）。結ぶまで null。 */
    slot: integer("slot"),
    tiedAt: timestamp("tied_at", { withTimezone: true }),
    recordUri: text("record_uri"),
    recordCid: text("record_cid"),
    drawnAt: timestamp("drawn_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.did, t.year] }),
    uniqueIndex("nagi_omikuji_year_slot_idx").on(t.year, t.slot),
    index("nagi_omikuji_comment_idx").on(t.commentState, t.nextAttemptAt),
  ],
);

/**
 * アドカレのみんなの飾り（nagi_client SEASON-18〜21）。12月に Nagi へ投稿かリアクションをした人。
 *
 * 25日の公開の1時間前から 26日 0:10 まで、ワーカーが対象者を足していく（スナップショット）。
 * 位置（1000 分率）は足したときに決めて以後動かさない。あとで投稿を消しても行は残し、
 * 全データ削除でだけ消す。present_token はプレゼントカードの公開 URL に載せる推測できない値。
 * present_* は公開投稿のある人へ botたんが書いた文面で、取り込みに続けて書く。
 */
export const nagiAdventOrnaments = nagiSchema.table(
  "advent_ornaments",
  {
    year: integer("year").notNull(),
    did: text("did").notNull(),
    x: integer("x").notNull(),
    y: integer("y").notNull(),
    presentToken: text("present_token").notNull(),
    // プレゼントカードの個別の文面（SEASON-23）。NULL は定型文。
    presentTitleJa: text("present_title_ja"),
    presentTitleEn: text("present_title_en"),
    presentCommentJa: text("present_comment_ja"),
    presentCommentEn: text("present_comment_en"),
    /** 文面を書き終えた時刻。文面の列が NULL のまま入っていれば定型文に決めた。 */
    presentWrittenAt: timestamp("present_written_at", { withTimezone: true }),
    /** 生成が例外で終わった回数。上限で諦めて定型文にする。 */
    presentAttempts: integer("present_attempts").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.year, t.did] }),
    uniqueIndex("nagi_advent_ornaments_present_token_idx").on(t.presentToken),
    index("nagi_advent_ornaments_did_idx").on(t.did),
  ],
);

/**
 * アドカレの既読。メニューのバッジ（新しいカードが開いた）と、
 * 自分のカードの開封演出（1枚につき1回だけ）に使う。端末をまたいで効かせるため AppView に持つ。
 */
export const nagiAdventReadStates = nagiSchema.table(
  "advent_read_states",
  {
    did: text("did").notNull(),
    year: integer("year").notNull(),
    lastSeenDay: integer("last_seen_day").default(0).notNull(),
    /** 開封演出を見終えた自分のカードの日。 */
    openedDays: integer("opened_days").array().default([]).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.did, t.year] })],
);

/**
 * 自分年表（Chronicle）のうち、**LLM が書いたものだけ**を持つ。
 *
 * 記念日カード・「はじめて」の記録・Nagi にやってきた日・botたんと出会った日・
 * 本人が反応したニュースは、ここには入れない。あれらは card_instances / diaries /
 * profiles / followers / reactions / bookmarks が権威で、コピーを作ると
 * 「カードを交換して owner_did が動いた」「過去の日記をバックフィルして MIN が動いた」
 * ときに年表だけが古い事実を表示し続ける。getChronicle が読み取り時に合流させる。
 *
 * 逆に LLM の出力だけは再現不可能でコストも乗るので、必ず行にする。
 *
 * **月ごと丸ごと置換できる形にしてある。** dedupe_key は月内で閉じた鍵
 * （'llm:2026-08:0' / 'news:2026-08'）で、書き終わりに source_month が同じで
 * 今回の鍵に無い行を消す。UNIQUE だけだと「前回3件・今回1件」で余りが残る。
 */
export const nagiChronicleEvents = nagiSchema.table(
  "chronicle_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    subjectDid: text("subject_did").notNull(),
    /**
     * 年表に並ぶ日付。ユーザーのローカル日付 "YYYY-MM-DD"。
     * diaries.diary_date と同じく text で持つ（AGENTS.md の Date 補間問題を避ける方針）。
     */
    eventDate: text("event_date").notNull(),
    /**
     * 'highlight'（日記から抜いた大きな出来事）/ 'news_context'（そのころ世の中では）。
     * enum にしないのは、種別を足すたびに ALTER TYPE を挟みたくないため
     * （card_gets.source と同じ割り切り）。将来ゼンカツのトロフィーを足すのもこれで済む。
     */
    kind: text("kind").notNull(),
    /** どの月のロールアップが作ったか。"YYYY-MM"。週次の行は週の初日の月。 */
    sourceMonth: text("source_month").notNull(),
    /**
     * 週次ロールアップ（2026-11〜）が作った行だけ、その週の月曜 "YYYY-MM-DD"。
     * 週ごとの置換はこの列で消す。月次の行は NULL のまま。
     */
    sourceWeek: text("source_week"),
    /** 月内で閉じた置換キー。 */
    dedupeKey: text("dedupe_key").notNull(),
    titleJa: text("title_ja").notNull(),
    titleEn: text("title_en").notNull(),
    detailJa: text("detail_ja"),
    detailEn: text("detail_en"),
    /**
     * 選んだ日記から一字も変えずに抜いた12字以上の逐語抜粋。**表示しない。**
     * 取り込み時に diary.includes(evidence) を検証して幻覚を落とすためのもので、
     * 行に残すのは後からプロンプトを変えたときに突き合わせられるようにするため。
     */
    evidence: text("evidence"),
    /** highlight の由来。UI は /diary?date= へ飛ばす。 */
    diaryUri: text("diary_uri"),
    /** news_context の由来。 */
    newsUri: text("news_uri"),
    model: text("model"),
    promptVersion: text("prompt_version"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    // 同じ月を作り直しても増えない。
    uniqueIndex("nagi_chronicle_events_dedupe_idx").on(t.subjectDid, t.dedupeKey),
    // 年表は年チャンクで引く。
    index("nagi_chronicle_events_timeline_idx").on(t.subjectDid, t.eventDate),
    // 月ごとの置換（source_month で消す）が乗る。
    index("nagi_chronicle_events_month_idx").on(t.subjectDid, t.sourceMonth),
    // 週ごとの置換（source_week で消す）が乗る。
    index("nagi_chronicle_events_week_idx").on(t.subjectDid, t.sourceWeek),
  ],
);

/**
 * 月次ロールアップのリースキュー（zenkatsu_comment_jobs と同型）。
 *
 * 「日記はあるが chronicle_events が無い (did, month)」を毎 tick 導出する方式にしないのは、
 * **失敗の記憶が無い**から。常に失敗する月ができると、それを毎分 Ollama へ投げ続ける。
 *
 * diary_count はエンキュー時点の日記件数。現在件数と食い違ったら pending へ戻して
 * 月ごと作り直す（遅れて入った日記の回収を、タイムゾーンの厳密計算ではなく
 * 「再実行が安全であること」で担保する）。
 */
export const nagiChronicleJobs = nagiSchema.table(
  "chronicle_jobs",
  {
    subjectDid: text("subject_did").notNull(),
    /** 対象月。"YYYY-MM"。 */
    month: text("month").notNull(),
    diaryCount: integer("diary_count").notNull(),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.subjectDid, t.month] }),
    index("nagi_chronicle_jobs_ready_idx").on(t.state, t.nextAttemptAt),
  ],
);

/**
 * 週次ロールアップのリースキュー。chronicle_jobs と同型で、鍵が月ではなく週の月曜。
 * 2026-11 から年表は週ごとに0〜1件を拾う（それ以前の月は chronicle_jobs のまま）。
 */
export const nagiChronicleWeekJobs = nagiSchema.table(
  "chronicle_week_jobs",
  {
    subjectDid: text("subject_did").notNull(),
    /** 対象週の月曜。"YYYY-MM-DD"。 */
    weekStart: text("week_start").notNull(),
    diaryCount: integer("diary_count").notNull(),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.subjectDid, t.weekStart] }),
    index("nagi_chronicle_week_jobs_ready_idx").on(t.state, t.nextAttemptAt),
  ],
);

/**
 * 年表の「そのころ世の中では」。**月ごとに1行で、全ユーザー共通。**
 *
 * 利用者ごとに持たない。これは「その月に世の中で何があったか」であって、その人に
 * 関係のある話ではないので、同じ事実を人数分複製する理由が無い。LLM の呼び出しも
 * 【人数 × 月】ではなく【月】だけで済む。
 *
 * **この表そのものがジョブでもある。** 月は高々12行/年しか増えないので、別のジョブ表を
 * 立てずに state と再試行をここに持たせている。
 * `news_uri` が NULL のまま state='posted' なら「その月は選ばなかった」＝正常。
 *
 * **見出しは持たない。** 年表には記事の原題をそのまま出すので、ここが持つのは
 * 「どれを選んだか」だけ。botたんの言い換えを焼き付けると、記事が編集されたときに
 * ずれるし、言い換えの揺れや字数超過の問題も抱え込むことになる。
 */
export const nagiChronicleNews = nagiSchema.table(
  "chronicle_news",
  {
    /** 対象月。"YYYY-MM"。 */
    month: text("month").primaryKey(),
    /** 選んだニュース。NULL は「選ばなかった」。 */
    newsUri: text("news_uri"),
    /** 候補に出した件数。あとから「選択肢が薄かった月」を見分けられるように残す。 */
    candidateCount: integer("candidate_count").default(0).notNull(),
    state: botJobState("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastError: text("last_error"),
    model: text("model"),
    promptVersion: text("prompt_version"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("nagi_chronicle_news_ready_idx").on(t.state, t.nextAttemptAt)],
);

/**
 * 絵文字の生成ジョブと、できた候補。docs/emoji-generation.md。
 *
 * 生成は数分かかるので、依頼した人が画面を離れても後で見られるよう DB に置く。
 * 候補は登録前の下書きで PDS には無い。expires_at を過ぎたら消す。
 * 未完了（queued / running）は1人1件だけで、部分一意索引がそれを担保する。
 */
export const nagiEmojiGenerations = nagiSchema.table(
  "emoji_generations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    did: text("did").notNull(),
    /** 本人が書いたプロンプト。 */
    prompt: text("prompt").notNull(),
    /** 受付時に gemma が付けた登録名と説明の案。本人は見て登録を押すだけにする。 */
    name: text("name").notNull(),
    description: text("description").notNull(),
    /** 受付時に gemma がプロンプトから起こした「何を描くか」の英文。 */
    subject: text("subject").notNull(),
    /** 絵文字に書く文字。無ければ NULL。 */
    lettering: text("lettering"),
    /** 書く文字の横に絵も描くか。true なら縦横比を1段広げ、文字を高さいっぱいに描かせる。 */
    drawing: boolean("drawing").default(false).notNull(),
    /** "square" | "wide" | "long" | "xlong"。書く文字があれば文字数（と drawing）で決まる。 */
    aspect: text("aspect").notNull(),
    /** 服の指定（none / uniform / casual / pajamas / swimsuit / other）。botたんたちの服の差し替えに使う。 */
    outfit: text("outfit").default("none").notNull(),
    state: emojiGenerationState("state").default("queued").notNull(),
    /** EmojiCandidate の配列。透過 PNG を base64 で持つ（1枚十数KB）。 */
    candidates: jsonb("candidates").default([]).notNull(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("nagi_emoji_generations_did_idx").on(t.did, t.createdAt),
    index("nagi_emoji_generations_queue_idx").on(t.state, t.createdAt),
    uniqueIndex("nagi_emoji_generations_active_idx")
      .on(t.did)
      .where(sql`${t.state} in ('queued', 'running')`),
  ],
);

/**
 * 日記の「1日」を決めるための本人の入力。タイムゾーンは本人の居場所に近い情報なので
 * PDS レコードにはせず、AppView の本人用の設定（getPreferences / putPreferences）だけが触る。
 * 実際に区切りに使う値は diary_day_schedules（履歴）が持つ。
 */
export const nagiDiaryDayPreferences = nagiSchema.table("diary_day_preferences", {
  did: text("did").primaryKey(),
  /** Nagi を開いたときにブラウザから届いたタイムゾーン。 */
  detectedTimezone: text("detected_timezone"),
  detectedAt: timestamp("detected_at", { withTimezone: true }),
  /** 本人が選んだタイムゾーン。自動検出より優先する。 */
  manualTimezone: text("manual_timezone"),
  /** 区切りの時刻（18〜23, 0〜6）。null は既定の22時。 */
  startHour: smallint("start_hour"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/**
 * 日記の区切りの履歴。effective_from の日からこの設定で区切る。過去の日は当時の設定のまま
 * なので、書いた日記と感情グラフの点が食い違わない。最初の行は "1970-01-01"（source=baseline）で、
 * 初めて設定が届いたときの言語からの推定を凍結したもの。行が無い人は言語から推定する。
 */
export const nagiDiaryDaySchedules = nagiSchema.table(
  "diary_day_schedules",
  {
    did: text("did").notNull(),
    effectiveFrom: text("effective_from").notNull(),
    timezone: text("timezone").notNull(),
    startHour: smallint("start_hour").notNull(),
    /** タイムゾーンの出どころ。baseline | auto | manual | guess。記録用。 */
    source: text("source").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.did, t.effectiveFrom] }),
    check(
      "nagi_diary_day_schedules_start_hour",
      sql`${t.startHour} BETWEEN 0 AND 6 OR ${t.startHour} BETWEEN 18 AND 23`,
    ),
  ],
);

/**
 * アクティビティ解析（日記・感情グラフ・自分年表・ふりかえり・関心テーマ）を止めていた期間（#407）。
 * **解析してよいかの正本はこの表。** ended_at が null の行があるあいだは止めている。
 *
 * 止めていた期間に書いた投稿は、再開した後も解析の材料にしない。だからスイッチの真偽だけでなく
 * 期間を残す。行は退会（deleteAccountData）でだけ消す。
 */
export const nagiActivityAnalysisPauses = nagiSchema.table(
  "activity_analysis_pauses",
  {
    did: text("did").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    /** 再開した時刻。null なら今も止めている。 */
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.did, t.startedAt] }),
    // 止めている期間は1人1つだけ。
    uniqueIndex("nagi_activity_analysis_pauses_open_idx")
      .on(t.did)
      .where(sql`${t.endedAt} is null`),
    check(
      "nagi_activity_analysis_pauses_range",
      sql`${t.endedAt} IS NULL OR ${t.endedAt} >= ${t.startedAt}`,
    ),
  ],
);
