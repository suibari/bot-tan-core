import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  serial,
  smallint,
  pgSchema,
  customType,
  index,
  uniqueIndex,
  check,
  primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const vector = customType<{ data: number[]; driverData: string; config: { dimensions: number } }>({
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

export const affirmativeBotSchema = pgSchema("affirmative_bot");

export const followers = affirmativeBotSchema.table("followers", {
  did: text("did").primaryKey(),
  created_at: timestamp("created_at").defaultNow().notNull(),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
  is_u18: integer("is_u18").default(0),
  is_ai_only: integer("is_ai_only").default(0),
  last_uranai_at: timestamp("last_uranai_at"),
  reply_freq: integer("reply_freq").default(100),
  // Nagi の返事の長さ（short / normal / long）。null は normal として扱う。
  reply_length: text("reply_length"),
  last_conv_at: timestamp("last_conv_at"),
  conv_history: jsonb("conv_history"),
  conv_root_cid: text("conv_root_cid"),
  last_analyze_at: timestamp("last_analyze_at"),
  last_cheer_at: timestamp("last_cheer_at"),
  last_dj_at: timestamp("last_dj_at"),
  user_anniv_name: text("user_anniv_name"),
  user_anniv_date: text("user_anniv_date"),
  last_anniv_execed_at: timestamp("last_anniv_execed_at"),
  last_anniv_registered_at: timestamp("last_anniv_registered_at"),
  last_status_at: timestamp("last_status_at"),
  question_root_uri: text("question_root_uri"),
  last_answered_at: timestamp("last_answered_at"),
  last_recap_at: timestamp("last_recap_at"),
  is_diary: integer("is_diary").default(0),
  // 日記を書き終えたユーザーのローカル日付 "YYYY-MM-DD"。
  // 旧スケジューラの記録。今は diary_jobs が担うので書かない（列はあとで消す）。
  last_diary_date: text("last_diary_date"),
  // Bluesky の最新の投稿（返信以外）の言語。Nagi を使っていない人の日記のタイムゾーンを
  // 推定するのに使う（Nagi の設定・投稿があればそちらが優先）。
  diary_bsky_lang: text("diary_bsky_lang"),
  is_anniv: integer("is_anniv").default(1),
  last_whimsical_responded_uri: text("last_whimsical_responded_uri"),
  positivity_level: integer("positivity_level").default(0),
  current_title_ja: text("current_title_ja"),
  current_title_en: text("current_title_en"),
  last_room_visit_at: timestamp("last_room_visit_at"),
  room_invite_sent: integer("room_invite_sent").default(0),
  room_badge_pending: integer("room_badge_pending").default(0),
  regular_level: integer("regular_level").default(0),
  last_regular_badge_at: timestamp("last_regular_badge_at"),
  room_interaction_count: integer("room_interaction_count").default(0),
}, (table) => [
  check(
    "followers_reply_length_check",
    sql`${table.reply_length} is null or ${table.reply_length} in ('short', 'normal', 'long')`,
  ),
]);

export const posts = affirmativeBotSchema.table("posts", {
  did:        text("did").primaryKey(),
  post:       text("post"),
  score:      integer("score"),
  updated_at: timestamp("updated_at"),
  created_at: timestamp("created_at").defaultNow().notNull(),
  uri:        text("uri"),
  comment:    text("comment"),
  embedding:  vector("embedding", { dimensions: 1024 }),
});

export const likes = affirmativeBotSchema.table("likes", {
  did: text("did").primaryKey(),
  liked_post: text("liked_post"),
  uri: text("uri"),
  updated_at: timestamp("updated_at"),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

export const replies = affirmativeBotSchema.table("replies", {
  did: text("did").primaryKey(),
  reply: text("reply"),
  uri: text("uri"),
  isRead: integer("isRead").default(0),
  updated_at: timestamp("updated_at"),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

export const bot_state = affirmativeBotSchema.table("bot_state", {
  key: text("key").primaryKey(),
  value: jsonb("value"),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});

export const affirmations = affirmativeBotSchema.table("affirmations", {
  id: serial("id").primaryKey(),
  did: text("did"),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

export const interaction = affirmativeBotSchema.table("interaction", {
  id: serial("id").primaryKey(),
  type: text("type").notNull(),
  did: text("did"),
  details: jsonb("details"),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

export const subscribers = affirmativeBotSchema.table("subscribers", {
  id: serial("id").primaryKey(),
  discord_id: text("discord_id").unique(), // Can be null initially for Google Sheet legacy imports
  did: text("did").unique().notNull(),
  status: text("status").default("active").notNull(), // 'active' | 'inactive' | 'discord_only'
  created_at: timestamp("created_at").defaultNow().notNull(),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});

export const biorhythm_history = affirmativeBotSchema.table("biorhythm_history", {
  id: serial("id").primaryKey(),
  status: text("status").notNull(),
  mood: text("mood").notNull(),
  mood_en: text("mood_en"),
  energy: integer("energy").notNull(),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

/**
 * Bluesky / Nagi / biorhythm / YouTube を横断する、botたんの内部記憶。
 *
 * ユーザー入力はすべて untrusted data として扱う。Nagi のこっそり投稿も覚えるが、
 * visibility 列で範囲を持ち、本人がこっそりで話しているときしか引けない。
 * channelOnly / 削除済みは従来どおりこの表へ入れない。
 */
export const bot_memory_documents = affirmativeBotSchema.table(
  "bot_memory_documents",
  {
    id: serial("id").primaryKey(),
    source_type: text("source_type").notNull(),
    source_id: text("source_id").notNull(),
    source_uri: text("source_uri"),
    author_id: text("author_id"),
    content: text("content").notNull(),
    bot_response: text("bot_response"),
    /**
     * 思い出せる範囲。
     *
     * - public: 誰との会話でも思い出してよい。定期ポストやダッシュボードにも出せる
     * - kossori: **本人がこっそりで話しているときだけ**思い出せる。公開出力には一切出さない
     *
     * 既定は public。列を足したあとに読み手を直し忘れても公開側へ寄らないよう、
     * 検索は「明示的に許可した範囲だけ」を足す実装にしてある（searchConditions）。
     */
    visibility: text("visibility").default("public").notNull(),
    /**
     * 印象度 0-100。「あとから思い出す価値がどれくらいあるか」。
     *
     * botMemoryImpressionWorker が印象語の抽出と同じLLM呼び出しで付ける。
     * 返信で「この前の話」に触れてよいかの判定に使う。NULL は未評価。
     */
    salience: smallint("salience"),
    occurred_at: timestamp("occurred_at", { withTimezone: true }).notNull(),
    affirmation_score: integer("affirmation_score"),
    metadata: jsonb("metadata"),
    content_hash: text("content_hash").notNull(),
    embedding_model: text("embedding_model"),
    embedding: vector("embedding", { dimensions: 1024 }),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    deleted_at: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("bot_memory_source_key_idx").on(table.source_type, table.source_id),
    index("bot_memory_source_occurred_idx").on(table.source_type, table.occurred_at),
    index("bot_memory_author_occurred_idx").on(table.author_id, table.occurred_at),
    check(
      "bot_memory_visibility_check",
      sql`${table.visibility} in ('public', 'kossori')`,
    ),
    index("bot_memory_visibility_occurred_idx").on(table.visibility, table.occurred_at),
    check(
      "bot_memory_salience_range_check",
      sql`${table.salience} is null or (${table.salience} >= 0 and ${table.salience} <= 100)`,
    ),
    index("bot_memory_pending_embedding_idx")
      .on(table.embedding_model, table.updated_at)
      .where(sql`${table.deleted_at} is null and ${table.embedding} is null`),
    index("bot_memory_embedding_hnsw_idx").using(
      "hnsw",
      table.embedding.op("vector_cosine_ops"),
    ),
    index("bot_memory_content_trgm_idx").using("gin", table.content.op("gin_trgm_ops")),
  ],
);

/** 公開会話から抽出した、daily plan へ再利用できる作品名・印象語。 */
export const bot_memory_impressions = affirmativeBotSchema.table(
  "bot_memory_impressions",
  {
    id: serial("id").primaryKey(),
    document_id: integer("document_id")
      .notNull()
      .references(() => bot_memory_documents.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    label: text("label").notNull(),
    relation: text("relation").notNull(),
    last_used_at: timestamp("last_used_at", { withTimezone: true }),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("bot_memory_impression_kind_check", sql`${table.kind} in ('work', 'word')`),
    check(
      "bot_memory_impression_relation_check",
      sql`${table.relation} in ('recommended', 'liked', 'discussed')`,
    ),
    uniqueIndex("bot_memory_impression_document_label_idx").on(
      table.document_id,
      table.label,
    ),
    index("bot_memory_impression_last_used_idx").on(table.last_used_at),
  ],
);

/**
 * 相手が「これからやる」と言ったこと（「明日テスト」「EO5-5終わらせたい」）。
 *
 * 似ている順に引く notable では、期日が来たから聞く、ができない。ここは時間で引く。
 * 期日を過ぎたあと、その人への次の返信で一度だけ「どうだった？」と聞く（offered_at）。
 * 公開文書からしか作らない。返信は公開されるので、こっそりの予定を聞き返すと漏れる。
 */
export const bot_memory_followups = affirmativeBotSchema.table(
  "bot_memory_followups",
  {
    id: serial("id").primaryKey(),
    document_id: integer("document_id")
      .notNull()
      .references(() => bot_memory_documents.id, { onDelete: "cascade" }),
    author_id: text("author_id").notNull(),
    text: text("text").notNull(),
    due_at: timestamp("due_at", { withTimezone: true }).notNull(),
    offered_at: timestamp("offered_at", { withTimezone: true }),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("bot_memory_followup_document_idx").on(table.document_id),
    index("bot_memory_followup_author_due_idx").on(table.author_id, table.due_at),
  ],
);

/** 何も抽出されなかった文書も再走査し続けないための本文ハッシュ単位の完了印。 */
export const bot_memory_impression_scans = affirmativeBotSchema.table(
  "bot_memory_impression_scans",
  {
    document_id: integer("document_id")
      .primaryKey()
      .references(() => bot_memory_documents.id, { onDelete: "cascade" }),
    content_hash: text("content_hash").notNull(),
    scanned_at: timestamp("scanned_at", { withTimezone: true }).defaultNow().notNull(),
  },
);

/** RAGで知った作品名・固有名詞を、表示本文を変えずに読み上げるための発話表記。 */
export const bot_memory_pronunciations = affirmativeBotSchema.table(
  "bot_memory_pronunciations",
  {
    surface: text("surface").primaryKey(),
    spoken_form: text("spoken_form"),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    origin: text("origin").notNull(),
    evidence_count: integer("evidence_count").default(1).notNull(),
    conflict_count: integer("conflict_count").default(0).notNull(),
    first_seen_at: timestamp("first_seen_at", { withTimezone: true }).defaultNow().notNull(),
    last_seen_at: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("bot_memory_pronunciation_kind_check", sql`${table.kind} in ('work', 'proper_noun')`),
    check("bot_memory_pronunciation_status_check", sql`${table.status} in ('active', 'ignored', 'disabled')`),
    check("bot_memory_pronunciation_origin_check", sql`${table.origin} in ('auto', 'manual')`),
    check(
      "bot_memory_pronunciation_spoken_form_check",
      sql`(${table.status} = 'active' and ${table.spoken_form} is not null) or (${table.status} = 'ignored' and ${table.spoken_form} is null) or ${table.status} = 'disabled'`,
    ),
    index("bot_memory_pronunciation_status_idx").on(table.status, table.updated_at),
  ],
);

/** 同じ印象行を何度もLLMへ送らないための完了印。 */
export const bot_memory_pronunciation_scans = affirmativeBotSchema.table(
  "bot_memory_pronunciation_scans",
  {
    impression_id: integer("impression_id")
      .primaryKey()
      .references(() => bot_memory_impressions.id, { onDelete: "cascade" }),
    scanned_at: timestamp("scanned_at", { withTimezone: true }).defaultNow().notNull(),
  },
);

/** RAG が実際に採用した記憶。単なる検索候補は記録しない。 */
export const bot_memory_usages = affirmativeBotSchema.table(
  "bot_memory_usages",
  {
    id: serial("id").primaryKey(),
    document_id: integer("document_id")
      .notNull()
      .references(() => bot_memory_documents.id, { onDelete: "cascade" }),
    purpose: text("purpose").notNull(),
    output_ref: text("output_ref"),
    used_at: timestamp("used_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("bot_memory_usage_document_used_idx").on(table.document_id, table.used_at),
    index("bot_memory_usage_purpose_used_idx").on(table.purpose, table.used_at),
  ],
);

/** botたんが実際に紹介した曲。定期ポスト単位・DJ利用者DID単位の再選防止に使う。 */
/**
 * Fediverse（Misskey）版botたんのフォロワー。Bluesky の `followers` とは混ぜない。
 * `followers` はフォロワー数の集計や Bluesky API を叩く一括処理が全行を前提にしているため
 * （docs/fedi-bot.md）。記憶には何も残さないので、会話履歴の列は持たない。
 */
export const fedi_followers = affirmativeBotSchema.table("fedi_followers", {
  /** `<サーバのホスト>:<そのサーバでのユーザーID>`（例: `misskey.io:9xyz...`） */
  user_id: text("user_id").primaryKey(),
  /** 表示・ログ用の `user@host`。変わりうるので識別には使わない */
  acct: text("acct").notNull(),
  reply_freq: integer("reply_freq").default(100).notNull(),
  last_replied_at: timestamp("last_replied_at", { withTimezone: true }),
  last_fortune_at: timestamp("last_fortune_at", { withTimezone: true }),
  last_analyze_at: timestamp("last_analyze_at", { withTimezone: true }),
  question_note_id: text("question_note_id"),
  last_whimsical_note_id: text("last_whimsical_note_id"),
  created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const bot_song_selections = affirmativeBotSchema.table(
  "bot_song_selections",
  {
    id: serial("id").primaryKey(),
    video_id: text("video_id"),
    song_key: text("song_key").notNull(),
    title: text("title").notNull(),
    artist: text("artist").notNull(),
    purpose: text("purpose").notNull(),
    subject_did: text("subject_did"),
    output_ref: text("output_ref"),
    status: text("status").default("published").notNull(),
    reservation_expires_at: timestamp("reservation_expires_at", { withTimezone: true }),
    selected_at: timestamp("selected_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("bot_song_selection_purpose_check", sql`${table.purpose} in ('scheduled_post', 'dj')`),
    check(
      "bot_song_selection_scope_check",
      sql`(${table.purpose} = 'scheduled_post' and ${table.subject_did} is null) or (${table.purpose} = 'dj' and ${table.subject_did} is not null)`,
    ),
    check("bot_song_selection_status_check", sql`${table.status} in ('reserved', 'publishing', 'published')`),
    check(
      "bot_song_selection_reservation_check",
      sql`(${table.status} in ('reserved', 'publishing') and ${table.reservation_expires_at} is not null) or (${table.status} = 'published' and ${table.reservation_expires_at} is null)`,
    ),
    index("bot_song_selection_video_selected_idx").on(table.purpose, table.subject_did, table.video_id, table.selected_at),
    index("bot_song_selection_key_selected_idx").on(table.purpose, table.subject_did, table.song_key, table.selected_at),
    index("bot_song_selection_selected_idx").on(table.selected_at),
    index("bot_song_selection_reservation_expiry_idx").on(table.status, table.reservation_expires_at),
  ],
);

/**
 * botたんが覚えている曲（実績プール）。公開した選曲（bot_song_selections）を曲ごとにまとめ、
 * ムード・ジャンル・歌唱言語のタグを付けて持つ。Last.fm のタグ別人気曲の代わりに、
 * 「雰囲気から曲を探す」候補源にする（#262）。DJ・ラジオ以外の機能からも引けるよう、
 * 用途や依頼者は持たない（誰の依頼で選んだかは bot_song_selections に残る）。
 *
 * 行は `scripts/tagKnownSongs.mts` が bot_song_selections から足し、Ollama でタグを付ける。
 */
export const bot_known_songs = affirmativeBotSchema.table(
  "bot_known_songs",
  {
    song_key: text("song_key").primaryKey(),
    title: text("title").notNull(),
    artist: text("artist").notNull(),
    /** MOOD_TAGS の値。曲を知らないときは空。 */
    mood_tags: text("mood_tags").array().default(sql`'{}'::text[]`).notNull(),
    /** GENRE_TAGS の値（日本語・英語の両方から）。 */
    genre_tags: text("genre_tags").array().default(sql`'{}'::text[]`).notNull(),
    /** 歌唱言語。ja / en / other。判定できなければ null。 */
    sung_language: text("sung_language"),
    selection_count: integer("selection_count").default(0).notNull(),
    last_selected_at: timestamp("last_selected_at", { withTimezone: true }).notNull(),
    /** タグを付けた時刻。null はまだ付けていない行。 */
    tagged_at: timestamp("tagged_at", { withTimezone: true }),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("bot_known_song_language_check", sql`${table.sung_language} is null or ${table.sung_language} in ('ja', 'en', 'other')`),
    index("bot_known_song_untagged_idx").on(table.tagged_at),
  ],
);

/**
 * 短期記憶。直近の出来事を1日1行にまとめたダイジェスト。
 *
 * **これは検索で引かない。** 「直近に何があったか」は類似度で引くものではなく、
 * クエリに似ていなければ出てこない = 直近の出来事を忘れる、という穴になる。
 * bot_memory_documents へのベクトル検索とは独立に、常時プロンプトへ載せる。
 *
 * 日付は daily_metrics と同じく JST の "YYYY-MM-DD" 文字列。timestamp 列の
 * encoder を経由しない raw な日付比較を避けるため、あえて date 型にしない。
 */
export const bot_memory_daily_digests = affirmativeBotSchema.table(
  "bot_memory_daily_digests",
  {
    /** JST 日付 "YYYY-MM-DD"。 */
    digest_date: text("digest_date").primaryKey(),
    summary_ja: text("summary_ja").notNull(),
    /** [{ documentId, excerpt, surface }] */
    highlights: jsonb("highlights"),
    source_count: integer("source_count").default(0).notNull(),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
);

/**
 * bot-tan.com のダッシュボードが描く推移の元データ。
 *
 * 日次カウンタは resetDailyStats() で毎晩ゼロに戻ってしまうので、消える直前の
 * 確定値をここに1行だけ残す。指標が増えるたびに列を足す（= マイグレーションする）
 * ことになるのを避けるため、値は jsonb 1つにまとめている。
 */
export const daily_metrics = affirmativeBotSchema.table("daily_metrics", {
  /** リセット時点の JST 日付 "YYYY-MM-DD"。 */
  date: text("date").primaryKey(),
  /** { bsky: {...}, nagi: {...}, common: {...} } */
  metrics: jsonb("metrics").notNull(),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

/**
 * botたんのDIDに対してPDSが受理したrepo書き込み。
 *
 * 日次カウンタでは1時間/24時間のローリング窓を正しく復元できず、並行更新でも
 * 取りこぼすため、成功した操作を追記専用で残す。
 */
export const repo_write_points = affirmativeBotSchema.table(
  "repo_write_points",
  {
    id: serial("id").primaryKey(),
    did: text("did").notNull(),
    action: text("action").notNull(),
    points: integer("points").notNull(),
    source: text("source").notNull(),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("repo_write_points_did_created_idx").on(table.did, table.created_at)],
);

export const gifts = affirmativeBotSchema.table(
  "gifts",
  {
    id: serial("id").primaryKey(),
    did: text("did").notNull(),
    content: text("content").notNull(),
    created_at: timestamp("created_at").defaultNow().notNull(),
    updated_at: timestamp("updated_at").defaultNow().notNull(),
    status: text("status").default("new").notNull(),
    // "new": 未言及, "introduced": 新着紹介済み, "used": 使用報告済み（再選択あり）
    // updated_at から3日経過で再使用可能
    //
    // decor_* はお部屋（bot-tan-room）に贈り物の絵を飾るための列。status とは独立している。
    // bot-tan-room の /api/gift が審査（Gemini）と同じ呼び出しで得た描写を書き、
    // 自宅の画像生成ワーカーが pending を描いて ready にする（bot-tan-room ops/gift-decor.md）。
    /** 贈り物の見た目の英語描写。画像生成の材料。物として描けない贈り物は null。 */
    decor_visual: text("decor_visual"),
    /** 女の子が手で持てるか（手に持たせる演出用）。 */
    decor_holdable: boolean("decor_holdable"),
    /** S: 手のひら / M: 両手 / L: 胴体より大きい。 */
    decor_size: text("decor_size"),
    /**
     * none: 飾らない / pending: 描画待ち / generating: 描画中 / ready: 飾り中（display_until まで） /
     * failed: 描画をあきらめた / hidden: 運用で外した（問題のある絵をすぐ消すため）
     */
    decor_status: text("decor_status").default("none").notNull(),
    /** R2 上の透過PNGのキー（decor/<id>.png）。 */
    decor_image_key: text("decor_image_key"),
    /** 飾る期限。ready にした時刻 + 7日。 */
    decor_display_until: timestamp("decor_display_until", { withTimezone: true }),
    /** 描画を試した回数。上限を超えたら failed にする。 */
    decor_attempts: integer("decor_attempts").default(0).notNull(),
  },
  (table) => [
    check(
      "gifts_decor_status_check",
      sql`${table.decor_status} in ('none', 'pending', 'generating', 'ready', 'failed', 'hidden')`,
    ),
    check("gifts_decor_size_check", sql`${table.decor_size} is null or ${table.decor_size} in ('S', 'M', 'L')`),
  ],
);

/**
 * お部屋で起きたできごと。
 *
 * biorhythm_server が未読を読んで status_text（いま何をしているか）の生成材料にし、既読にする。
 * エネルギー加算は followers.room_interaction_count が担当していて、こちらは描写専用。
 * 表示名は読み出し時に did から解決するので持たない（改名に追随させるため）。
 */
export const room_events = affirmativeBotSchema.table(
  "room_events",
  {
    id: serial("id").primaryKey(),
    did: text("did").notNull(),
    /** "gift" | "chat" | "greeting" */
    type: text("type").notNull(),
    /** プレゼント内容・会話の話題など。ユーザー入力なので下流では必ずデータとして扱う */
    detail: text("detail"),
    is_read: integer("is_read").default(0).notNull(),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("room_events_unread_idx").on(table.is_read, table.created_at)],
);

/**
 * 夜の動画（bot-tan-youtuber が毎日 18:00 に Bluesky へ投稿する）。1 bot日に1行。
 *
 * 書くのは bot-tan-youtuber（shorts/night_videos.py）、読むのはおやすみポスト。
 * おやすみポストはこの動画ポストを RP して紹介する。
 * youtube_shorts とは分けている。あちらは気まぐれポストが「新しい Shorts」として
 * 告知する材料なので、Bluesky の動画が混ざると YouTube として告知されてしまう。
 */
export const night_videos = affirmativeBotSchema.table("night_videos", {
  id: serial("id").primaryKey(),
  /** bot日（JST 4時区切り、YYYY-MM-DD）。botDayRange().date と同じ値。 */
  video_date: text("video_date").notNull().unique(),
  post_uri: text("post_uri").notNull(),
  post_cid: text("post_cid").notNull(),
  /** 動画の冒頭一言（画面上部のテロップと同じ文言）。 */
  hook: text("hook"),
  /** 動画ポストの添え文（日本語）。 */
  caption: text("caption"),
  source_network: text("source_network"),
  source_uri: text("source_uri"),
  source_display_name: text("source_display_name"),
  themes: jsonb("themes"),
  /** "new": 未紹介, "introduced": おやすみポストで紹介済み */
  status: text("status").default("new").notNull(),
  /** おやすみ投稿時のリポストの URI（旧データは動画へのコメントの URI）。 */
  introduced_uri: text("introduced_uri"),
  created_at: timestamp("created_at").defaultNow().notNull(),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});

export const youtube_shorts = affirmativeBotSchema.table("youtube_shorts", {
  id: serial("id").primaryKey(),
  url: text("url").notNull().unique(),
  title: text("title"),
  status: text("status").default("new").notNull(),
  // "new": 未告知, "posted": 告知済み
  corners: jsonb("corners"),
  // corners format:
  // [
  //   { "corner_name": "SelfAffirmationCorner", "status": "Sleep" },
  //   { "corner_name": "BlueskyCorner", "theme": "LGBTQ" }
  // ]
  created_at: timestamp("created_at").defaultNow().notNull(),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});

/**
 * リサーチ待ちのリースキュー。
 *
 * **nagi ではなく記憶側（affirmative_bot の bot_memory_* 群）に置く。** 積まれるのは
 * 「botたんが遭遇してまだ知らない対象」で、入口は Bluesky・Nagi のリプライと、記憶から
 * 抽出された印象ラベル（YouTube 配信のコメント由来を含む）。出口は bot_memory_documents
 * で、これも全サーフェス共通。どの表面にも属さない。
 *
 * 積まれるのは投稿本文ではなく、返信を書いたモデルが「知らなかった」と申告した語、
 * または印象ラベル。利用者が投稿に貼った URL は返信時の同期グラウンディングで読むため、
 * このキューには入れない。
 *
 * 主キーは正規化した対象のハッシュ。同じものが何度流れてきても二重に調べない
 * （ON CONFLICT DO NOTHING でエンキューする）。
 */
export const bot_memory_research_jobs = affirmativeBotSchema.table(
  "bot_memory_research_jobs",
  {
    subject_hash: text("subject_hash").primaryKey(),
    subject: text("subject").notNull(),
    // nagi の bot_job_state と同型だが、スキーマを跨いで enum を共有できないので
    // ここでは text + check にする。値は pending / processing / posted / failed。
    state: text("state").default("pending").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    lease_expires_at: timestamp("lease_expires_at", { withTimezone: true }),
    next_attempt_at: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    last_error: text("last_error"),
    created_at: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updated_at: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("bot_memory_research_jobs_ready_idx").on(table.state, table.next_attempt_at),
    check(
      "bot_memory_research_jobs_state_check",
      sql`${table.state} in ('pending', 'processing', 'posted', 'failed')`,
    ),
  ],
);

/**
 * botたんのお絵描き（Bluesky の依頼 / Nagi の依頼と贈り物）の日次サービス枠。
 * source_uri ごとに冪等に枠を取り、surface / day で全体の使用数を数える。
 */
export const drawing_claims = affirmativeBotSchema.table(
  "drawing_claims",
  {
    surface: text("surface").notNull(),
    did: text("did").notNull(),
    day: text("day").notNull(),
    source_uri: text("source_uri").notNull(),
    kind: text("kind").default("request").notNull(),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.surface, table.source_uri, table.day] }),
    check("drawing_claims_kind_check", sql`${table.kind} in ('request', 'gift')`),
    // サービス枠は「その面のその日の枚数」を数える。
    index("drawing_claims_surface_day_idx").on(table.surface, table.day),
  ],
);

/**
 * 定型リプの3値分類（positive / neutral / negative）を、生成 LLM から埋め込み＋軽い分類器へ
 * 移すための教師データ。今の LLM の判定をラベルとして、投稿の埋め込みと一緒にためる。
 *
 * **投稿本文と DID は保存しない。** 学習に要るのはベクトルとラベルだけで、本文を持つと
 * 削除依頼に追従する仕組みまで要る。重複の除去と学習・評価の分割にだけ本文のハッシュを使う。
 * Bluesky の公開投稿だけを積む（Nagi は退会時に本人由来の行を消す決まりがあるため対象外）。
 *
 * 埋め込みは文書側（接頭辞なし）。分類器を本番に入れるときも同じ埋め込み方をすること。
 */
export const polarity_samples = affirmativeBotSchema.table(
  "polarity_samples",
  {
    id: serial("id").primaryKey(),
    content_hash: text("content_hash").notNull(),
    language_name: text("language_name").notNull(),
    label: text("label").notNull(),
    /** ラベルを付けたモデルと分類プロンプトの版。どちらかが変わると教師が別物になる。 */
    label_model: text("label_model").notNull(),
    label_version: text("label_version").notNull(),
    embedding_model: text("embedding_model").notNull(),
    embedding: vector("embedding", { dimensions: 1024 }).notNull(),
    text_chars: integer("text_chars").notNull(),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("polarity_samples_hash_model_idx").on(table.content_hash, table.embedding_model),
    check(
      "polarity_samples_label_check",
      sql`${table.label} in ('positive', 'neutral', 'negative')`,
    ),
  ],
);

/**
 * 日記を「どの面（Nagi / Bluesky）が書くか」の決定と、その実行状態。1人・1日に1行。
 * 決めるのは両方の bot サーバーの見回り（同じ関数で決めるので、先に行を作ったほうが勝つ
 * だけで結果は同じ）。書くのは surface のサーバーだけ。主キーがあるので二重に書かない。
 *
 * status:
 *  - pending: 書き待ち（失敗した日も、ここへ戻して1時間おきに試し直す）
 *  - running: 実行中。lease_until を過ぎたら落ちたとみなして拾い直す
 *  - done / skipped（材料が無いなど）/ expired（次の日の窓が閉じるまでに書けなかった）
 * surface が none の行は「どちらも書かない」と決めた記録（毎回決め直さないため）。
 */
export const diaryJobs = affirmativeBotSchema.table(
  "diary_jobs",
  {
    did: text("did").notNull(),
    diaryDate: text("diary_date").notNull(),
    surface: text("surface").notNull(),
    status: text("status").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    windowEnd: timestamp("window_end", { withTimezone: true }).notNull(),
    timezone: text("timezone").notNull(),
    startHour: smallint("start_hour").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.did, table.diaryDate] }),
    index("diary_jobs_surface_status_idx").on(table.surface, table.status),
    check("diary_jobs_surface_check", sql`${table.surface} in ('nagi', 'bsky', 'none')`),
    check(
      "diary_jobs_status_check",
      sql`${table.status} in ('pending', 'running', 'done', 'skipped', 'expired')`,
    ),
  ],
);

/**
 * Nagi の「いまのbotたん」のドット絵（docs/mood-sprite.md）。
 *
 * biorhythm が mood を更新するたびに1行積み、ワーカーが MOSS で描いて 128px の透過 PNG を入れる。
 * AppView は done の最新1行を配信するだけ。要るのは「いまの1枚」なので、新しい mood が来たら
 * 描いていない古い行は superseded にして捨てる。失敗しても前の絵を出し続ける。
 *
 * Sleep は寝姿を固定で描くので、描けた Sleep の絵が溜まったらそこから使い回す（reused_from）。
 */
export const bot_mood_sprites = affirmativeBotSchema.table(
  "bot_mood_sprites",
  {
    id: serial("id").primaryKey(),
    status: text("status").notNull(),
    mood: text("mood").notNull(),
    /** 平日の二度寝（学校）か。Sleep の使い回しは、これが同じ絵の中だけで行う。 */
    school_nap: boolean("school_nap").default(false).notNull(),
    state: text("state").default("queued").notNull(),
    /** gemma が mood から起こした描写（MoodSpritePlan）。Sleep は固定の描写。 */
    plan: jsonb("plan"),
    /** 128px の透過 PNG を base64 で（1枚20KB前後）。 */
    image: text("image"),
    /** Sleep の絵を使い回したときの元の行。 */
    reused_from: integer("reused_from"),
    error: text("error"),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    finished_at: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("bot_mood_sprites_state_idx").on(table.state, table.id),
    check(
      "bot_mood_sprites_state_check",
      sql`${table.state} in ('queued', 'done', 'failed', 'superseded')`,
    ),
  ],
);

/**
 * botたんの自動機能を本人が止めた記録（#405）。行があれば止めている、無ければ ON（既定）。
 * DID 単位なので、動画選出（videoSelection）は Nagi と Bluesky の両方に効く。
 * 判定と書き込みは botFeatureSwitches.ts だけに置く。
 *
 * feature の値は botFeatureSwitches.ts の BOT_FEATURE_SWITCHES。CHECK は付けない
 * （スイッチを足すたびに制約の付け替えで drizzle:push を止めないため。値はコードで検める）。
 * bot-tan-youtuber の候補 SQL も、この表を feature = 'videoSelection' で読む。
 */
export const feature_opt_outs = affirmativeBotSchema.table(
  "feature_opt_outs",
  {
    did: text("did").notNull(),
    feature: text("feature").notNull(),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.did, table.feature] })],
);
