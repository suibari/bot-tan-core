export const NAGI = {
  post: "com.suibari.nagi.post",
  reaction: "com.suibari.nagi.reaction",
  profile: "com.suibari.nagi.profile",
  /** ユーザーが curate する、任意 Atmosphere アプリへの連携宣言リスト（プロフィール下部に表示）。 */
  appLinks: "com.suibari.nagi.appLinks",
  /** botたんが書くユーザーの日記。書き手は bot のみなのでユーザーの書き込みスコープには含めない。 */
  diary: "com.suibari.nagi.diary",
  /** botたん（将来はユーザーも）がPDSへ保存する、タイムライン非表示のニュースレコード。 */
  news: "com.suibari.nagi.news",
  /**
   * ユーザーが作る同好の集まり（チャンネル）。作成者のPDSに置く。post.channel から参照する。
   * 機能はハッシュタグへ統合して廃止した。新規作成はできないが、既存の投稿を
   * チャンネル名のハッシュタグとして扱うため、名前の解決用に取り込みだけ続ける。
   */
  channel: "com.suibari.nagi.channel",
  /** Nagi で作成した Bluemoji を識別するサイドカー。対象 item と同じ rkey で本人の PDS に置く。 */
  bluemoji: "com.suibari.nagi.bluemoji",
  /**
   * Bluesky 投稿（app.bsky.feed.post）の追加フィールドのキー。本文を省略したクロスポストに、
   * 全文を持つ Nagi 投稿への強参照を入れる。定義は lexicons/com/suibari/nagi/longPost.json。
   */
  longPost: "com.suibari.nagi.longPost",
  getTimeline: "com.suibari.nagi.getTimeline",
  /** 認証した本人向けの、自分・botたん・非公開リストからなるホーム。 */
  getHomeTimeline: "com.suibari.nagi.getHomeTimeline",
  getAffirmation: "com.suibari.nagi.getAffirmation",
  getRecommended: "com.suibari.nagi.getRecommended",
  getDrafts: "com.suibari.nagi.getDrafts",
  getDraft: "com.suibari.nagi.getDraft",
  putDraft: "com.suibari.nagi.putDraft",
  deleteDraft: "com.suibari.nagi.deleteDraft",
  getThread: "com.suibari.nagi.getThread",
  getProfile: "com.suibari.nagi.getProfile",
  /**
   * DID の一覧から Nagi の利用者だけを返す（フォロー取り込みの候補照合）。
   * 判定の正本は nagi.registrations。上限は app.bsky.actor.getProfiles の25件ではなく100件。
   */
  getProfiles: "com.suibari.nagi.getProfiles",
  /** com.suibari.nagi.profile の website を安全なリンクカードとして返す公開ビュー。 */
  getProfileWebsite: "com.suibari.nagi.getProfileWebsite",
  /** プロフィールに出す「使っているアプリ」のウィジェットの中身。閲覧者に依らない公開ビュー。 */
  getProfileApps: "com.suibari.nagi.getProfileApps",
  searchActors: "com.suibari.nagi.searchActors",
  /** 投稿欄の #タグ 入力候補。認証不要の公開クエリ。 */
  searchTags: "com.suibari.nagi.searchTags",
  getNotifications: "com.suibari.nagi.getNotifications",
  getUnreadCount: "com.suibari.nagi.getUnreadCount",
  updateSeen: "com.suibari.nagi.updateSeen",
  registerPushSubscription: "com.suibari.nagi.registerPushSubscription",
  deletePushSubscription: "com.suibari.nagi.deletePushSubscription",
  refreshPushSubscription: "com.suibari.nagi.refreshPushSubscription",
  deletePushInstallation: "com.suibari.nagi.deletePushInstallation",
  translatePost: "com.suibari.nagi.translatePost",
  translatePosts: "com.suibari.nagi.translatePosts",
  /**
   * ポストおたすけ。書きかけの本文と本人の日記・過去の投稿から、botたんが書く手助けの
   * ひとことを LLM で生成する。本文は保存しないので GET の URL に載せず procedure にする。
   */
  generatePostAssist: "com.suibari.nagi.generatePostAssist",
  /**
   * 3行日記の「botたんに相談」。本人のその日の Nagi 投稿から、空いている行の候補を
   * LLM で作る。入力済みの行は生成の手がかりにだけ使い、保存しない。
   */
  generateTrilinesAssist: "com.suibari.nagi.generateTrilinesAssist",
  /** PDS書き込み直後に本人の正本をAppViewへ即時反映する。 */
  ensureRecord: "com.suibari.nagi.ensureRecord",
  getLinkMetadata: "com.suibari.nagi.getLinkMetadata",
  getLinkThumbnail: "com.suibari.nagi.getLinkThumbnail",
  /**
   * Nagi の利用登録。初回サインイン（ログイン画面で規約に同意した直後）に本人が呼ぶ。
   * 利用者の正本は AppView の nagi.registrations で、登録の無い DID の書き込みは取り込まない。
   */
  register: "com.suibari.nagi.register",
  deleteAccountData: "com.suibari.nagi.deleteAccountData",
  searchEmojis: "com.suibari.nagi.searchEmojis",
  getEmoji: "com.suibari.nagi.getEmoji",
  /** 渡した絵文字のうち運営が全体非表示にしたもの（作者単位を含む、API-21）。認証不要。 */
  getOperatorHiddenEmojis: "com.suibari.nagi.getOperatorHiddenEmojis",
  /** 渡した絵文字の解説（botたんのひとこと、日英）。判定が allow の絵文字だけ。認証不要。 */
  getEmojiExplanations: "com.suibari.nagi.getEmojiExplanations",
  /** えもじずかん。最近登録された絵文字と、よく使われている絵文字（無作為の順）。回数・順位は返さない。認証不要。 */
  getEmojiGuide: "com.suibari.nagi.getEmojiGuide",
  /**
   * えもじずかんのコメント（#386）。絵文字の URI で引き、古い順に返す。解説が作り直された時点に
   * 「解説が更新されました」の区切りを挟む。今公開している解説が無い絵文字では何も返さない。件数は返さない。
   * 認証は任意（認証するとミュートした人のコメントを除く）。
   */
  getEmojiComments: "com.suibari.nagi.getEmojiComments",
  /** 区切りから開く前の解説（#386）。運営が取り下げた版は本文を返さない。認証不要。 */
  getEmojiExplanationHistory: "com.suibari.nagi.getEmojiExplanationHistory",
  /**
   * えもじずかんの「くわしく」1枚分（#381）。絵文字・作者・解説・似た絵文字（5個まで）を1回で返す。
   * 距離・順位・回数は返さない。似た絵文字に作者は付けない。認証不要。
   */
  getEmojiCard: "com.suibari.nagi.getEmojiCard",
  /** 絵文字の解説を報告する。解説は消さず、運営の確認の一覧に載せる。1人1絵文字1件。要認証。 */
  reportEmojiExplanation: "com.suibari.nagi.reportEmojiExplanation",
  /**
   * 文章（書きかけ）か投稿・ブログの URI から、意味の合うカスタム絵文字の候補を返す（#380）。
   * 本文を受け取るので GET の URL に載せず procedure にし、要認証・no-store・DID ごとの枠を付ける。
   */
  suggestEmojis: "com.suibari.nagi.suggestEmojis",
  getDiaries: "com.suibari.nagi.getDiaries",
  /** 感情グラフの点（自分の投稿の気分）を本人が直す。valence を省くと LLM の値に戻す。 */
  setPostMood: "com.suibari.nagi.setPostMood",
  /** Bluesky の過去投稿から感情グラフの初期表示を作る（オプトイン、nagi_client#365）。 */
  startBlueskyMoodImport: "com.suibari.nagi.startBlueskyMoodImport",
  getBlueskyMoodImport: "com.suibari.nagi.getBlueskyMoodImport",
  cancelBlueskyMoodImport: "com.suibari.nagi.cancelBlueskyMoodImport",
  deleteBlueskyMoodImport: "com.suibari.nagi.deleteBlueskyMoodImport",
  /** 本人だけが読める現在のbotたんラジオ。 */
  getRadioTrack: "com.suibari.nagi.getRadioTrack",
  getRadioHistory: "com.suibari.nagi.getRadioHistory",
  markRadioSeen: "com.suibari.nagi.markRadioSeen",
  /** おるすばんbotたん（#423）。本人だけが読む。 */
  getHomeDigest: "com.suibari.nagi.getHomeDigest",
  ackHomeDigest: "com.suibari.nagi.ackHomeDigest",
  /** アドベントカレンダー（12/1〜25）。公開済みのカードだけを返す。未認証でも読める。 */
  getAdventCalendar: "com.suibari.nagi.getAdventCalendar",
  getAdventPresent: "com.suibari.nagi.getAdventPresent",
  /** 自分年表。日記と同じく本人だけが読む（他人には件数も日付も返さない）。 */
  getChronicle: "com.suibari.nagi.getChronicle",
  getPositiveNews: "com.suibari.nagi.getPositiveNews",
  listIndexableBlogs: "com.suibari.nagi.listIndexableBlogs",
  /**
   * ニュース1件。`/news/<rkey>` のパーマリンク用。一覧の14日窓にも、
   * 検索の埋め込み依存にも縛られない読み出し口。
   */
  getNewsItem: "com.suibari.nagi.getNewsItem",
  getNewsByDay: "com.suibari.nagi.getNewsByDay",
  /**
   * 索引してよいニュースの列挙。クライアントのビルドが prerender の entries() と
   * sitemap.xml を作るために使う。botたん所有・成人向けラベル除外・期間無制限。
   */
  listIndexableNews: "com.suibari.nagi.listIndexableNews",
  /** パーマリンクの「似ているニュース」。埋め込みの近さで選ぶ。 */
  getSimilarNews: "com.suibari.nagi.getSimilarNews",
  /** パーマリンクの「みんなのコメント」。そのニュースを引用した投稿を新しい順に返す。 */
  getNewsQuotes: "com.suibari.nagi.getNewsQuotes",
  getNewsSubmissionPreview: "com.suibari.nagi.getNewsSubmissionPreview",
  requestNewsReview: "com.suibari.nagi.requestNewsReview",
  getMyNewsSubmissions: "com.suibari.nagi.getMyNewsSubmissions",
  resolveLexicon: "com.suibari.nagi.resolveLexicon",
  getAppIcon: "com.suibari.nagi.getAppIcon",
  /** タグ検索/自由文検索。公開コンテンツなのでクライアントは AppView 直読み。 */
  searchPosts: "com.suibari.nagi.searchPosts",
  /** ニュースの自由文検索（意味検索+語彙）。 */
  searchNews: "com.suibari.nagi.searchNews",
  /**
   * 自分のミュート一覧。ミュートは他ユーザーに公開してはならないので PDS レコードにはせず
   * AppView だけが持ち、認証した本人にしか返さない（requiredServiceAuth）。
   */
  getMutes: "com.suibari.nagi.getMutes",
  /** ユーザー/ハッシュタグのミュート設定・解除。 */
  setMute: "com.suibari.nagi.setMute",
  /** AppView だけが保持する本人の非公開ホームリスト。 */
  getPrivateList: "com.suibari.nagi.getPrivateList",
  /** 非公開ホームリストの追加・解除。 */
  setPrivateListMember: "com.suibari.nagi.setPrivateListMember",
  getBookmarkFolders: "com.suibari.nagi.getBookmarkFolders",
  putBookmarkFolder: "com.suibari.nagi.putBookmarkFolder",
  deleteBookmarkFolder: "com.suibari.nagi.deleteBookmarkFolder",
  getBookmarkStates: "com.suibari.nagi.getBookmarkStates",
  getBookmarks: "com.suibari.nagi.getBookmarks",
  putBookmark: "com.suibari.nagi.putBookmark",
  deleteBookmark: "com.suibari.nagi.deleteBookmark",
  /**
   * my Nagi（サインイン後の起点画面）専用の集約。非公開リストの各メンバーの
   * 「最新1件」だけを返す。ページングしないので cursor は持たない。
   */
  getMyNagi: "com.suibari.nagi.getMyNagi",
  /**
   * 全肯定カードのコレクション。所持は公開情報なのでクライアントは AppView 直読みでも取れる
   * 自分を指定したときだけ drawStatus が付く。
   */
  getCards: "com.suibari.nagi.getCards",
  /** DID が無い端末向け。同日の1枚を端末秘密に対して冪等に返す公開手続き。 */
  drawGuestCard: "com.suibari.nagi.drawGuestCard",
  /**
   * カードを1枚引く（1日1回）。抽選結果が改竄されては困るので AppView が権威を持ち、
   * PDS レコードにはしない。要認証。
   */
  drawCard: "com.suibari.nagi.drawCard",
  /**
   * おすそわけボード（docs/zenkatsu.md 13章）。だぶりを置いて Ƶ を受け取り、未所持のカードを
   * Ƶ で受け取る。カードと同じく AppView 権威で、PDS レコードは書かない。要認証。
   */
  getCardBoard: "com.suibari.nagi.getCardBoard",
  donateCards: "com.suibari.nagi.donateCards",
  takeBoardCard: "com.suibari.nagi.takeBoardCard",
  /** ほしい宣言の付け外し。未所持のカードにだけ付き、手に入れたら消える。 */
  putCardWant: "com.suibari.nagi.putCardWant",
  /**
   * 絵文字の生成（docs/emoji-generation.md）。GPU 機の imggen で候補を描き、AppView の DB に
   * 下書きとして1日置く。登録は本人がいつものカスタム絵文字の登録で行う。要認証。
   */
  createEmojiGeneration: "com.suibari.nagi.createEmojiGeneration",
  getEmojiGenerations: "com.suibari.nagi.getEmojiGenerations",
  /**
   * ゼンカツ！の提出。**ユーザー自身の repo** に置く（rkey = themeDate なので1日1本）。
   * ドローと違いガチャ結果を含まず、既に所持している札を参照するだけなので、
   * 所持・クールダウン・当日かを AppView が取り込み時に照合できる＝偽レコードを索引しない。
   */
  zenkatsu: "com.suibari.nagi.zenkatsu",
  /**
   * えもじずかんのコメント（docs/emoji-explanation-records.md 7節）。**書いた人の repo** に置く。
   * subject は絵文字の URI で、解説の版には結び付けない。文字数は countEmojiCommentGraphemes で数える。
   */
  emojiExplanationComment: "com.suibari.nagi.emojiExplanationComment",
  /**
   * botたんラジオの1回を公開する宣言。**ユーザー自身の repo** に置く（rkey = slotKey）。
   * 曲とDJコメントは持たず、AppView が本人の radio_tracks から引く。他人の回は引けないので
   * 偽装できない。ポストはこれを引用し、レコードを消せば引用カードも出なくなる。
   */
  radio: "com.suibari.nagi.radio",
  /** ある1日のお題と全回答（新着順）。記録は公開情報なので未認証でも読める。 */
  getZenkatsu: "com.suibari.nagi.getZenkatsu",
  /**
   * ドローの控え。**権威ではない**（結果を決めるのは AppView）。ユーザーの repo に置くのは、
   * リアクションの subject が実在の PDS レコードを要るから。本人の repo なら通知の宛先も本人。
   */
  cardGet: "com.suibari.nagi.cardGet",
  /**
   * お知らせの印。本文は持たない（getAnnouncements で返す）。botたんの repo に置くのは、
   * リアクションの subject が実在の PDS レコードを要るから。
   */
  announcement: "com.suibari.nagi.announcement",
  /**
   * botたんの絵文字の解説（日英）。botたんの repo に絵文字ごとに1つ置く写し（段階1、bot-tan-core #384）。
   * 正本は AppView の nagi.emojis で、書くのは indexer の調整ワーカーだけ。rkey は emojiExplanationRkey。
   * 段階1では取り込まない（NAGI_INGEST_COLLECTIONS に入れない）。
   */
  emojiExplanation: "com.suibari.nagi.emojiExplanation",
  /** 運営からのお知らせ。 */
  getAnnouncements: "com.suibari.nagi.getAnnouncements",
  /** お知らせに付いたリアクション。 */
  getAnnouncementReactions: "com.suibari.nagi.getAnnouncementReactions",
  /** 全肯定カードのニュース（R以上のドローと、ゼンカツのハイライト）。 */
  getCardNews: "com.suibari.nagi.getCardNews",
  /** マイデッキ。自分が成立させたコンボと、受け取ったトロフィー。要認証。 */
  getZenkatsuDeck: "com.suibari.nagi.getZenkatsuDeck",
  /**
   * **開発専用**: 今日の提出を消して、もう一度ゼンカツを出せるようにする。
   * AppView 側は config.dev が false のときルート自体を登録しない。
   */
  resetZenkatsu: "com.suibari.nagi.resetZenkatsu",
  /** 本人の非公開データの保存先（AppView / 移行中 / 本人の PDS の space）。docs/atproto-spaces-migration.md */
  getPrivateSpaceStatus: "com.suibari.nagi.getPrivateSpaceStatus",
  /** space への移行を始める。移行中は AppView 側の書き込みを 423 で止める。 */
  beginPrivateSpaceMigration: "com.suibari.nagi.beginPrivateSpaceMigration",
  /** 移行をやめて AppView 保存に戻す。 */
  abortPrivateSpaceMigration: "com.suibari.nagi.abortPrivateSpaceMigration",
  /** 移行中だけ、AppView が持つ非公開データを space のレコードの形で返す。 */
  exportPrivateData: "com.suibari.nagi.exportPrivateData",
  /** 本人の delegation token を受け取って space を取り込む（開いたとき・書いた直後）。 */
  syncPrivateSpace: "com.suibari.nagi.syncPrivateSpace",
  /** space に書いた内容を照合し、一致すれば正本を space へ切り替える。 */
  completePrivateSpaceMigration: "com.suibari.nagi.completePrivateSpaceMigration",
  /**
   * 姉妹アプリ（botたんのお部屋など）へサインイン済みのまま移動するための、
   * 短命・単回使用の署名付きチケットを発行する。チケットは「この利用者は指定の DID
   * である」という主張だけを運び、アクセストークンや権限は一切含まない。
   * 認可の実体は既存の service auth（viewerDid）なので、新しい認証経路は増えない。
   */
  createSsoTicket: "com.suibari.nagi.createSsoTicket",
  /**
   * 端末をまたいで同期する本人の設定（my Nagi の既読位置・お気に入り絵文字）。
   * ミュートと同じく他ユーザーに見せない情報なので PDS レコードにはせず AppView だけが持つ。
   */
  getPreferences: "com.suibari.nagi.getPreferences",
  putPreferences: "com.suibari.nagi.putPreferences",
  /**
   * こっそり投稿の作成・削除。ミュートや非公開リストと同じく「他人に見せてはならないので
   * PDS レコードにせず AppView だけが持つ」データなので、com.atproto.repo.createRecord では
   * なくこの手続きを通す。URI は著者 DID を含まない AppView 発行の不透明なものになる。
   */
  createKossoriPost: "com.suibari.nagi.createKossoriPost",
  /**
   * ふりかえり（年末の1年のまとめ）。本人には回数込み、他人にはシェア中だけ回数抜きで返す。
   * 既読は getPreferences の seasonalSeen が持つ。
   */
  getWrapped: "com.suibari.nagi.getWrapped",
  putWrappedShare: "com.suibari.nagi.putWrappedShare",
  /**
   * 初凪のおみくじ。内容は AppView が引いたときに決めて固定し、本人の repo の
   * com.suibari.nagi.omikuji は「結んだ」記録と紙の写し（#439）。写しは表示に使わない
   * （cardGet と同じく権威ではない。照合は年と結び目だけ）。
   */
  omikuji: "com.suibari.nagi.omikuji",
  getOmikujiBoard: "com.suibari.nagi.getOmikujiBoard",
  getOmikuji: "com.suibari.nagi.getOmikuji",
  drawOmikuji: "com.suibari.nagi.drawOmikuji",
  /** 未サインイン端末が引く。DB にも PDS にも残さず、紙は端末に置く。 */
  drawGuestOmikuji: "com.suibari.nagi.drawGuestOmikuji",
  tieOmikuji: "com.suibari.nagi.tieOmikuji",
  createReport: "com.suibari.nagi.createReport",
  /** リアクションの通報で選ぶ送り手の全件。投稿の所有者にだけ返す。 */
  getReactionSenders: "com.suibari.nagi.getReactionSenders",
  deleteKossoriPost: "com.suibari.nagi.deleteKossoriPost",
  /** DIDを持たない端末ローカル投稿へ、期限付きで全肯定を返す。公開投稿にはしない。 */
  createGuestAffirmation: "com.suibari.nagi.createGuestAffirmation",
  getGuestAffirmation: "com.suibari.nagi.getGuestAffirmation",
  deleteGuestAffirmation: "com.suibari.nagi.deleteGuestAffirmation",
} as const;

/** Bluemoji (moji.blue) の絵文字定義レコード。カスタム絵文字はユーザー自身のPDSに置く。 */
export const BLUEMOJI_ITEM = "blue.moji.collection.item";
/** Nagi が本文・リアクションで扱う Bluemoji のコロン付きエイリアス。 */
export const BLUEMOJI_NAME_RE = /^:[a-zA-Z0-9_-]{1,32}:$/;

export const NAGI_LANGUAGES = [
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
] as const;

export const NAGI_COLLECTIONS = [
  NAGI.post,
  NAGI.reaction,
  NAGI.profile,
  NAGI.appLinks,
  NAGI.channel,
  NAGI.news,
  NAGI.bluemoji,
  NAGI.radio,
  NAGI.omikuji,
  NAGI.emojiExplanationComment,
  BLUEMOJI_ITEM,
] as const;
export const STANDARD_SITE_DOCUMENT = "site.standard.document";
/**
 * TriLinesAt の3行日記。TriLinesAt と Nagi の両方が書き、Nagi は投稿として取り込んで表示する。
 * Nagi に出すのは shareToNagi: true の日記だけ（TriLinesAt 側はオプトイン、Nagi から書けば常に付く）。
 * 逆向きの TriLinesAt「みんなの日記」は hubRef で決まり、Nagi から書いた日記には常に付ける。
 * 旧 NSID の blue.trilinesat.* は TriLinesAt だけが Read Only で読む（Nagi では扱わない）。
 */
export const TRILINES = {
  diary: "com.suibari.trilinesat.diary",
  like: "com.suibari.trilinesat.like",
} as const;
/** TriLinesAt のグローバルフィードを Constellation で集めるための固定バックリンク先。 */
export const TRILINES_HUB_URI =
  "at://did:plc:uixgxpiqf4i63p6rgpu7ytmx/app.bsky.actor.profile/self";
export const TRILINES_ORIGIN = "https://trilinesat.suibari.com";
/** 3行日記の1行の上限（書記素数）。 */
export const TRILINES_LINE_MAX_GRAPHEMES = 50;
/**
 * jetstream で購読するコレクション。
 * 日記は本人だけが読むもので PDS には置かず、AppView の internal ルーターでだけ作るので含めない。
 * 逆に appLinks と bluemoji サイドカーはユーザー書き込み可能（NAGI_COLLECTIONS に含む）だが、
 * AppView では使わない。よって NAGI_COLLECTIONS を spread せず明示列挙する。
 */
export const NAGI_INGEST_COLLECTIONS = [
  STANDARD_SITE_DOCUMENT,
  TRILINES.diary,
  NAGI.post,
  NAGI.reaction,
  NAGI.profile,
  BLUEMOJI_ITEM,
  NAGI.news,
  NAGI.channel,
  NAGI.cardGet,
  NAGI.radio,
  NAGI.omikuji,
  NAGI.emojiExplanationComment,
  // botたんの絵文字の解説（#385）。取り込むのは botたんのリポジトリのものだけ（applyMutation）。
  NAGI.emojiExplanation,
] as const;
/**
 * 利用登録で記録する、利用規約・プライバシーポリシーの版。nagi_client の
 * LEGAL_LAST_UPDATED（src/lib/legal/meta.ts、両方の最終更新日）と同じ値にする。
 * 上げても既存の登録は消えず、次に register を呼んだときに新しい版へ書き換わる。
 */
export const NAGI_TERMS_VERSION = "2026-12-01";
export const NAGI_APPVIEW_DID =
  process.env.NAGI_APPVIEW_DID ?? "did:web:nagi-api.suibari.com";
/**
 * AppView が正本を持つレコードの URI に使う authority。著者の DID を URI に出さないための
 * もので、他人のリアクションレコードなどに URI が載っても著者を辿れないようにする。実体は AppView の Postgres にしかなく、この DID の
 * リポジトリを引いても何も出てこない。
 */
export const NAGI_APPVIEW_URI_AUTHORITY = NAGI_APPVIEW_DID;

/** URI が AppView 発行（＝PDS に正本が無い）かどうか。 */
export const isAppviewOwnedUri = (uri: string): boolean =>
  uri.startsWith(`at://${NAGI_APPVIEW_URI_AUTHORITY}/`);

/** AppView 発行レコードの AT-URI。組み立てはここ1箇所に閉じる。 */
export const appviewRecordUri = (collection: string, rkey: string): string =>
  `at://${NAGI_APPVIEW_URI_AUTHORITY}/${collection}/${rkey}`;

export const NAGI_APPVIEW_SERVICE_ID = "nagi_appview";
export const NAGI_APPVIEW_AUD = `${NAGI_APPVIEW_DID}#${NAGI_APPVIEW_SERVICE_ID}`;
export const NAGI_BOT_DID = process.env.NAGI_BOT_DID ?? "";
export const NAGI_AFFIRMATION_THRESHOLD = Number(
  process.env.NAGI_AFFIRMATION_THRESHOLD ??
    process.env.NAGI_TREND_THRESHOLD ??
    86,
);
/** permission set の NSID。定義は lexicons/com/suibari/nagi/appviewAccess.json。 */
export const NAGI_PERMISSION_SET = "com.suibari.nagi.appviewAccess";
/** Nagi のブログを standard.site レコードとして作成・編集・削除する。 */
export const NAGI_STANDARD_SITE_SCOPES = [
  "repo:site.standard.publication",
  "repo:site.standard.document",
];
/**
 * Nagi から TriLinesAt の3行日記を作成・編集・削除する。別 namespace なので permission set に入れられない。
 */
export const NAGI_TRILINES_SCOPE = `repo:${TRILINES.diary}`;
/**
 * 動画は video.bsky.app に変換を任せる。クライアントは PDS から service auth を取り、
 * uploadBlob（aud はユーザーの PDS）と getUploadLimits（aud は video.bsky.app）を呼ぶ。
 * どちらも Nagi namespace ではないので permission set に入れられない。
 */
export const NAGI_VIDEO_SCOPES = [
  "rpc:com.atproto.repo.uploadBlob?aud=*",
  "rpc:app.bsky.video.getUploadLimits?aud=*",
];

/**
 * Nagi の OAuth スコープ（真実源はこの1箇所）。Nagi namespace の repo/rpc 権限は permission
 * set(appviewAccess) に集約し、公開済み lexicon 側を真実源にする。blob と別 namespace の
 * Bluemoji / standard.site の repo 権限は permission set に入れられないため、直接スコープで残す。
 * client.ts / client-metadata.json はこのバンドル参照形を使う。
 *
 * rpc の aud は permission set 側で `"aud": "*"`（wildcard）にハードコードしている。fragment 固定だと
 * proxy 時に service fragment を落として bare aud で照合する PDS（Spring 2026 以前挙動）で
 * "Missing required scope" になるため。wildcard は新旧 PDS 双方の照合にマッチする（cf. Skyblur）。
 * よって include には aud パラメータを付けない（付けると inheritAud と競合しうる）。
 *
 * 変更時の注意: バンドルの中身（repo/rpc）は appviewAccess.json 側を編集し `pnpm lex:publish`
 * （= goat lex publish）で再公開する。反映まで JSON 変更だけでは効かない。
 * スコープ文字列そのものを変える場合は全ユーザーに再同意が発生する。cf. [[atproto-roadmap-2026]]
 */
export const NAGI_OAUTH_SCOPE = [
  "atproto",
  "blob:image/*",
  `include:${NAGI_PERMISSION_SET}`,
  `repo:${BLUEMOJI_ITEM}`,
  ...NAGI_STANDARD_SITE_SCOPES,
  NAGI_TRILINES_SCOPE,
  ...NAGI_VIDEO_SCOPES,
].join(" ");

/**
 * Bluesky クロスポストを有効にしたときだけ追加で要求するスコープ。
 * standard.site は Nagi ブログの正本なので、通常ログインのスコープに含める。
 */
// update は使わないので除く。削除は利用者が明示したときだけ行う（クライアント仕様 BSKY-06/10）。
export const NAGI_CROSSPOST_SCOPE = "repo:app.bsky.feed.post?action=create&action=delete";

/**
 * Bluesky のカスタムフィードを Nagi のタブで読むための権限。クロスポストと同じオプトインで
 * まとめて要求する（同意の導線を増やさない）。クライアントはユーザーの PDS へ
 * atproto-proxy 付きで投げ、Nagi AppView は Bluesky のコンテンツを中継しない。
 * aud は NAGI_VIDEO_SCOPES と同じく、bare aud で照合する旧 PDS のため wildcard にする。
 */
export const NAGI_BLUESKY_VIEW_SCOPES = [
  "rpc:app.bsky.feed.getFeed?aud=*",
  // PDS は getFeed の代理リクエストで getFeedSkeleton 用の service auth を発行する
  // （AppView がそのトークンをフィードジェネレータへ回すため）。これが無いと getFeed が通らない。
  "rpc:app.bsky.feed.getFeedSkeleton?aud=*",
  "rpc:app.bsky.feed.getTimeline?aud=*",
  "rpc:app.bsky.feed.getFeedGenerators?aud=*",
  "rpc:app.bsky.actor.getPreferences?aud=*",
  "rpc:app.bsky.labeler.getServices?aud=*",
  "rpc:app.bsky.feed.getLikes?aud=*",
  "rpc:app.bsky.feed.getPostThread?aud=*",
];

/**
 * Bluesky 投稿への操作（いいね・リポスト・返信と引用の許可・通知・ミュート・ブックマーク・通報）。
 * 閲覧と同じオプトインで要求する。repo は付け外しだけで update を使わない。
 * ブロック・フォローの権限は要求しない（クライアント仕様 AUTH-03）。
 */
export const NAGI_BLUESKY_INTERACTION_SCOPES = [
  ...[
    "app.bsky.feed.like",
    "app.bsky.feed.repost",
    "app.bsky.feed.threadgate",
    "app.bsky.feed.postgate",
  ].map((collection) => `repo:${collection}?action=create&action=delete`),
  ...[
    "app.bsky.feed.getPosts",
    "app.bsky.notification.listNotifications",
    "app.bsky.notification.getUnreadCount",
    "app.bsky.notification.updateSeen",
    "app.bsky.graph.muteActor",
    "app.bsky.graph.unmuteActor",
    "app.bsky.graph.muteThread",
    "app.bsky.graph.unmuteThread",
    "app.bsky.bookmark.createBookmark",
    "app.bsky.bookmark.deleteBookmark",
    "app.bsky.bookmark.getBookmarks",
    "com.atproto.moderation.createReport",
  ].map((method) => `rpc:${method}?aud=*`),
];

/** client-metadata.json に宣言する最大集合（Bluesky 連携の権限を含む）。 */
export const NAGI_OAUTH_SCOPE_FULL = [
  NAGI_OAUTH_SCOPE,
  NAGI_CROSSPOST_SCOPE,
  ...NAGI_BLUESKY_VIEW_SCOPES,
  ...NAGI_BLUESKY_INTERACTION_SCOPES,
].join(" ");

/**
 * 非公開データの personalspace（ATproto Spaces）。type 宣言は lexicons/com/suibari/nagi/private.json。
 * space key は self の1つだけ。ここに置くのは本人だけが見る設定と一覧で、
 * 公開 repo（com.atproto.repo.*）には決して書かないこと。書き込みは com.atproto.space.*。
 * 計画と残すデータの線引きは docs/atproto-spaces-migration.md。
 */
export const NAGI_PRIVATE_SPACE_TYPE = "com.suibari.nagi.private";
export const NAGI_PRIVATE_SPACE_KEY = "self";
export const NAGI_PRIVATE = {
  mute: "com.suibari.nagi.private.mute",
  listMember: "com.suibari.nagi.private.listMember",
  bookmarkFolder: "com.suibari.nagi.private.bookmarkFolder",
  bookmark: "com.suibari.nagi.private.bookmark",
  draft: "com.suibari.nagi.private.draft",
  languagePreferences: "com.suibari.nagi.private.languagePreferences",
  moderationPreferences: "com.suibari.nagi.private.moderationPreferences",
  notificationPreferences: "com.suibari.nagi.private.notificationPreferences",
  bookmarkPreferences: "com.suibari.nagi.private.bookmarkPreferences",
  diaryDay: "com.suibari.nagi.private.diaryDay",
  emojiFavorites: "com.suibari.nagi.private.emojiFavorites",
  tagFavorites: "com.suibari.nagi.private.tagFavorites",
  feedTabs: "com.suibari.nagi.private.feedTabs",
  reaction: "com.suibari.nagi.private.reaction",
  /** botたんの自動機能の ON/OFF（#405・#406）。1スイッチ1レコード、rkey はスイッチの名前（#421）。 */
  featureSwitch: "com.suibari.nagi.private.featureSwitch",
  /** アクティビティ解析を止めていた期間（#407）。1期間1レコード（#421）。 */
  activityAnalysisPause: "com.suibari.nagi.private.activityAnalysisPause",
} as const;
export type NagiPrivateCollection = (typeof NAGI_PRIVATE)[keyof typeof NAGI_PRIVATE];
export const NAGI_PRIVATE_COLLECTIONS = Object.values(NAGI_PRIVATE) as NagiPrivateCollection[];

/** 本人の space の URI。authority は本人の DID。 */
export const nagiPrivateSpaceUri = (did: string) =>
  `at:space/${did}/${NAGI_PRIVATE_SPACE_TYPE}/${NAGI_PRIVATE_SPACE_KEY}`;

/**
 * 移行を選んだ人にだけ追加で求めるスコープ（クロスポストと同じオプトイン）。
 * permission-set に include すると全員に再同意が要るので入れない。
 * manage=create は space の作成（createSpace）用。ガイド 8章と 9章で要否が食い違っているので、
 * β の実装で確かめてから確定させる（docs/atproto-spaces-migration.md 3.6）。
 */
export const NAGI_PRIVATE_SPACE_SCOPE = `space:${NAGI_PRIVATE_SPACE_TYPE}?manage=create`;
