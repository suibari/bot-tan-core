import type { ReplyGate } from "./replyGate.js";
import type { NagiPrivateCollection } from "./constants.js";
export type StrongRef = { uri: string; cid: string };
export type AspectRatio = { width: number; height: number };
export type BlobRef = {
  $type: "blob";
  ref: { $link: string };
  mimeType: string;
  size: number;
};
export type LinkFacetFeature = {
  $type: "app.bsky.richtext.facet#link";
  uri: string;
};
export type MentionFacetFeature = {
  $type: "app.bsky.richtext.facet#mention";
  did: string;
};
export type TagFacetFeature = {
  $type: "app.bsky.richtext.facet#tag";
  tag: string;
};
export type Facet = {
  index: { byteStart: number; byteEnd: number };
  features: Array<
    LinkFacetFeature | MentionFacetFeature | TagFacetFeature | unknown
  >;
};
export type NagiImage = {
  image: BlobRef;
  alt: string;
  contentWarning?: boolean;
  aspectRatio?: AspectRatio;
};
export type NagiVideo = {
  video: BlobRef;
  alt?: string;
  contentWarning?: boolean;
  aspectRatio?: AspectRatio;
};
/** #gallery の1要素。union なので $type で画像か動画かを区別する。 */
export type NagiGalleryItem =
  | ({ $type: "com.suibari.nagi.post#image" } & NagiImage)
  | ({ $type: "com.suibari.nagi.post#video" } & NagiVideo);
export type PostVideoView = {
  playlist: string;
  thumbnail: string;
  alt?: string;
  contentWarning?: boolean;
  aspectRatio?: AspectRatio;
};
export type NagiLinkCard = {
  uri: string;
  title: string;
  description?: string;
  thumb?: BlobRef;
};
export type NagiPost = {
  $type: "com.suibari.nagi.post";
  text: string;
  facets?: Facet[];
  langs?: string[];
  labels?: SelfLabels;
  createdAt: string;
  /**
   * 作成時に本文または画像へ CW があった投稿。true になった投稿は編集で戻さず、
   * CW をすべて外した後も外部コピーを作らない。
   */
  cwRestricted?: boolean;
  /**
   * こっそりモード。スレッドの公開範囲はルート投稿だけが所有するため、
   * 新しい返信レコードには設定しない。
   */
  kossori?: boolean;
  /** true の投稿には botたんが返信しない。 */
  botSilent?: boolean;
  /** true の返信は直接の返信先へ通知しない。返信以外では効果を持たない。 */
  silentReply?: boolean;
  /**
   * 返信を受け付ける相手。bot は投稿者本人と botたん、nobody は投稿者本人だけが直接返信できる。
   * 省略時は誰でも。投稿時に決まり、変更しない。
   */
  replyGate?: ReplyGate;
  /**
   * 所属チャンネル（com.suibari.nagi.channel）への参照。チャンネルは廃止したので新しい
   * レコードには設定しない。既存の値は AppView がチャンネル名のハッシュタグとして扱う。
   */
  channel?: StrongRef;
  reply?: { root: StrongRef; parent: StrongRef };
  linkCards?: NagiLinkCard[];
  embed?:
    | { $type: "com.suibari.nagi.post#images"; images: NagiImage[] }
    | ({ $type: "com.suibari.nagi.post#video" } & NagiVideo)
    | { $type: "com.suibari.nagi.post#gallery"; items: NagiGalleryItem[] }
    | {
        $type: "com.suibari.nagi.post#quote";
        record: StrongRef;
        images?: NagiImage[];
        /** images と併用できる。引用付きの混在は #gallery ではなくここに持つ。 */
        video?: NagiVideo;
      };
};
export type SelfLabels = {
  $type: "com.atproto.label.defs#selfLabels";
  values: Array<{ val: string }>;
};
/** ユーザーが作るチャンネル。作成者の PDS に置くレコード。 */
export type NagiChannel = {
  $type: "com.suibari.nagi.channel";
  name: string;
  description?: string;
  banner?: BlobRef;
  /** チャンネル上部へ固定する投稿。URI を基準に現在の投稿内容を解決する。 */
  pinnedPost?: StrongRef;
  createdAt: string;
};
export type NagiNews = {
  $type: "com.suibari.nagi.news";
  articleId: string;
  url: string;
  titleJa: string;
  sourceName?: string;
  sourceUrl?: string;
  publishedAt?: string;
  langs: string[];
  createdAt: string;
};
export type NewsView = {
  uri: string;
  cid: string;
  articleId: string;
  url: string;
  title: string;
  sourceName?: string;
  sourceUrl?: string;
  /** OGP画像のURL。画像データはNagiに保存せず、表示時に配信元から直接取得する。 */
  image?: string;
  publishedAt?: string;
  /** botたんのひとこと。ユーザーが追加した直後はまだ無く、空文字になる。 */
  botComment: string;
  /** 自動モデレーションの札。クライアントはこれがあればカード全体を CW で伏せる。 */
  moderationLabels?: string[];
  lang: "ja" | "en";
  createdAt: string;
  indexedAt: string;
  reactions: ReactionView[];
  /** ユーザー追加ニュースの投稿者。botたん所有ニュースでは省略する。 */
  submittedBy?: ActorView;
  unavailable?: boolean;
  /**
   * 話しやすさ 0〜4（専門知識なしで話せる・経験や好みにつながる・成功体験がなくても
   * 答えられる・意見の正しさを争いにくい、の該当数）。my Nagi の1件選定に使う。
   * 導入前の承認では省略する。
   */
  talkScore?: number;
};
/**
 * 全肯定ニュースの「動的枠」。時系列の items とは別枠で返し、items[0] が最新であることを
 * 崩さない（クライアントの未読判定が items[0] に依存している）。
 */
export type RecommendedNewsView = NewsView & {
  /** 「おすすめの理由：〜」に出す関心ジャンル。 */
  reason?: { genre: string };
};
export type NewsPageOutput = Page<NewsView> & {
  recommended?: RecommendedNewsView[];
};
export type NewsSubmissionPreview = {
  articleId: string;
  url: string;
  title: string;
  sourceName: string;
  sourceUrl: string;
  publishedAt?: string;
  image?: string;
};
/** getNewsSubmissionPreview・requestNewsReview の duplicate_news（409）の本文。 */
export type DuplicateNewsError = {
  error: "duplicate_news";
  message: string;
  /** 既存ニュース。運用者が隠したニュースでは付かない。 */
  existing?: { uri: string; cid: string };
};
export type NewsSubmissionState =
  "pending" | "processing" | "approved" | "rejected" | "failed" | "cancelled";
export type NewsSubmissionItem = {
  uri: string;
  cid: string;
  url: string;
  title: string;
  status: NewsSubmissionState;
  reasonCode?: string;
  requestedAt: string;
  finishedAt?: string;
};
export type MyNewsSubmissions = { items: NewsSubmissionItem[] };
export type BluemojiRef = {
  uri: string;
  cid: string;
  name: string;
  alt?: string;
};
export type NagiReaction = {
  $type: "com.suibari.nagi.reaction";
  subject: StrongRef;
  emoji: string;
  bluemoji?: BluemojiRef;
  createdAt: string;
};
/** Nagi で作成した Bluemoji を識別する、同じ rkey のサイドカーレコード。 */
export type NagiBluemoji = {
  $type: "com.suibari.nagi.bluemoji";
  subject: string;
  createdAt: string;
};
export type BluemojiMediaType = `image/${string}` | "application/lottie+zip";
export type BluemojiFacetFormats = {
  $type: "blue.moji.richtext.facet#formats_v0";
  png_128?: string;
  webp_128?: string;
  gif_128?: string;
  apng_128?: boolean;
  lottie?: boolean;
};
/** AppView DB に保存する、固定 Bluemoji Lexicon から選んだ表示資産。 */
export type BluemojiFormats = {
  version: 1;
  asset: {
    kind: "blob" | "bytes";
    mediaType: BluemojiMediaType;
    value: string;
    /** サイズ制限を保持していない既存 DB 行も読み込める。 */
    maxBytes?: number;
  };
};
export type BluemojiItem = {
  $type: "blue.moji.collection.item";
  name: string;
  alt?: string;
  adultOnly?: boolean;
  labels?: SelfLabels;
  copyOf?: string;
  fallbackText?: string;
  createdAt: string;
  formats: { $type: string } & Record<string, unknown>;
};
/** AppView が返すカスタム絵文字。url は blob / inline bytes 共通の資産配信URL。 */
export type EmojiView = {
  uri: string;
  cid: string;
  did: string;
  name: string;
  alt?: string;
  url: string;
  mediaType: BluemojiMediaType;
  formats?: BluemojiFacetFormats;
  /** 運営が全体非表示にした絵文字（API-19）。画像の代わりに名前で表示する。 */
  operatorHidden?: boolean;
};
/** 解説の日英の文。 */
export type EmojiExplanationText = { ja: string; en: string };
/**
 * カスタム絵文字の解説（nagi_client #480）。判定が allow の絵文字にだけある。同じ根拠から書いた2版。
 * short はホバー・長押し用（元ネタと使う場面だけ。ja 80字・en 210文字まで）、
 * long はえもじずかん用（botたんのひとことを含みうる。ja 110字・en 330文字まで）。
 */
export type EmojiExplanationVersions = { short: EmojiExplanationText; long: EmojiExplanationText };
/**
 * uri は絵文字の URI。record は解説の出典の botたんの解説レコード（com.suibari.nagi.emojiExplanation）への
 * strongRef（#385）。AppView がまだ取り込んでいないあいだは省く。コメントの subject には使わない（絵文字の URI を使う）。
 */
export type EmojiExplanationView = { uri: string; record?: { uri: string; cid: string } } & EmojiExplanationVersions;
/** えもじずかんの1件。回数や順位は持たない。解説の無い絵文字は explanation を省く。 */
export type EmojiGuideItem = {
  emoji: EmojiView;
  explanation?: EmojiExplanationVersions;
};
/** えもじずかんの応答。recent は新しい順、popular は無作為の順。同じ絵文字は片方にだけ入る。 */
export type EmojiGuideView = { recent: EmojiGuideItem[]; popular: EmojiGuideItem[] };
/**
 * えもじずかんの詳細に出す作者（#381）。クレジットであって人気の表示ではない。
 * - 停止・凍結中：did と accountStatus だけ（表示名・アバター・handle を返さない）。
 * - 削除済み・AppView がまだ知らない・handle 未解決：did だけ。
 */
export type EmojiAuthorView = {
  did: string;
  handle?: string;
  displayName?: string;
  avatar?: string;
  accountStatus?: AccountInactiveStatus;
};
/**
 * えもじずかんの「くわしく」1枚分（getEmojiCard、#381）。similar は意味の近い順で最大5個、
 * 近いものが無ければ空。距離・順位・回数・重みは持たず、各件に作者は付けない。
 */
export type EmojiCardView = {
  emoji: EmojiView;
  author: EmojiAuthorView;
  explanation?: EmojiExplanationVersions;
  similar: EmojiGuideItem[];
};
/**
 * 文章・ポストから選んだ絵文字の候補1件（suggestEmojis、#380）。距離・順位・利用回数は持たない。
 * explanation は解説の短い版（日英）で、解説の無い絵文字は省く。
 */
export type EmojiSuggestion = { emoji: EmojiView; explanation?: EmojiExplanationText };
/** Unicode 絵文字の候補（searchEmojis の unicode と同じ形）。 */
export type UnicodeEmojiSuggestion = { emoji: string; labelJa: string; labelEn: string };
/** suggestEmojis の応答。意味の近い順。unicode は includeUnicode のときだけ。 */
export type EmojiSuggestionsView = { emojis: EmojiSuggestion[]; unicode?: UnicodeEmojiSuggestion[] };
/**
 * botたんが書くユーザーの日記。本人だけが読むので PDS には置かず、AppView にだけ作る。
 * rkey は `${subject の ":" を "_" にしたもの}-${date}` で決定論的にする。
 */
export type NagiDiary = {
  $type: "com.suibari.nagi.diary";
  /** 日記の対象ユーザーの DID。 */
  subject: string;
  /** ユーザーのローカル日付 "YYYY-MM-DD"。 */
  date: string;
  text: string;
  /** その日の称号。 */
  titleJa?: string;
  titleEn?: string;
  /** 旧日記との読み込み互換用。新規生成では保存しない。 */
  emoji?: string;
  /** 日記生成の材料にした、返信を含むNagiポスト数。 */
  postCount?: number;
  /** その日の材料にこっそり投稿が含まれていたか。表示の出し分けには使わない。 */
  isPrivate?: boolean;
  langs?: string[];
  createdAt: string;
};
/**
 * 感情グラフの点1つ（投稿1件）。getDiaries の期間指定に moods=true を付けたときだけ返る。
 * 日記と同じく本人だけが読む。気分が読み取れた投稿だけで、中立の投稿は含めない。
 */
export type DiaryMoodView = {
  uri: string;
  /** その投稿が入る日記の日付（本人の区切りの時刻で切る。日記と同じ区切り）。 */
  date: string;
  createdAt: string;
  /** -5（深く落ち込んでいる）〜 +5（最高に嬉しい）。0 は含まない。本人が直していればその値。 */
  valence: number;
  /** 本人が setPostMood で直した値なら true（LLM の値のときは付けない）。 */
  edited?: boolean;
  /** 本文の冒頭（最大200字）。 */
  text: string;
  selfLabels?: string[];
  moderationLabels?: string[];
};
/**
 * Bluesky の過去投稿から作った感情グラフの点（由来 source=bluesky、nagi_client#365）。
 * getDiaries の期間指定に moods=true と blueskyMoods=true を付けたときだけ返る。本人だけが読む。
 * 採点結果だけのスナップショットなので本文は無く、本人が直すこと（setPostMood）もできない。
 */
export type BlueskyMoodView = {
  /** Bluesky 投稿の AT-URI。 */
  uri: string;
  /** 日記と同じ区切りで切った日付。 */
  date: string;
  createdAt: string;
  /** -5〜+5。0 は含まない。 */
  valence: number;
  source: "bluesky";
};
/** Bluesky 過去投稿の取り込みの状態（com.suibari.nagi.getBlueskyMoodImport#status）。 */
export type BlueskyMoodImportState =
  | "none"
  | "queued"
  | "scoring"
  | "done"
  | "insufficient"
  | "failed"
  | "canceled";
export type BlueskyMoodImportView = {
  state: BlueskyMoodImportState;
  requestedAt?: string;
  finishedAt?: string;
  /** 対象期間。取得が済んでから。 */
  windowStart?: string;
  windowEnd?: string;
  /** 対象にした投稿数（本文のあるもの）。 */
  postCount: number;
  /** そのうち採点が済んだ数。 */
  scoredCount: number;
  /** グラフに載る点の数（気分が読み取れた投稿）。 */
  moodCount: number;
  /** queued / scoring のとき、自分より前に待っている人数。 */
  queuePosition?: number;
  /** insufficient / failed の理由（too_few_posts / actor_unavailable / fetch_failed / expired）。 */
  error?: string;
  /** これより前は start を受け付けない（取り込みの再実行の間隔）。 */
  retryAfter?: string;
};
export type DiaryView = {
  uri: string;
  cid: string;
  subject: string;
  date: string;
  text: string;
  titleJa?: string;
  titleEn?: string;
  postCount?: number;
  /** その日のリアクション・返信・引用で、本人から多く関わった相手（最大10人）。 */
  involvedActors?: ActorView[];
  /** 11人目以降の関わった相手がいる。 */
  involvedActorsHasMore?: boolean;
  langs?: string[];
  createdAt: string;
  indexedAt: string;
};
/**
 * 自分年表の1件。
 *
 * **固定文言の kind（nagi_joined など）は、サーバでは ja/en を作らない。** 表示文言は
 * クライアントの i18n が持つので、閲覧者がいま選んでいる言語に追従する
 * （サーバで作ると、その行を作った時点の言語で固まってしまう）。
 * title/detail が入るのは LLM が書いた highlight と news_context だけ。
 */
export type ChronicleEventKind =
  /** Nagi にやってきた日。年表の起点。 */
  | "nagi_joined"
  /** botたん（Bluesky側）と関わりはじめた日。Nagi 登録より後のこともある。 */
  | "bot_met"
  | "first_card_ur"
  | "first_card_aar"
  /** 記念日カードを受け取った日。 */
  | "anniversary_card"
  /** 日記から抜いた、その月の出来事。**年表の主役。** */
  | "highlight"
  /**
   * そのころ世の中では。月ごとに1件で全ユーザー共通。
   * その月のまとめの**下に紐づけて**置くので、日付は月末に寄せてある。
   */
  | "news_context";

export type ChronicleEventView = {
  /**
   * 決定論的に導出した安定キー。keyed each と、同日内の並び順の決定に使う。
   * 同じ材料からは常に同じ値になること（ページをまたいで重複排除できる必要がある）。
   */
  id: string;
  kind: ChronicleEventKind;
  /** "YYYY-MM-DD"。timestamptz 由来のものは JST 4:00 始まりで丸めてある。 */
  date: string;
  /** highlight / news_context のときだけ入る。 */
  titleJa?: string;
  titleEn?: string;
  detailJa?: string;
  detailEn?: string;
  /** highlight の由来。UI は /diary?date= へ飛ばす。 */
  diaryDate?: string;
  /** anniversary_card / first_card_* のとき。 */
  card?: CardView;
  /** news_reaction / news_bookmark / news_context のとき。 */
  news?: NewsView;
};

export type ChronicleReadYear = { year: number; revision: string };

export type ChroniclePage = {
  year: number;
  /** 年全体の内容ハッシュ。言語や取得順によらない。 */
  revision: string;
  items: ChronicleEventView[];
  /** 次に返す年（"2025"）。これ以上さかのぼれないときは省略する。 */
  cursor?: string;
  hasMore: boolean;
};

export type NagiProfile = {
  $type: "com.suibari.nagi.profile";
  displayName: string;
  description?: string;
  website?: string;
  avatar?: BlobRef;
  createdAt: string;
};
export type ActorView = {
  did: string;
  handle: string;
  displayName?: string;
  description?: string;
  avatar?: string;
  /** botたん本人か。バッジ表示はアクター単位で判定する（PostView.isBot は同じ式の派生）。 */
  isBot?: boolean;
  /** 超ポジティブLv（Blueskyと共通のカウンタ。100以上もそのまま返す）。0のときは付けない。 */
  superPositiveLevel?: number;
  /**
   * 現在の称号（Blueskyと共通の followers.current_title_*）。
   * Bluesky のラベルは24時間で失効するが、こちらは次の日記/占いが上書きするまで維持される。
   * 表示側が UI 言語で出し分けるので両方返す。
   */
  currentTitle?: { ja: string; en: string };
  /**
   * 「今日のナギカツ部長」＝ 直前に閉じた日の受賞者。
   *
   * **毎日ひとりだけが持ち、1日で消える。** 累積は出さない（累積表示は競争圧力になるとして
   * 超ポジティブLvが既に非表示にされている。docs/zenkatsu.md）。
   * プロフィールとフィードなどの投稿者情報に埋める。
   */
  zenkatsuChief?: boolean;
  /**
   * アカウントが停止（deactivated）・凍結（takendown / suspended）中（#330）。
   * 付いているときは表示名・自己紹介・アバターを返さないので、表示側は「停止中のアカウント」と出す。
   * 判定はそのアカウントの PDS の com.atproto.sync.getRepoStatus で、リレーだけの凍結では付かない。
   */
  accountStatus?: AccountInactiveStatus;
};
/** 表示を止めるアカウントの状態。削除（deleted）はデータごと消すので、ここには来ない。 */
export type AccountInactiveStatus = "deactivated" | "takendown" | "suspended";
export type ReactionView = {
  emoji: string;
  bluemoji?: EmojiView;
  reactors: ActorView[];
  hasMoreReactors?: boolean;
  reactedByMe?: boolean;
  viewerReactionUri?: string;
  /** 閲覧者自身のリアクションが、運営の判断で他の人に表示されていない（API-19）。 */
  viewerReactionHidden?: boolean;
};
export type PostView = {
  /** 閲覧者がこの投稿へ直接返信できない（親の replyGate による）。投稿者本人には付けない。 */
  replyDisabled?: boolean;
  /** 記事表示。新規記事の正本は site.standard.document。 */
  article?: boolean;
  /** Bluesky にもクロスポストした投稿。閲覧者にかかわらず返す（API-24）。こっそりには付けない。 */
  crossposted?: boolean;
  /**
   * Bluesky に同時投稿したコピーへの参照。**作者本人にだけ返す。**
   * root はコピーの先頭、tail は分割したときの末尾、threadRoot は Bluesky 上のスレッドの先頭。
   */
  crosspost?: { root: StrongRef; tail: StrongRef; threadRoot: StrongRef };
  /** 3行日記表示。正本は com.suibari.trilinesat.diary。画像は images の添字で指す。 */
  trilines?: {
    lines: { text: string; imageIndex?: number }[];
    /** TriLinesAt の♡（新旧 like コレクション）が1件以上あるとき true。無い・照会できないときは付けない。 */
    liked?: boolean;
  };
  uri: string;
  cid: string;
  author: ActorView;
  text: string;
  facets?: Facet[];
  /** text 内の ||...|| から導出した、区切りを除く UTF-8 バイト範囲。 */
  contentWarning?: { byteStart: number; byteEnd: number };
  langs?: string[];
  /** 投稿者自身がレコードへ埋め込んだNagiセルフラベル。 */
  selfLabels?: string[];
  /** 現在CIDについて自動判定が付けたラベル。AppViewのPostgresが唯一の出所。 */
  moderationLabels?: string[];
  createdAt: string;
  indexedAt: string;
  reply?: { root: StrongRef; parent: StrongRef };
  images?: Array<{
    url: string;
    alt: string;
    contentWarning?: boolean;
    aspectRatio?: AspectRatio;
  }>;
  /** video.bsky.app が配信する HLS とサムネイル。 */
  video?: PostVideoView;
  linkCards?: Array<{
    uri: string;
    title: string;
    description?: string;
    thumb?: string;
  }>;
  quote?:
    | { kind: "post"; post: PostView }
    | { kind: "news"; news: NewsView }
    | { kind: "radio"; radio: RadioQuoteView };
  reactions: ReactionView[];
  isBot: boolean;
  isAffirmation: boolean;
  /** 作成時から CW 運用であり、外部コピーを永久に作らない投稿。 */
  cwRestricted?: boolean;
  /** このレコード自身のこっそり値。新規データではスレッドルートだけが持つ。 */
  kossori?: boolean;
  /** ルート投稿から解決した、スレッド全体の有効なこっそり状態。 */
  threadKossori?: boolean;
  /** 投稿後に編集された（AppView が cid 変化を観測した）か。UI の「編集済み」バッジ用。 */
  edited?: boolean;
  deleted?: boolean;
  /** 投稿者による削除と AppView の保存拒否を表示側で区別する。 */
  /** operator-hidden は運営の全体非表示（API-19）。作者本人には付かず、operatorHidden が付く。 */
  /** account-inactive は投稿者のアカウントが停止・凍結中（#330）。本文・画像は返さない。 */
  unavailableReason?:
    | "moderation-policy"
    | "processing-failed"
    | "operator-hidden"
    | "account-inactive";
  /** 作者本人の投稿が、運営の判断で他の人に表示されていない（API-19）。 */
  operatorHidden?: boolean;
};
export type BotReplyState = "pending" | "processing" | "posted" | "failed";
/**
 * 会話グループ化ビュー。ルートに続けて、bot返信を含むバブルを枝ごとの順で表示する。
 */
/** 会話グループ内の1バブル。depth はルートからの返信ホップ数(root=0, 直リプ=1, ...)。 */
export type ConversationBubble = { post: PostView; depth: number };
export type ConversationView = {
  /** スレッドルートURI。dedup/マージ/DOMキーの安定キー。 */
  threadRootUri: string;
  /** スレッドの起点。常に先頭に表示する。 */
  root: PostView;
  /** 枝順の末尾3件の返信（bot返信を含む・深さ付き）。 */
  bubbles: ConversationBubble[];
  /** ルートと最新群の間に畳まれた件数。0 なら区切りを出さない。 */
  hiddenCount: number;
  /** 共有可視バブルの総数（root 含む）。1 なら単独投稿。 */
  totalCount: number;
  /** 代表投稿が botたんの返信を待っている状態。返信 indexed 済みなら付かない。 */
  awaitingBotReply?: "pending" | "processing" | "failed";
};
export type FeedItem = PostView & {
  replyParent?: PostView;
  botReply?: PostView;
  botReplyState?: BotReplyState;
  /** 会話ブロックとして描画するためのデータ。 */
  conversation?: ConversationView;
};
export type Page<T> = {
  items: T[];
  cursor?: string;
  hasMore: boolean;
  botActor?: ActorView;
};
export type ProfileFeedFilter = "posts" | "replies" | "media" | "reactions";
export type ProfileDetail = ActorView & {
  postCount: number;
  /** 当日だけ true。非公開の生年月日・生年・月日は返さない。 */
  isBirthday?: boolean;
  firstPostAt?: string;
  joinedAt?: string;
  /** botたんの自動分析コメント。閲覧者の lang に合わせた本文（無ければ undefined）。 */
  comment?: string;
  /**
   * 名刺カード用の短いひとこと。閲覧者の lang に合わせた本文。
   * prompt_version が v1 のままの行では undefined になるので、名刺側は comment から詰める。
   */
  tagline?: string;
  /** 名刺カードに載せる、ユーザーを表すハッシュタグ3つ（`#` は含まない）。 */
  tags?: string[];
  /** プロフィールUIに表示する興味テーマの候補。表示側で3件をランダム選出する。 */
  interestKeywords?: string[];
  /** 名刺の更新日（= 分析の更新日時）。 */
  cardUpdatedAt?: string;
  /** 本人がシェアしている最新のふりかえりの年（SEASON-07）。シェアしていなければ付かない。 */
  sharedWrappedYear?: number;
  /** 最近使っているアプリを、最後に使った順に（PROFILE-13）。無い・本人が表示しない設定にしているなら付かない。 */
  apps?: ProfileAppSummary[];
};
/** 表示言語ごとの文言。文字列だけなら、どの言語でも同じものを出す。 */
export type LocalizedText = string | { ja: string; en: string };
/** 使っているアプリの名前・リンク・アイコン。 */
export type ProfileAppSummary = {
  id: string;
  name: LocalizedText;
  /** 公式サイト。特定のサービスに限らないものには無い。 */
  url?: string;
  /** AppView の origin からの相対パス。 */
  icon: string;
  /** 省略したものと、クライアントが知らないものは標準の見た目で描く（PROFILE-19）。 */
  look?: ProfileAppLook;
};
/** アプリごとの雰囲気の名前。 */
export type ProfileAppLook =
  | "paper"
  | "letter"
  | "quest"
  | "record"
  | "cards"
  | "scoreboard"
  | "stickers";
/** アプリごとの表示の設定（PROFILE-15・PROFILE-17）。本人にだけ返す。 */
export type ProfileAppChoice = ProfileAppSummary & {
  /** プロフィールに何が出るか。 */
  description: LocalizedText;
  shown: boolean;
  /** ほかの開発元のアプリ。既定では出さない。 */
  optional?: true;
};
export type ProfileAppItem = {
  /** 行の頭に小さく添える印（番号・守備位置など）。 */
  label?: LocalizedText;
  text: LocalizedText;
  /** 下に小さく添える1行（説明・リンク先のドメインなど）。 */
  detail?: LocalizedText;
  /** 行の後ろに添える補足（枚数など）。 */
  note?: LocalizedText;
  image?: { url: string; alt: string };
  href?: string;
};
/**
 * ウィジェットの中身。アプリの種類に依らない部品の組み合わせで表し、クライアントは id を見ずに描ける。
 * 上から avatar / title / note / caption、lead / body、items、link の順に並ぶ。
 */
export type ProfileAppContent = {
  /** 中身全体のリンク先。items が個別の href を持つときは付けない。 */
  href?: string;
  /** Nagi の中でも読める3行日記の URI。未ログインの閲覧者はこちらへつなぐ（PROFILE-14）。 */
  diaryUri?: string;
  /** url が無ければ、クライアントは持ち主のアバターで補う。 */
  avatar?: { name: string; url?: string };
  title?: LocalizedText;
  note?: LocalizedText;
  caption?: LocalizedText;
  /** 曲のジャケット。AppView の origin からの相対パス。レコードの見た目だけが使い、無い曲は 404 を返す。 */
  jacket?: string;
  /** label は読み上げ用。 */
  lead?: { label: LocalizedText; text: LocalizedText };
  body?: { label: LocalizedText; text: LocalizedText };
  items?: ProfileAppItem[];
  /** items の並べ方。省略すると縦の一覧。 */
  layout?: "grid";
  link?: { text: LocalizedText; url: string };
};
export type ProfileAppView = ProfileAppSummary & {
  usedAt?: string;
  /** 名前とアイコンだけのアプリと、中身を読めなかったときは付かない。 */
  content?: ProfileAppContent;
};
export type ProfileAppsView = { apps: ProfileAppView[] };
export type ProfileNewsReactionItem = { kind: "news"; news: NewsView };
/**
 * こっそり投稿に対するリアクション。作者も本文も辿れないので、リアクションタブでは
 * 中身の代わりにこれを返す。黙って落とすと「押したはずのものが無い」になるため、
 * 件数と時系列の位置は保ったままプレースホルダとして描画する。
 */
export type ProfileKossoriReactionItem = {
  kind: "kossori";
  /** リアクションの識別用。ページングとキー付けにだけ使う。 */
  reactionUri: string;
  reactedAt: string;
  /** 元投稿を伏せたまま、本人が押したリアクションだけを表示する。 */
  emoji: string;
  bluemoji?: EmojiView;
};
export type ProfileFeedItem =
  FeedItem | ProfileNewsReactionItem | ProfileKossoriReactionItem;
export type ProfilePage = {
  profile: ProfileDetail;
  feed: Page<ProfileFeedItem>;
};
export type ThreadView = {
  post: FeedItem;
  replies: FeedItem[];
  botActor?: ActorView;
};
export type NotificationView = {
  id: string;
  /** "analysis" は名刺（自動分析）の更新。actor は常に botたん、post も diary も付かない。 */
  /** "gift" はおすそわけボードに置いたカードが届いた。actor は受け取った人、cardSubject にカードが入る。 */
  /** "chronicle" は年表に週のトピックが載った。actor は常に botたん、post も diary も付かない。 */
  /** "mood" は新しく始めた人の最初の気持ちが感情グラフに載った。actor は常に botたん、post も diary も付かない。 */
  /** "advent" はアドベントカレンダーのカードに選ばれた。actor は常に botたん。reasonUri の末尾が日付（at://did/advent/2026-12-03）。 */
  /**
   * "cardCandidate" は名刺の候補ができた（#406）。actor は常に botたん、businessCardCandidate に候補が入る。
   * いまの候補の通知だけを返す（選んだ・置き換わった候補の通知は返さない）。通知設定は analysis（名刺）に従う。
   */
  type:
    | "reply"
    | "reaction"
    | "mention"
    | "diary"
    | "analysis"
    | "gift"
    | "emoji"
    | "chronicle"
    | "mood"
    | "advent"
    | "cardCandidate";
  actor: ActorView;
  post?: PostView;
  /** type が "diary" のときの日記本体。post は付かない。 */
  diary?: DiaryView;
  /**
   * type が "reaction" のときの、押された絵文字。まとめた通知では最後に押された1つ。
   * 全部を出すには reactions を使う（これは reactions 導入前のクライアント向け）。
   */
  reaction?: { emoji: string; bluemoji?: EmojiView };
  /**
   * type が "reaction" のときの、まとめた絵文字すべて（押された順）。
   * 同じ相手・同じ対象への反応は、最初の反応から5分間を1件の通知にまとめる。
   */
  reactions?: { emoji: string; bluemoji?: EmojiView }[];
  /**
   * subject がゼンカツの提出・ドローの控えのときの中身。post には入らないので、
   * これが無いと「リアクションされた」とだけ出て何にされたのか分からなくなる。
   */
  cardSubject?: NotificationCardSubject;
  /** type が "cardCandidate" のときの候補。 */
  businessCardCandidate?: BusinessCardCandidateView;
  subjectUri: string;
  reasonUri: string;
  createdAt: string;
  readAt?: string;
};
export type SearchActorsResult = { actors: ActorView[] };
export type SearchTagsResult = { tags: { tag: string; count: number }[] };
export type SearchEmojisResult = { emojis: EmojiView[]; cursor?: string };
export type GetEmojiResult = { emoji: EmojiView };
export type DeleteAccountDataResult = { success: true };
/**
 * ミュート対象の種別。actor は相手の DID、tag はハッシュタグ（先頭の # を除いた小文字）を指す。
 * 廃止したチャンネルのミュートは、チャンネル名の tag ミュートへ移した。
 */
/**
 * post・reaction・emoji は通報時に「自分には表示しない」を選んだもの（MOD-06）。
 * reaction の subject は "<送り手DID> <投稿URI>"。
 */
export type MuteSubjectType = "actor" | "tag" | "post" | "reaction" | "emoji";
/** 自分のミュート一覧。本人以外には決して返さない。 */
/** ミュートした投稿・リアクション・絵文字の1件（設定画面の表示用）。 */
export type MutedContentView = {
  subjectType: "post" | "reaction" | "emoji";
  subject: string;
  reactor?: ActorView;
  post?: { author: ActorView; text: string };
  emoji?: EmojiView;
  emojiName?: string;
  createdAt: string;
};
export type MutesView = { actors: ActorView[]; tags: string[]; contents?: MutedContentView[] };
/** リアクションの通報で選ぶ送り手。reactions は付けた絵文字（新しい順）。 */
export type ReactionSenderView = {
  actor: ActorView;
  reactions: { emoji: string; bluemoji?: EmojiView }[];
};
export type SetMuteInput = {
  subjectType: MuteSubjectType;
  subject: string;
  muted: boolean;
};
export type SetMuteResult = { muted: boolean };
/** ホームに表示するユーザーの非公開一覧。認証した所有者本人にしか返さない。 */
export type PrivateListView = { members: ActorView[]; limit: 200 };
/**
 * my Nagi の「リスト動向」セクション。1人につき最新1件しか返さないので、
 * 活発な相手が枠を埋め尽くさない。ページングはしない（もっと見るで既存 TL へ送る）。
 */
export type MyNagiListUser = { actor: ActorView; post: FeedItem };
export type MyNagiView = {
  listUsers: MyNagiListUser[];
};
export type SetPrivateListMemberInput = {
  memberDid: string;
  included: boolean;
};
export type SetPrivateListMemberResult = {
  memberDid: string;
  included: boolean;
};

export type BookmarkSubjectType = "post" | "news" | "diary";
export type BookmarkFolderView = {
  id: string;
  name: string;
  isDefault: boolean;
  count: number;
  createdAt: string;
  updatedAt: string;
};
export type BookmarkStateView = {
  subjectUri: string;
  folderId?: string;
  createdAt?: string;
};
export type BookmarkUnavailableView = {
  kind: "unavailable";
  subjectType: BookmarkSubjectType;
  subjectUri: string;
};
export type BookmarkItemView = {
  id: string;
  folderId: string;
  subjectUri: string;
  createdAt: string;
  content:
    | { kind: "post"; post: PostView }
    | { kind: "news"; news: NewsView }
    | { kind: "diary"; diary: DiaryView }
    | BookmarkUnavailableView;
};
export type BookmarkFoldersView = {
  folders: BookmarkFolderView[];
  folderLimit: number;
  bookmarkLimit: number;
  lastFolderId?: string;
  lastFolderUpdatedAt?: string;
};
export type BookmarksPage = {
  items: BookmarkItemView[];
  cursor?: string;
  hasMore: boolean;
  botActor?: ActorView;
};

// ---------------------------------------------------------------------------
// 端末をまたいで同期する設定（既読位置・お気に入り絵文字）
// ---------------------------------------------------------------------------
/** my Nagi のドットを持つセクション。既読位置はセクションごとに1つ。 */
export type ReadPositionSection =
  "bot" | "community" | "list" | "channels" | "news";
export const READ_POSITION_SECTIONS: readonly ReadPositionSection[] = [
  "bot",
  "community",
  "list",
  "channels",
  "news",
] as const;
/**
 * 「ここまで読んだ」位置。新旧は (indexedAt, uri) の辞書順で比較する
 * （AppView のタイムライン順 indexedAt DESC, uri DESC と同じ規則）。
 */
export type ReadPosition = {
  section: ReadPositionSection;
  indexedAt: string;
  uri: string;
};
/** お気に入り絵文字1つ。クライアントの localStorage と同じ形をそのまま保存する。 */
export type EmojiFavorite =
  { kind: "unicode"; emoji: string } | { kind: "custom"; emoji: EmojiView };
/** お気に入りパレットの上限。クライアントの MAX_FAVORITES と揃える。 */
export const EMOJI_FAVORITES_LIMIT = 32;
/** お気に入りタグの上限と1つの長さ。クライアントの tags/favorites と揃える。 */
export const TAG_FAVORITES_LIMIT = 32;
export const TAG_FAVORITE_MAX_LENGTH = 64;
/**
 * フィードのタブ1枚の種別。
 * list / custom は「入れ物」で、どれを指すかは source が持つ（list はいまホームだけ、
 * custom はいまおすすめだけ）。将来ユーザーが定義した Nagi のカスタムフィードも custom に入る。
 * bsky は Bluesky のフィードジェネレータで、クライアントがユーザーの PDS 経由で読む。
 */
export type FeedTabKind =
  "list" | "global" | "custom" | "hashtag" | "search" | "bsky";
export const FEED_TAB_KINDS: readonly FeedTabKind[] = [
  "list",
  "global",
  "custom",
  "hashtag",
  "search",
  "bsky",
] as const;
/**
 * list / custom が指す組み込みの中身。bsky の following は Bluesky のホームタイムライン
 * （フォロー中）で、uri の代わりにこれで指す。
 * 旧クライアントが書く custom の "affirmation" は、読むときに "recommended" へ寄せる。
 */
export type FeedTabSource = "home" | "recommended" | "following";
export const FEED_TAB_SOURCES: readonly FeedTabSource[] = [
  "home",
  "recommended",
  "following",
] as const;
/**
 * フィードのタブ1枚。種別ごとの union にせずフラットに持つのは、lexicon で
 * タグ付き union を表しづらく、将来の種別追加を optional フィールドの追加で
 * 吸収したいため。どのフィールドが要るかは kind ごとに parse 側で見る。
 */
export type FeedTab = {
  id: string;
  kind: FeedTabKind;
  /**
   * kind が list / custom のときの参照先（list=home, custom=recommended）。
   * kind が bsky のときは following（Bluesky のホームタイムライン）だけを取り、uri と排他。
   */
  source?: FeedTabSource;
  /**
   * kind==='search' のときは自由文の保存クエリ、kind==='hashtag' のときはタグ
   * （先頭の # を除いた小文字）。
   */
  query?: string;
  /** kind==='bsky' のときの app.bsky.feed.generator の AT-URI。source: following なら持たない。 */
  uri?: string;
  /** 表示名のスナップショット。権威は query / uri 側で、これは初回描画用。 */
  label?: string;
};
/** タブ数の上限。 */
export const FEED_TABS_LIMIT = 16;
export const NAGI_SUPPORTED_LANGUAGES = [
  "ar",
  "bn",
  "bg",
  "zh",
  "hr",
  "cs",
  "da",
  "nl",
  "en",
  "et",
  "fi",
  "fr",
  "de",
  "el",
  "he",
  "hi",
  "hu",
  "id",
  "it",
  "ja",
  "ko",
  "lv",
  "lt",
  "no",
  "pl",
  "pt",
  "ro",
  "ru",
  "sr",
  "sk",
  "sl",
  "es",
  "sw",
  "sv",
  "th",
  "tr",
  "uk",
  "vi",
] as const;
export type NagiSupportedLanguage = (typeof NAGI_SUPPORTED_LANGUAGES)[number];
export type SyncedLanguagePreference = "browser" | NagiSupportedLanguage;
export type SyncedLanguagePreferences = {
  post: SyncedLanguagePreference;
  translation: SyncedLanguagePreference;
  provider: "kagi" | "deepl" | "google";
  autoTranslate: boolean;
};
export type ModerationPreference = "warn" | "hide" | "ignore";
export type SyncedModerationPreferences = {
  automatic: ModerationPreference;
  selfAi: ModerationPreference;
  selfNsfw: ModerationPreference;
};
/**
 * Bluesky の通知の Push（クライアント仕様 NOTIFY-08）。Nagi の通知と違い、未設定は無効
 * （push も list も false）として扱う。一覧は Bluesky 側にあるので list は使わない。
 */
export const BLUESKY_PUSH_CATEGORIES = [
  "blueskyReply",
  "blueskyMention",
  "blueskyQuote",
  "blueskyLike",
  "blueskyRepost",
  "blueskyFollow",
] as const;
export type BlueskyPushCategory = (typeof BLUESKY_PUSH_CATEGORIES)[number];

/**
 * 通知設定のカテゴリ。Bluesky の app.bsky.notification.defs#preferences に倣い、
 * 種別ごとに「通知欄に出すか（list）」「プッシュするか（push）」を持つ。
 *
 * 通知種別（nagi.notifications.type）とほぼ1対1だが、botInteraction だけは
 * 「botたんからの返信・メンション・リアクション」を人からのものと分けるための合成カテゴリ。
 * botたんの返信は来て当たり前なので、人からの返信は鳴らしつつこちらだけ止めたい需要がある。
 *
 * 種別 emoji（絵文字の生成完了）はもう作られないので、カテゴリにしない。
 * 過去の行は設定の対象外として、これまでどおり通知欄に出る。
 */
export const NOTIFICATION_PREFERENCE_CATEGORIES = [
  "reply",
  "mention",
  "reaction",
  "botInteraction",
  "diary",
  /** 名刺。名刺の候補（cardCandidate、#406）もこの設定に従う。候補の通知は Push しない。 */
  "analysis",
  "chronicle",
  "mood",
  "gift",
  /**
   * 季節の特別なお知らせ。種別と1対1ではなく、期間限定の催しの通知を束ねる
   * （アドベントカレンダー。今後おみくじなども入れる）。
   */
  "seasonal",
  /** Nagiからのお知らせ（NOTIFY-13）。Push だけで、通知欄に行を持たない。list は使わない。 */
  "announcement",
  /**
   * おるすばんbotたん（#423）ができたときの Push。通知欄に行を持たない。list は使わない。
   * 1日1回まで、深夜（1:00〜6:59）は朝7時へ回す。文面に投稿の内容を含めない。
   */
  "homeDigest",
  ...BLUESKY_PUSH_CATEGORIES,
] as const;

export type NotificationPreferenceCategory =
  (typeof NOTIFICATION_PREFERENCE_CATEGORIES)[number];
export type NotificationPreference = { list: boolean; push: boolean };
/** 省略したカテゴリは既定（list / push とも true）として扱う。Bluesky のカテゴリだけは既定が false。 */
export type NotificationPreferences = Partial<
  Record<NotificationPreferenceCategory, NotificationPreference>
>;
/** 日記の「1日」を決める設定。本人にだけ返す。 */
export type DiaryDayPreferences = {
  /** Nagi を開いたときにブラウザから届いたタイムゾーン（IANA 名）。 */
  detectedTimezone?: string;
  /** 本人が選んだタイムゾーン。あれば自動検出より優先する。 */
  manualTimezone?: string;
  /** 区切りの時刻（18〜23, 0〜6）。既定は22。 */
  startHour: number;
  /** 今開いている日に使っている設定。effectiveFrom はその設定が有効になった日（推定のままなら省略）。 */
  current: { timezone: string; startHour: number; effectiveFrom?: string };
  /** まだ有効になっていない変更。effectiveFrom の日の日記から反映される。 */
  pending?: { timezone: string; startHour: number; effectiveFrom: string };
};
/**
 * 本人が止められる botたんの機能（#407・#405、#406 もここへ足す）。キーごとに ON/OFF を持ち、
 * 既定はすべて ON。クライアントはキーを見てメニューの入口を出し入れする。
 *
 * - activityAnalysis: アクティビティ解析。日記・感情グラフ・自分年表・ふりかえり・関心テーマ
 *   （プロフィールの関心タグ・ニュースのおすすめ理由）と、Bluesky からの感情グラフの引き継ぎ。
 *   止めていた期間の投稿は、再開した後も解析しない。記録は退会のときだけ消す。
 * - drawingGift: プレゼントお絵描き（気持ちが大きく動いた投稿へ贈る絵）。依頼のお絵描きは止めない。
 * - postAssist: おたすけbotたん（書きかけへのひとこと）。絵文字の候補（suggestEmojis）も一緒に止まる。
 * - autoReaction: botたんの最初の1件のリアクション（返信前・ゼンカツ総評後・ようこそ）。
 * - radio: botたんラジオ。メニューから外し、自動選曲もしない。過去の選曲は残す。
 * - spacesBadge: ナビの Space に付く「開催中」の印。保存だけで、出し入れはクライアント。
 * - videoSelection: 夜の動画の紹介候補。DID 単位で Nagi と Bluesky の両方の投稿に効く。
 * - businessCard: 名刺（#406）。止めると候補を作らず、今の名刺（プロフィールの名刺・ひとこと・ホバー）も
 *   出さない。再開しても前の名刺は戻らず、新しい候補を選ぶまで空のまま。
 * - homeDigest: おるすばんbotたん（#423）。止めると要約を作らず、今の要約も消す。Push も止まる。
 *
 * activityAnalysis 以外の保存先は affirmative_bot.feature_opt_outs（database の botFeatureSwitches.ts）。
 */
export const NAGI_FEATURE_SWITCHES = [
  "activityAnalysis",
  "drawingGift",
  "postAssist",
  "autoReaction",
  "radio",
  "spacesBadge",
  "videoSelection",
  "businessCard",
  "homeDigest",
] as const;
export type NagiFeatureSwitch = (typeof NAGI_FEATURE_SWITCHES)[number];
/** getPreferences は全キーを返す。旧 AppView は featureSwitches 自体を返さない（すべて ON として扱う）。 */
export type FeatureSwitches = Record<NagiFeatureSwitch, boolean>;
/** 名刺の候補の、1言語ぶんの中身。 */
export type BusinessCardCandidateText = {
  /** botたんのひとこと（プロフィールの吹き出し）。 */
  comment: string;
  /** 名刺の短い紹介文。無ければ comment から詰める。 */
  tagline?: string;
  /** 名刺のハッシュタグ（`#` は含まない）。 */
  tags: string[];
};
/**
 * 名刺の候補（#406）。本人が「これにする」を選ぶまでプロフィールには出ない。1人1件（最新だけ）。
 * 日英の両方を返す（通知と設定の取得は言語を受け取らないため）。
 */
export type BusinessCardCandidateView = {
  /** putPreferences の acceptBusinessCardCandidate に渡す。置き換わると変わる。 */
  id: string;
  createdAt: string;
  ja: BusinessCardCandidateText;
  en: BusinessCardCandidateText;
};
export type PreferencesView = {
  /** 年ごとに最後に読んだ内容ハッシュ。1アカウント・1年につき1件。 */
  chronicleReadYears?: ChronicleReadYear[];
  /** 直近の回（1月のうちは前年）のアドカレの既読。まだ一度も見ていなければ付かない。旧 AppView も返さない。 */
  adventRead?: AdventReadState;
  /** ふりかえり・初凪の既読（見た年）。旧 AppView は返さない。 */
  seasonalSeen?: SeasonalSeen[];
  /** 閉じたお知らせの id。旧 AppView は返さない。 */
  announcementsClosed?: string[];
  /** 本人のふりかえりの結果ができている年。まだ無ければ付かない（未読の点はこれがあるときだけ出す）。 */
  wrappedReadyYear?: number;
  readPositions: ReadPosition[];
  emojiFavorites: EmojiFavorite[];
  /** 未同期（まだ一度も書き込んでいない）なら undefined。 */
  emojiFavoritesUpdatedAt?: string;
  feedTabs: FeedTab[];
  /** 未設定（一度もカスタムしていない）なら undefined。クライアントは既定タブを使う。 */
  feedTabsUpdatedAt?: string;
  /** お気に入りタグ（正規形、表示順）。旧 AppView は返さない。 */
  tagFavorites?: string[];
  /** 未同期（まだ一度も書き込んでいない）なら undefined。 */
  tagFavoritesUpdatedAt?: string;
  /** botたんからの返信確率（0〜100%）。未設定なら undefined。 */
  replyFreq?: number;
  /** Nagi の通常の返事の長さ。旧 AppView は返さない（normal として扱う）。 */
  replyLength?: NagiReplyLength;
  /** プロフィールに使っているアプリを出すか（PROFILE-15）。旧 AppView は返さない（true として扱う）。 */
  showProfileApps?: boolean;
  /** アプリごとの表示の設定（API-28）。旧 AppView は返さない。 */
  profileAppChoices?: ProfileAppChoice[];
  /** botたんに呼んでほしい名前。未設定なら undefined＝表示名で呼ばれる。 */
  preferredName?: string;
  languagePreferences?: SyncedLanguagePreferences;
  languagePreferencesUpdatedAt?: string;
  moderationPreferences?: SyncedModerationPreferences;
  moderationPreferencesUpdatedAt?: string;
  /** 通知設定。未設定（一度も保存していない）なら undefined＝すべて既定。 */
  notificationPreferences?: NotificationPreferences;
  notificationPreferencesUpdatedAt?: string;
  lastBookmarkFolderId?: string;
  lastBookmarkFolderUpdatedAt?: string;
  /**
   * 年齢確認の状態。本人にだけ返す（getPreferences は requiredServiceAuth 必須で、
   * 他人の分は引けない）。declared が false なら未申告＝未成年扱い。
   */
  ageAssurance?: {
    isAdult: boolean;
    declared: boolean;
    /** 申告済みなら本人が確認できるよう返す。legacy 扱いの既存ユーザーは未申告なので省略。 */
    birthDate?: string;
  };
  /** 日記の1日の区切り。旧 AppView は返さない。 */
  diaryDay?: DiaryDayPreferences;
  /** botたんの機能の ON/OFF。旧 AppView は返さない（すべて ON として扱う）。 */
  featureSwitches?: FeatureSwitches;
  /** まだ選んでいない名刺の候補（#406）。名刺を止めているとき・候補が無いときは付かない。 */
  businessCardCandidate?: BusinessCardCandidateView;
};
export type PutPreferencesInput = {
  /**
   * Nagi を開いたときにブラウザが検出したタイムゾーン（IANA 名）。手動で選んでいる間は送らない。
   * UTC や Etc/* は本当の場所を隠す設定で返ることがあるので、受け取っても使わない。
   */
  detectedTimezone?: string;
  /**
   * 日記の1日の区切り。timezone に null を送ると自動検出に戻す。startHour は 18〜23, 0〜6。
   * 送った項目だけを変える。
   */
  diaryDay?: { timezone?: string | null; startHour?: number };
  /** 表示した年のハッシュ。現在の内容と一致する版だけを既読にする。 */
  chronicleReadYears?: ChronicleReadYear[];
  adventRead?: PutAdventReadInput;
  /** 見た季節イベント。送ったものを既読に足すだけで、未読へは戻せない。 */
  seasonalSeen?: SeasonalSeen[];
  /** 閉じたお知らせの id。足すだけで、開いた状態へは戻せない。 */
  announcementsClosed?: string[];
  readPositions?: ReadPosition[];
  emojiFavorites?: EmojiFavorite[];
  /** emojiFavorites を送るときは必須。保存済みより古ければ書き込まない。 */
  emojiFavoritesUpdatedAt?: string;
  feedTabs?: FeedTab[];
  /** feedTabs を送るときは必須。保存済みより古ければ書き込まない。 */
  feedTabsUpdatedAt?: string;
  tagFavorites?: string[];
  /** tagFavorites を送るときは必須。保存済みより古ければ書き込まない。 */
  tagFavoritesUpdatedAt?: string;
  /** botたんからの返信確率（0〜100%）。送らなければ変更しない。 */
  replyFreq?: number;
  /** Nagi の通常の返事の長さ。送らなければ変更しない。 */
  replyLength?: NagiReplyLength;
  /** プロフィールに使っているアプリを出すか。送らなければ変更しない。 */
  showProfileApps?: boolean;
  /** 1アプリだけ出す・止める。ほかのアプリの状態は変えない。 */
  profileAppChoice?: { id: string; shown: boolean };
  /** 機能の ON/OFF。送ったキーだけを変える。知らないキーは 400。 */
  featureSwitches?: Partial<FeatureSwitches>;
  /**
   * 名刺の候補を「これにする」（#406）。値は候補の id。いまの候補と違えば 409 card_candidate_replaced。
   * 「名刺をやめる」は featureSwitches.businessCard: false。
   */
  acceptBusinessCardCandidate?: string;
  /**
   * botたんに呼んでほしい名前。空文字を送ると登録を解除して表示名に戻す。
   * 送らなければ変更しない（他の項目と同じく差分更新）。
   */
  preferredName?: string;
  languagePreferences?: SyncedLanguagePreferences;
  languagePreferencesUpdatedAt?: string;
  moderationPreferences?: SyncedModerationPreferences;
  moderationPreferencesUpdatedAt?: string;
  /** 全カテゴリ分をまとめて送る（部分更新ではなく丸ごと置き換え）。 */
  notificationPreferences?: NotificationPreferences;
  /** notificationPreferences を送るときは必須。保存済みより古ければ書き込まない。 */
  notificationPreferencesUpdatedAt?: string;
  lastBookmarkFolderId?: string | null;
  lastBookmarkFolderUpdatedAt?: string;
  /**
   * 生年月日の申告。YYYY-MM-DD。設定できるのは1度だけで、以後は 409 を返す
   * （成人向けコンテンツを見るために年齢を上書きされないようにするため）。
   */
  birthDate?: string;
  /** 旧クライアント互換のため受け付けるが使わない。保護者同意の要件は廃止した。 */
  parentalConsent?: boolean;
};
export type PutPreferencesResult = PreferencesView;

export type DraftLinkCard = {
  uri: string;
  title: string;
  description?: string;
};
export type DraftContent = {
  articleTitle?: string;
  articleTags?: string[];
  text: string;
  mentions: Array<{ start: number; end: number; did: string; handle: string }>;
  emojis: Array<{ start: number; end: number; uri: string }>;
  linkCards: DraftLinkCard[];
  dismissedUrls: string[];
  quoteUri?: string;
};
export type DraftView = DraftContent & {
  id: string;
  createdAt: string;
  updatedAt: string;
};
export type DraftSummary = {
  articleTitle?: string;
  articleTags?: string[];
  id: string;
  text: string;
  linkCardCount: number;
  createdAt: string;
  updatedAt: string;
};
export type DraftsView = { drafts: DraftSummary[]; limit: number };

// ---------------------------------------------------------------------------
// 全肯定カード（1日1回引けるトレカ）
// ---------------------------------------------------------------------------
/** N < R < SR < UR < AAR(All-Affirmation Rare)。 */
export type CardRarity = "N" | "R" | "SR" | "UR" | "AAR";
export type CardAttribute =
  "light" | "dark" | "fire" | "water" | "wind" | "earth";
/**
 * カード1枚のビュー。定義（名前/フレーバー/ATK）は shared-configs の JSON 由来、
 * owned 以下は所持情報。未所持でもコレクション表示のため定義部分だけ返す。
 * ja/en 双方を積んで返すのは、クライアントのロケール切替が再フェッチ無しで効くようにするため。
 */
export type CardView = {
  /**
   * 段内の通し番号。カードの同一性は (volume, id) の組で決まる。表示は v1-001 形式。
   * 記念日カード（volume = 0）では 西暦*100 + slot が入るので、表示は year を使う。
   */
  id: number;
  volume: number;
  rarity: CardRarity;
  attribute: CardAttribute;
  atk: number;
  def: number;
  nameJa: string;
  nameEn: string;
  raceJa: string;
  raceEn: string;
  textJa: string;
  textEn: string;
  owned: boolean;
  /** 以下は owned のときだけ入る。 */
  instanceId?: string;
  /** botたんが引いた瞬間に付けたコメント。生成待ちの間は undefined。 */
  commentJa?: string;
  commentEn?: string;
  /** 同じカードを引いた回数（初回=1）。 */
  duplicateCount?: number;
  /**
   * 累計枚数（docs/zenkatsu.md 13.11）。導入後に自分で引いた枚数と、ボードで初めて受け取った1枚。
   * 置いても減らない。本人の図鑑・引いた結果・受け取った結果にだけ入り、他人には返さない。
   */
  drawnTotal?: number;
  acquiredAt?: string;
  /** この行を最初に得た人の DID。受け渡しでは行を作り直すので、常に所有者と同じ。 */
  firstOwnerDid?: string;
  /** おすそわけボードから受け取ったカードのとき、「〜からもらった」の相手。 */
  receivedFrom?: CardReceivedFrom;
  /**
   * カード面に敷く背景画像のベース名。クライアントが `/card-art/{art}.webp` を引く。
   * 画像を持たないカードでは undefined（＝今までどおり文字だけのカード）。
   */
  art?: string;
  /** 記念日カードなら true。図鑑とは別枠に置き、コンプ率にも数えない。 */
  anniversary?: boolean;
  /** 記念日カードのみ。何年ぶんの1枚か。図鑑番号の代わりにこれを出す。 */
  year?: number;
};
/**
 * カードの入手経路。my_nagi はガチャの1日枠、anniversary は
 * その日が記念日の人に配る特別枠（抽選ではないので確率もコンプ率も関係しない）。
 * reaction は廃止したリアクション枠で、過去の行にだけ現れる。
 */
export type CardDrawSource = "my_nagi" | "reaction" | "anniversary";
/**
 * 1日1回の抽選枠だけ。card_draws.draw_source の enum と対応するので、記念日は入らない
 * （記念日は抽選ではなく、日次ロックも card_instances 側の一意索引で取る）。
 */
export type CardGachaSource = Exclude<CardDrawSource, "anniversary">;
export type CardDrawSlotStatus = {
  canDraw: boolean;
  /** その枠で本日すでに引いている場合、そのカードの段と番号。 */
  cardVolume?: number;
  cardId?: number;
};
/** 本日の取得枠。自分のコレクションを見ているときだけ返す。 */
export type CardDrawStatus = {
  /** 旧クライアント互換。myNagi.canDraw と同じ値。 */
  canDraw: boolean;
  /** 次に引ける時刻（ISO8601）。JST 4:00 が境界。 */
  nextDrawAt: string;
  /** 旧クライアント互換。通常枠で本日引いたカード。 */
  todayCardVolume?: number;
  todayCardId?: number;
  myNagi: CardDrawSlotStatus;
};
/** その日が記念日で、まだ受け取っていない1枚。 */
export type PendingAnniversary = {
  /** ANNIVERSARY_SLOTS の値。受け取りは slot 単位ではなく一括なので、表示用の識別子。 */
  slot: number;
  nameJa: string;
  nameEn: string;
  /** 背景画像のベース名。モーダルを開く前に先読みするために返す。 */
  art?: string;
};
export type CardCollectionView = {
  cards: CardView[];
  /** 図鑑の枚数。**記念日カードは含めない**（コンプ率を動かさないため）。 */
  ownedCount: number;
  totalCount: number;
  drawStatus?: CardDrawStatus;
  /** 所持している記念日カード。図鑑とは別枠で、取得の古い順。 */
  anniversaryCards?: CardView[];
  /** 本日ぶんの未受領の記念日。actor がビューア本人のときだけ返す。 */
  pendingAnniversary?: PendingAnniversary[];
  /**
   * まだ PDS に控えを書いていないドロー。actor がビューア本人のときだけ返す。
   *
   * ドローは AppView 側で先に確定するので、そのあとの createRecord が失敗すると
   * 控えだけが欠ける（オフライン、PDS 落ち、アプリを閉じた）。正しさではなく遅延の問題なので、
   * クライアントは次に開いたときにここを順に書けばよい。過去ぶんもここから埋まる。
   */
  unmirroredDraws?: UnmirroredDraw[];
};
/** 控えがまだ無いドロー1件。rkey は cardGetRkey() で組み立てる。 */
export type UnmirroredDraw = {
  drawDate: string;
  source: CardDrawSource;
  volume: number;
  id: number;
};
export type DrawCardResult = {
  card: CardView;
  source: CardDrawSource;
  /** true ならその取得枠は引き済みで、返っているのはその枠のカード（冪等応答）。 */
  alreadyDrawn: boolean;
  /** コレクション初登場か。 */
  isNew: boolean;
  /** true の間は botたんコメントを生成中。クライアントは getCards で取り直す。 */
  commentPending: boolean;
  drawStatus: CardDrawStatus;
  /**
   * この1枚を引いた日（JST 4:00 始まりの "YYYY-MM-DD"）。
   * クライアントが PDS へ控え（cardGet）を書くときの rkey に使う。日付境界の計算を
   * クライアントへ二重定義しないよう、サーバが返す。
   */
  drawDate: string;
  /**
   * source=anniversary のみ。同じ日に複数の記念日が重なることがあるので、今回受け取った
   * ぶんを全部返す。card にはこの先頭が入る（1枚しか読まない旧クライアント互換）。
   */
  cards?: CardView[];
  /**
   * 引いて所持が4枚以上になり、引いた1枚をおすそわけボードへ置いたとき（13.11）。
   * 同じ日の冪等応答では返さない。
   */
  autoDonated?: AutoDonatedCard;
};
/** 引いたときに自動で置いた1枚。 */
export type AutoDonatedCard = {
  /** 受け取った Ƶ。 */
  zenny: number;
  /** 受け取った後の残高。 */
  balance: number;
};
/**
 * 「〜からもらった」の相手。kind=bot は botたんの分（ボードに無い AAR）、anonymous は提供者が退会済み。
 * kind=user のときだけ did と名前が入る。
 */
export type CardReceivedFrom =
  | { kind: "user"; did: string; handle: string; displayName?: string }
  | { kind: "bot" }
  | { kind: "anonymous" };

/** おすそわけボードのカード1種（docs/zenkatsu.md 13章）。在庫の枚数と提供者は見せない。 */
export type CardBoardEntry = {
  card: CardView;
  /** ボードに1枚以上ある。AAR は botたんの分があるので常に true。 */
  available: boolean;
  /** 受け取るのに払う Ƶ。ボードに無い AAR は botたんの額（300）。 */
  price: number;
  /** 置いたときにもらえる Ƶ（1枚あたり）。 */
  zenny: number;
  /** 自分が今置ける枚数（手元に3枚を残し、ゼンカツでお休み中の在庫は除く）。 */
  donatable: number;
  /** 未所持で在庫があり、残高が足りる。 */
  canTake: boolean;
  /** 自分がほしい宣言をしている（未所持のカードだけ）。 */
  wanted: boolean;
  /** 自分以外にほしい人がいる。持っているカードにだけ返し、人数と提供者は返さない。 */
  wantedByOthers: boolean;
};
export type CardBoardView = {
  balance: number;
  /** 今回はじめての Ƶ を配ったときだけ、その額。演出に使う。 */
  welcomeGranted?: number;
  cards: CardBoardEntry[];
};
export type DonatedCard = {
  volume: number;
  id: number;
  rarity: CardRarity;
  quantity: number;
  /** このカードで受け取った Ƶ（1枚あたり × 枚数）。 */
  zenny: number;
};
export type DonateCardsInput =
  | { mode: "all" }
  | { mode: "single"; card: { volume: number; id: number }; quantity?: number };
export type DonateCardsResult = {
  donated: DonatedCard[];
  earned: number;
  balance: number;
};
export type TakeBoardCardInput = {
  card: { volume: number; id: number };
  /** 画面に出ていた額。これより高くなっていたら out_of_stock。 */
  price: number;
};
export type TakeBoardCardResult = {
  card: CardView;
  paid: number;
  balance: number;
};
export type PutCardWantInput = {
  card: { volume: number; id: number };
  /** true で付け、false で外す。 */
  wanted: boolean;
};
export type PutCardWantResult = { wanted: boolean };

/** 未サインイン端末の当日カード。所持化前なので card.owned は false。 */
export type GuestCardDrawResult = DrawCardResult & {
  /** このローカル結果を破棄する時刻。通常カードと同じ JST 4:00 境界。 */
  expiresAt: string;
};

// ゼンカツ！（1日1回、お題に手持ちのカード1〜3枚で答える遊び）
/**
 * 提出レコード（ユーザー自身の repo・rkey = themeDate）。
 *
 * PDS 権威にできるのは、提出が「既に所持している札を参照するだけ」だから。
 * AppView は所持・クールダウン・当日かを照合して、合わないレコードを索引しない。
 * ドローは乱数から価値を生むので照合先が無く、同じことはできない。
 */
export type NagiZenkatsu = {
  $type?: "com.suibari.nagi.zenkatsu";
  /** 答えるお題の日付。JST 4:00 始まりの "YYYY-MM-DD"。rkey と一致していること。 */
  themeDate: string;
  /** 出した札（1〜3枚）。並びは意味を持つ。同じ札の重複は不可。 */
  cards: { volume: number; id: number }[];
  /** 作者の意図（任意・300字まで）。公開され、botたんの総評の参考にもなる。 */
  note?: string;
  /** note の言語（投稿の langs と同じ）。翻訳の原文言語の判定に使う。 */
  langs?: string[];
  createdAt: string;
};
/** えもじずかんのコメント（lexicons/com/suibari/nagi/emojiExplanationComment.json）。 */
export type NagiEmojiExplanationComment = {
  $type?: "com.suibari.nagi.emojiExplanationComment";
  /** コメントする絵文字の URI（blue.moji.collection.item）。cid は持たない。 */
  subject: string;
  /** 本文。150書記素まで（countEmojiCommentGraphemes で数える）。 */
  text: string;
  /** 本文の言語。翻訳の原文言語に使う。 */
  langs?: string[];
  createdAt: string;
};
/** えもじずかんのコメント1件（getEmojiComments#commentView）。 */
export type EmojiCommentView = {
  $type: "com.suibari.nagi.getEmojiComments#commentView";
  uri: string;
  cid: string;
  author: ActorView;
  text: string;
  /** 翻訳の原文言語。訳文は translatePosts にコメントの URI を渡して取る。 */
  langs?: string[];
  /** 並びに使う時刻。レコードの createdAt と AppView が受け取った時刻の早いほう。 */
  createdAt: string;
};
/** 区切りで置き換わった前の解説の版（本文は getEmojiExplanationHistory で取る）。 */
export type ReplacedEmojiExplanation = {
  cid: string;
  publishedAt: string;
  replacedAt: string;
  /** 運営が取り下げた版。開けずに「運営が取り下げた解説です」とだけ出す。 */
  withdrawn: boolean;
  /** 今と違う画像について書いた版。 */
  previousImage: boolean;
};
/** 「解説が更新されました」の区切り（getEmojiComments#explanationUpdate）。replaced は新しい順。 */
export type EmojiExplanationUpdateView = {
  $type: "com.suibari.nagi.getEmojiComments#explanationUpdate";
  updatedAt: string;
  replaced: ReplacedEmojiExplanation[];
};
/** getEmojiComments の応答。古い順。件数は持たない。 */
export type EmojiCommentsView = {
  items: (EmojiCommentView | EmojiExplanationUpdateView)[];
  cursor?: string;
};
/** getEmojiExplanationHistory の応答。withdrawn のときは short・long を持たない。 */
export type EmojiExplanationHistoryView = {
  uri: string;
  cid: string;
  withdrawn: boolean;
  previousImage: boolean;
} & Partial<EmojiExplanationVersions>;
/** お題のトーン。ネタ8割・素直2割で混ぜる。 */
export type ZenkatsuTone = "neta" | "sunao";
/** その日のお題。初回アクセス時に確定し、以後は動かない。 */
export type ZenkatsuThemeView = {
  volume: number;
  id: number;
  themeDate: string;
  textJa: string;
  textEn: string;
  /** 追い風の属性。その日「噛み合う」札を決める主軸。 */
  attribute: CardAttribute;
  /** 追い風の種族（任意）。持っていない人が出るので副次的な扱い。 */
  raceJa?: string;
  tone: ZenkatsuTone;
};
/**
 * 記録に出す1件。**スコアも順位も含まない**（全肯定なので勝敗を作らない）。
 * 出した札と botたんの総評だけ。内部の「読み」ラベルはクライアントへ返さない。
 */
export type ZenkatsuSubmissionView = {
  uri: string;
  cid: string;
  author: ActorView;
  /** 出した札。プレイヤーが置いた順。 */
  cards: CardView[];
  /** botたんの総評。生成待ちの間は undefined。 */
  commentJa?: string;
  commentEn?: string;
  /** true の間は総評を生成中。クライアントは取り直す。 */
  commentPending: boolean;
  /**
   * 作者の意図。モデレーション判定が済んだものだけを送る（判定待ち・却下は undefined）。
   * 他人の解釈を先に見せないよう、クライアントは最初は畳んで出す。
   */
  note?: string;
  /**
   * note の言語（レコードの langs）。投稿の langs と同じく、翻訳するかの判定に使う。
   * 訳文は translatePosts に提出の URI を渡して取る（投稿と同じキャッシュ・同じ枠）。
   */
  noteLangs?: string[];
  /**
   * その日の追い風に乗っていた枚数。**得点ではない**（得点は隠しで、どこにも出さない）。
   * 「何が起きたか」だけを見せる。
   */
  tailwindCount: number;
  /**
   * 成立したコンボ。**成立したものだけ**を送る。
   * 定義そのものをクライアントへ配ると、バンドルを読むだけで全部わかってしまい、
   * 隠し要素にした意味が無くなる。
   */
  combos: ZenkatsuSubmissionCombo[];
  /**
   * 提出レコードに付いたリアクション。subject は本人の repo にある提出そのものなので、
   * 投稿・ニュースとまったく同じ経路で付き、通知も同じ経路で飛ぶ。
   */
  reactions: ReactionView[];
  /** レコードに書かれた時刻（表示用）。 */
  createdAt: string;
  /** AppView が索引した時刻。**並び順はこちら**（createdAt は遡れてしまう）。 */
  indexedAt: string;
};
/** 記録に出す、成立したコンボの要約。 */
export type ZenkatsuSubmissionCombo = {
  volume: number;
  id: number;
  nameJa: string;
  nameEn: string;
  descJa: string;
  descEn: string;
};
/** 今日出せる札1種。所持している札と、期間中のおためしカードが並ぶ。 */
export type ZenkatsuPlayableCard = {
  volume: number;
  id: number;
  /** 在庫のうち、今日出せる枚数。0 なら全部クールダウン中。 */
  available: number;
  /** available が 0 のとき、いちばん早く戻る1枚があと何日でおきるか。 */
  restingDays?: number;
  /** おためしカード（所持していない、おためし手札の期間だけ使える1枚）。 */
  trial?: true;
};
/** 認証した本人にだけ返す状態。 */
export type ZenkatsuViewerState = {
  /** 今日すでに提出したか。提出は1日1回・確定。 */
  submitted: boolean;
  submissionUri?: string;
  /** 所持している札（とおためしカード）の、今日の可否。クールダウン中のものも残り日数付きで含む。 */
  playable: ZenkatsuPlayableCard[];
  /** 1回に出せる最大枚数。手持ちが少ないうちは少なく出してよい。 */
  maxCards: number;
};
export type ZenkatsuFeed = {
  theme: ZenkatsuThemeView;
  submissions: ZenkatsuSubmissionView[];
  cursor?: string;
  viewer?: ZenkatsuViewerState;
};

/**
 * ドローの控え（ユーザーの repo）。**権威ではない。**
 * 結果を決めるのは AppView で、AppView は card_draws と突き合わせて一致しないものを索引しない。
 */
/** botたんラジオの1回を公開する宣言（com.suibari.nagi.radio）。rkey は slotKey。 */
export type NagiRadio = {
  $type?: "com.suibari.nagi.radio";
  slotKey: string;
  createdAt: string;
};
/**
 * 引用されたラジオの1回。中身は AppView の radio_tracks から引く。
 * 公開の宣言が消えた・放送が見つからないときは unavailable だけを立てて中身を空にする。
 */
export type RadioQuoteView = {
  uri: string;
  cid: string;
  slotKey: string;
  title: string;
  artist: string;
  commentJa?: string;
  commentEn?: string;
  songUrl?: string;
  thumbnailUrl?: string;
  publishedAt: string;
  unavailable?: boolean;
};
export type NagiCardGet = {
  $type?: "com.suibari.nagi.cardGet";
  card: { volume: number; id: number };
  /** 引いた日。JST 4:00 始まりの "YYYY-MM-DD"。 */
  drawDate: string;
  source: CardDrawSource;
  createdAt: string;
};
/** ニュース1件。レアドローとゼンカツのハイライトが同じ列に並ぶ。 */
export type CardNewsItem = {
  uri: string;
  cid: string;
  /**
   * "comboFound" は**そのコンボを世界で最初に成立させた回**。中身はゼンカツの回そのもので、
   * 変わるのは見出しだけ。同じ提出を "zenkatsu" としては返さない（同じ uri の項目が
   * 2つ並ぶと、クライアント側の一覧キーが重複する）。
   */
  type: "cardGet" | "zenkatsu" | "comboFound";
  author: ActorView;
  /** 並びと表示に使う時刻。cardGet は実際に引いた時刻、zenkatsu は索引時刻。 */
  at: string;
  /** type=cardGet のとき。引いた1枚。 */
  card?: CardView;
  /** type=zenkatsu のとき。出した札とお題、botたんの総評。 */
  cards?: CardView[];
  themeJa?: string;
  themeEn?: string;
  commentJa?: string;
  commentEn?: string;
  /** type=zenkatsu のとき。作者の意図（判定済みのものだけ）。 */
  note?: string;
  /** type=zenkatsu のとき。note の言語（ZenkatsuSubmissionView.noteLangs と同じ）。 */
  noteLangs?: string[];
  /**
   * type=zenkatsu のとき。成立したコンボ。
   *
   * ニュースに出すのは、**攻略がコミュニティに伝わる道**にするため。コンボは隠し要素で
   * 4060通りの総当たりは現実的でないので、誰かが出したものを見て広がる形にしている。
   * 未成立のぶんは送らないので、これで定義が漏れることはない。
   */
  combos?: ZenkatsuSubmissionCombo[];
  /**
   * type=comboFound のとき。`combos` のうち、この回が世界初だったぶんだけ。
   * 真実源は zenkatsu_combo_discoveries（発見者は不変）なので、マイデッキの
   * pioneer 表示と必ず一致する。
   */
  pioneerCombos?: ZenkatsuSubmissionCombo[];
  /** type=zenkatsu のとき。追い風に乗っていた枚数。**得点ではない。** */
  tailwindCount?: number;
  /** 項目そのものに付いたリアクション。subject は uri/cid の実レコード。 */
  reactions: ReactionView[];
};
export type CardNewsFeed = {
  items: CardNewsItem[];
  cursor?: string;
};

/**
 * 通知が指している、全肯定カードまわりの対象。
 *
 * ゼンカツの提出とドローの控えはどちらも投稿ではないので、`post` には入らない。
 * リアクション通知の subject がこれらのときに載る。
 */
export type NotificationCardSubject = {
  uri: string;
  /** gift はおすそわけボードのカードが届いた通知。cards に届いた1枚が入る。 */
  type: "cardGet" | "zenkatsu" | "gift";
  /** type=zenkatsu のとき。 */
  themeJa?: string;
  themeEn?: string;
  /** 出した札、または引いた1枚。 */
  cards: CardView[];
};

/** マイデッキに出す、成立させたことのあるコンボ1件。 */
export type ZenkatsuComboView = {
  volume: number;
  id: number;
  nameJa: string;
  nameEn: string;
  descJa: string;
  descEn: string;
  /** スロットごとの構成札。1スロットに複数あるのは「どちらでもよい」という意味。 */
  slots: CardView[][];
  /** 自分が初めて成立させた日（"YYYY-MM-DD"）。 */
  firstPlayedDate: string;
  /** 世界で最初に見つけた人。自分なら isPioneer が立つ。 */
  pioneer?: ActorView;
  isPioneer: boolean;
};
/** 受け取ったトロフィー1件。 */
export type ZenkatsuTrophyView = {
  /** 6種類の賞。既存の kind 値を維持し、表示名はクライアントが持つ。 */
  kind: string;
  /** 対象の日（"YYYY-MM-DD"）。 */
  themeDate: string;
  themeJa?: string;
  themeEn?: string;
  submissionUri: string;
  /** 今日のナギカツ部長に選んだ理由。 */
  commentJa?: string;
  commentEn?: string;
};
/**
 * 自分がまだ出していないコンボの伏せ札。名前も構成札も伏せ、手がかりだけ渡す。
 * 謎かけは**世界で誰かが見つけたあと**にだけ入る。誰も見つけていないコンボの謎かけを
 * 送ってしまうと、通信を覗けば誰でも先回りできてしまうため。
 */
export type ZenkatsuComboHint = {
  volume: number;
  id: number;
  /** 必要な枚数（スロット数）。 */
  size: number;
  /** 世界で誰かがもう見つけているか。 */
  discovered: boolean;
  /** discovered のときだけ。 */
  hintJa?: string;
  hintEn?: string;
};
export type ZenkatsuDeckView = {
  /** 存在するコンボの総数。未発見のぶんは中身を伏せる（隠し要素なので）。 */
  comboTotal: number;
  combos: ZenkatsuComboView[];
  /** 自分がまだ出していないコンボの伏せ札。図鑑番号順。 */
  hints: ZenkatsuComboHint[];
  trophies: ZenkatsuTrophyView[];
};

/**
 * アドベントカレンダーのカード1枚。選んだ時点の見出しと一言を持ち、元のポストが後から
 * 消えても編集されても変わらない（カードは原文を載せない）。
 */
export type AdventCardView = {
  year: number;
  /** 1〜25。 */
  day: number;
  /** 選ばれた人。現在のプロフィールを優先し、引けなければ選んだ時点の控え。 */
  actor: ActorView;
  /** 元のポスト。消えていれば付かない。 */
  postUri?: string;
  titleJa: string;
  titleEn: string;
  commentJa: string;
  commentEn: string;
  publishedAt: string;
};
/**
 * アドカレの既読。getPreferences / putPreferences で読み書きする（OAuth の権限を
 * 増やさないため、専用の XRPC は作らない）。
 */
export type AdventReadState = {
  year: number;
  /** 画面で見た最新の日。これより新しい公開日があればメニューにバッジを出す。 */
  lastSeenDay: number;
  /** 開封演出を見終えた自分のカードの日。 */
  openedDays: number[];
};
export type AdventCalendarView = {
  year: number;
  /** 公開済みの最新の日（0 = まだ開いていない）。 */
  openedDay: number;
  /** 次の日が開く時刻。12/25 が開いたあとは付かない。 */
  nextOpenAt?: string;
  /** 公開済みのカード。日付の昇順。 */
  cards: AdventCardView[];
  /** 閲覧者がミュートした相手のカードを伏せた日。閲覧者付きの応答にだけ付く。 */
  mutedDays?: number[];
  /** 書いた人のアカウントが使えない（全データ削除・PDS の停止など）カードを伏せた日。閲覧者によらない。 */
  unavailableDays?: number[];
  /** みんなの飾り。12/25 0:00 以降だけ付く。位置の順。カードに選ばれた人の飾りは含まない。 */
  ornaments?: AdventOrnamentView[];
  /** 閲覧者がプレゼントカードの対象者のときだけ付く。 */
  present?: { token: string; message?: AdventPresentMessage };
};
/**
 * みんなの飾り1つ。座標はツリーの箱に対する 1000 分率。actor と present はゲストにも付き、
 * ログイン中の閲覧者がミュートした相手にだけ付かない（位置だけ）。
 * カードに選ばれた人の飾りは含まない（その人の飾りはその日の番号付きの飾り。#431）。
 */
export type AdventOrnamentView = {
  x: number;
  y: number;
  actor?: ActorView;
  /**
   * その人のプレゼントカード。actor と同じ条件で必ず付く（旧サーバーは付けないので、有無で見分けられる。
   * 旧サーバーはゲストに actor も付けない）。
   * message が無ければ定型文。公開 URL の値（token）は付けない。
   */
  present?: AdventOrnamentPresent;
};
export type AdventOrnamentPresent = {
  message?: AdventPresentMessage;
};
/** プレゼントカードの受け取った人。文面は定型文なのでクライアントが持つ。 */
/**
 * プレゼントカードの botたんが書いた個別の文面（公開投稿のある人だけ）。
 * 無ければクライアントが定型文を出す。
 */
export type AdventPresentMessage = {
  titleJa: string;
  titleEn: string;
  commentJa: string;
  commentEn: string;
};
export type AdventPresentView = {
  year: number;
  actor: ActorView;
  message?: AdventPresentMessage;
};
/** 送った項目だけを進める。既読の日は戻らず、開封済みの日は消えない。 */
export type PutAdventReadInput = {
  year: number;
  lastSeenDay?: number;
  openedDay?: number;
};

/** 本人の非公開データの正本の置き場所。docs/atproto-spaces-migration.md 3.5。 */
export type PrivateStorageMode = "appview" | "migrating" | "space";
/**
 * botたんの自動機能の ON/OFF とアクティビティ解析の停止期間（featureSwitches）の正本（#421）。
 * storage が space でも、設定を space へ移し終える（照合が一致する）までは appview。
 */
export type PrivateSettingsStorage = "appview" | "space";
/** space への書き込みに失敗したときに AppView が受け付けた OFF。space に反映されるまで止めた状態を優先する。 */
export type PendingFeatureOff = { feature: NagiFeatureSwitch; at: string };
export type PrivateSpaceStatusView = {
  /** AppView が移行を受け付けているか（NAGI_PRIVATE_SPACE_ENABLED）。 */
  enabled: boolean;
  storage: PrivateStorageMode;
  space?: string;
  changedAt?: string;
  /** space から最後に取り込んだ時刻。 */
  syncedAt?: string;
  /** 設定（featureSwitches）の正本。旧 AppView は返さない（appview として扱う）。 */
  settingsStorage?: PrivateSettingsStorage;
  pendingFeatureOffs?: PendingFeatureOff[];
  /** 停止期間が100を超えたため、古い側から1つに束ねた期間の数。 */
  bundledPausePeriods?: number;
};
/** exportPrivateData / completePrivateSpaceMigration の対象。settings は移行済みの人の設定だけ。 */
export type PrivateDataScope = "all" | "settings";
export type SyncPrivateSpaceInput = { delegationToken: string };
export type CompletePrivateSpaceMigrationView = PrivateSpaceStatusView & {
  /** 照合で食い違ったレコードの数。0 なら space へ切り替わっている。 */
  mismatched: number;
};
export type CompletePrivateSpaceMigrationInput = { delegationToken: string; scope?: PrivateDataScope };
export type BeginPrivateSpaceMigrationInput = { space: string };
/** space へそのまま applyWrites できる1件。 */
export type PrivateSpaceRecordWrite = {
  collection: NagiPrivateCollection;
  rkey: string;
  value: Record<string, unknown>;
};
export type ExportPrivateDataView = { records: PrivateSpaceRecordWrite[] };

/** 季節イベントの既読（SEASON-06 / SEASON-08）。 */
export type SeasonalEvent = "wrapped" | "hatsunagi";
export type SeasonalSeen = { event: SeasonalEvent; year: number };

/** ふりかえりの1週。気分は -5〜+5（本人の修正を優先）の中央値と中央50%帯。 */
export type WrappedWeekView = { start: string; median?: number; q1?: number; q3?: number };
/** weight はワードクラウドの大きさの段階（1〜5）。回数は本人にだけ付く（SEASON-05）。 */
export type WrappedEmojiView = { emoji: string; emojiUri?: string; weight: number; count?: number };
/** よく関わった人。本人にだけ返す（SEASON-13）。weight はアバターの大きさの段階（1〜5）。 */
export type WrappedPersonView = { actor: ActorView; weight: number; count: number };
/**
 * 全肯定流行語大賞の1語と botたんの一言（SEASON-25）。回数は誰にも返さない。
 * postUri は代表ポスト（その言葉が出てくる材料の公開投稿のうち、いちばん古いもの）の AT-URI。
 * 代表ポストを持つ前に作った結果には付かない（リンクなしで出す）。
 */
export type WrappedBuzzwordView = { term: string; comment: string; postUri?: string };
export type WrappedView = {
  year: number;
  actor: ActorView;
  /** preparing: まだ botたんがまとめている / empty: その年の公開投稿が無い（どちらも集計と総評は付かない）。 */
  status: "preparing" | "ready" | "empty";
  shared: boolean;
  from?: string;
  to?: string;
  /** 週ごとの気分。本人にだけ返す（SEASON-05）。 */
  weeks?: WrappedWeekView[];
  /** 0〜23時の投稿数。本人にだけ返す（SEASON-13）。 */
  hours?: number[];
  /** 月〜日の投稿数。本人にだけ返す（SEASON-13）。 */
  weekdays?: number[];
  /** 全肯定流行語大賞。先頭が大賞、続く最大2語がノミネート。出さない人には付かない（SEASON-25）。 */
  buzzwords?: WrappedBuzzwordView[];
  /** 流行語大賞の一言に添える botたん（名前・アバター）。buzzwords があるときだけ付く。 */
  botActor?: ActorView;
  emojis?: WrappedEmojiView[];
  /** よく関わった人。本人にだけ返す（SEASON-13）。 */
  people?: WrappedPersonView[];
  review?: string;
  reviewLang?: "ja" | "en";
  /** 運営者の公開前プレビュー（保存していない仮の集計）。シェアはできない。通常の応答には付かない。 */
  preview?: boolean;
  /**
   * プレビューで仮に書く総評・流行語大賞の状態。プレビューの応答で、まだ結果の行が無いときだけ付く。
   * 書けたものは review / buzzwords に入る（作り直し中は前の結果）。
   */
  previewGeneration?: WrappedPreviewGenerationView;
};

/** generating: 書いている（作り直し中を含む） / ready: 書けた / failed: 書けなかった（集計だけ出す。refresh まで書き直さない）。 */
export type WrappedPreviewGenerationView = {
  state: "generating" | "ready" | "failed";
  /** 書き終えた時刻（ISO 8601）。作り直し中は前の結果の時刻。 */
  generatedAt?: string;
};

/** 項目と、その欄に書く botたんの一言（SEASON-10）。一言は書けたあとに付く。 */
export type OmikujiItemView = { key: string; labelJa: string; labelEn: string; commentJa?: string; commentEn?: string };
export type OmikujiPaperView = {
  year: number;
  title: string;
  items: OmikujiItemView[];
  commentJa?: string;
  commentEn?: string;
  /** writing: botたんが解説を書いている / failed: 書けなかった（タイトルと項目だけ出す）。 */
  commentStatus: "writing" | "ready" | "failed";
};
/**
 * 本人の repo の com.suibari.nagi.omikuji（#439）。照合に使うのは year と slot だけ。
 * 紙のフィールドは結んだ紙の写しで optional。表示・照合の正本は AppView の omikuji_draws で、
 * ここの値は読まない（書き換えても盤面は変わらない）。結んでいない紙はこのレコードに置かない。
 */
export type NagiOmikujiRecordItem = { key: string; labelJa: string; labelEn: string; commentJa?: string; commentEn?: string };
export type NagiOmikuji = {
  $type?: "com.suibari.nagi.omikuji";
  year: number;
  slot: number;
  title?: string;
  items?: NagiOmikujiRecordItem[];
  commentJa?: string;
  commentEn?: string;
  createdAt: string;
};
export type OmikujiView = OmikujiPaperView & {
  actor: ActorView;
  slot: number;
  tiedAt: string;
};
/** 結び目。閲覧者がミュートした相手なら actor を付けず muted を立てる（SEASON-11）。 */
/** muted は閲覧者がミュートした相手、unavailable は書いた人のアカウントが使えない（どちらも actor を付けない）。 */
/** dummy は運営者の公開前プレビューのダミーの結び目（実在の人も draw の行も無い）。中身は paper に入れて返す。 */
export type OmikujiKnotView = {
  slot: number;
  actor?: ActorView;
  muted?: boolean;
  unavailable?: boolean;
  dummy?: boolean;
  paper?: OmikujiPaperView;
};
export type OmikujiMineView = {
  paper: OmikujiPaperView;
  /** 結んだ場所。まだ結んでいなければ付かない。 */
  slot?: number;
  /** 本人の repo に控えが保存されて紐に並んでいるか。false なら書き込みをやり直す。 */
  recordSaved: boolean;
  /** 結んだあとに本人が控えを消した。紐には並ばず、結び直しもできない。 */
  removed?: boolean;
};
/** ゲスト（未サインイン）が引いた紙。サーバーは保存しないので、端末に置くこと。紐には並ばず、公開 URL も無い。 */
export type GuestOmikujiView = { paper: OmikujiPaperView };
export type OmikujiBoardView = {
  year: number;
  rows: number;
  knotsPerRow: number;
  drawOpen: boolean;
  knots: OmikujiKnotView[];
  /** 場所を取ったがまだ並んでいない結び目。選べないようにだけ使う。 */
  reservedSlots: number[];
  mine?: OmikujiMineView;
  /** 運営者の公開前プレビュー。knots はダミーで、引く・結ぶ・控えの保存はできない。通常の応答には付かない。 */
  preview?: boolean;
  /** プレビューで「引いたら出る紙」の見本（ダミー）。mine ではないので、控えを書きに行かないこと。 */
  previewPaper?: OmikujiPaperView;
};

/** Nagi の通常の投稿・返信へのbotたんの返事の長さ（PROFILE-02）。未設定は normal。 */
export const NAGI_REPLY_LENGTHS = ["short", "normal", "long"] as const;
export type NagiReplyLength = (typeof NAGI_REPLY_LENGTHS)[number];
