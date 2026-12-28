<!-- このファイルは生成物。手で編集しない。更新: pnpm --filter nagi-appview api-catalog -->

# Nagi AppView XRPC 一覧

Nagi AppView が提供する `com.suibari.nagi.*` のXRPCの一覧です。外部から使う前に、[nagi-api-policy.md](nagi-api-policy.md) の方針をお読みください。

- 出典：`packages/nagi-lexicon/lexicons/com/suibari/nagi/`（説明の先頭の一文）、`apps/nagi_appview/src/routes/xrpc.ts`（メソッドと認証）、`appviewAccess.json`（permission set）から生成しています。
- 認証：「必須」は、利用者のPDSへ `atproto-proxy: did:web:nagi-api.suibari.com#nagi_appview` を付けて送ります。「任意」は、認証があれば閲覧者に合わせた結果を返します。「不要」は誰でも呼べます。
- PS：permission set `com.suibari.nagi.appviewAccess` に含まれるものです。含まれないRPCをOAuthで呼ぶには、`rpc:<NSID>?aud=*` を個別に要求してください。
- 引数と応答の型は、各lexiconを正とします。

## エンドポイント（115件）

| NSID（`com.suibari.nagi.` 省略） | メソッド | 認証 | PS | 説明 |
| --- | --- | --- | --- | --- |
| `abortPrivateSpaceMigration` | POST | 必須 | ○ | 移行をやめて AppView 保存に戻す。 |
| `ackHomeDigest` | POST | 必須 | ○ | 本人がおるすばんbotたん（ホームの要約）を見て「わかった」を押した。 |
| `beginPrivateSpaceMigration` | POST | 必須 | ○ | 非公開データを本人の PDS の space へ移し始める。 |
| `cancelBlueskyMoodImport` | POST | 必須 | ○ | 取得待ち・採点中の Bluesky 過去投稿の取り込みを止める。 |
| `completePrivateSpaceMigration` | POST | 必須 | ○ | 移行の仕上げ。 |
| `createEmojiGeneration` | POST | 必須 | ○ | 絵文字の生成を依頼する。 |
| `createKossoriPost` | POST | 必須 | ○ | こっそり投稿を作成する。 |
| `createReport` | POST | 必須 | ○ | Nagi の投稿（botたんの投稿を含む）や、投稿に付いたリアクション、カスタム絵文字、えもじずかんのコメント、Nagi Space の Space とその参加者を運営に通報する、またはフィードバックを送る。 |
| `createSsoTicket` | POST | 必須 | ○ | 姉妹アプリ（botたんのお部屋など）へサインイン済みのまま移動するための、短命・単回使用の署名付きチケットを発行する。 |
| `deleteAccountData` | POST | 必須 | ○ |  |
| `deleteBlueskyMoodImport` | POST | 必須 | ○ | Bluesky の過去投稿から作った感情グラフの点をすべて消し、未開始（state=none）に戻す。 |
| `deleteBookmark` | POST | 必須 | ○ |  |
| `deleteBookmarkFolder` | POST | 必須 | ○ |  |
| `deleteDraft` | POST | 必須 | ○ |  |
| `deleteKossoriPost` | POST | 必須 | ○ | こっそり投稿を削除する。 |
| `deletePushInstallation` | POST | 不要 |  |  |
| `deletePushSubscription` | POST | 必須 | ○ |  |
| `donateCards` | POST | 必須 | ○ | カードをおすそわけボードに置き、Ƶ を受け取る。 |
| `drawCard` | POST | 必須 | ○ | 全肯定カードを1枚引く。 |
| `drawGuestCard` | POST | 不要 |  | 未サインイン端末が今日の全肯定カードを1枚引く。 |
| `drawGuestOmikuji` | POST | 不要 |  | 未サインイン端末が初凪のおみくじを引く。 |
| `drawOmikuji` | POST | 必須 | ○ | おみくじを引く。 |
| `ensureRecord` | POST | 必須 | ○ | 本人のPDSにある現在レコードを取得し、Nagi AppViewへ即時反映する。 |
| `exportPrivateData` | GET | 必須 | ○ | AppView が持つ本人の非公開データを、space にそのまま書けるレコードの形で返す。 |
| `generatePostAssist` | POST | 必須 | ○ | 投稿を書いている本人へ、書きかけの具体的な良さを肯定するか、未入力・削除時に発想を促すひとことを生成する。 |
| `generateTrilinesAssist` | POST | 必須 | ○ | 3行日記の「botたんに相談」。 |
| `getAdventCalendar` | GET | 任意 | ○ | アドベントカレンダー（12/1〜25）。 |
| `getAdventPresent` | GET | 不要 |  | アドカレのプレゼントカード（12月に投稿かリアクションをしたが、その年のカードに選ばれなかった人へ 12/25 に渡すカード）。 |
| `getAffirmation` | GET | 任意 | ○ |  |
| `getAnnouncementReactions` | GET | 任意 | ○ | お知らせ（com.suibari.nagi.announcement）に付いたリアクションを返す。 |
| `getAnnouncements` | GET | 不要 |  | Nagiの運営からのお知らせを、新しい順に返す。 |
| `getAppIcon` | GET | 不要 |  | アプリの Web サイト URL を受け、ページの <link rel=icon> 等を解析して favicon の絶対URLを返す。 |
| `getBlueskyMoodImport` | GET | 必須 | ○ | Bluesky の過去投稿から作る感情グラフ（由来 source=bluesky）の取り込みの状態を、認証した本人の分だけ返す。 |
| `getBookmarkFolders` | GET | 必須 | ○ |  |
| `getBookmarks` | GET | 必須 | ○ |  |
| `getBookmarkStates` | POST | 必須 | ○ |  |
| `getCardBoard` | GET | 必須 | ○ | おすそわけボード。 |
| `getCardNews` | GET | 任意 | ○ | 全肯定カードのニュース。 |
| `getCards` | GET | 任意 | ○ | 指定ユーザーの全肯定カードコレクション。 |
| `getChronicle` | GET | 必須 | ○ | 自分年表。 |
| `getDraft` | GET | 必須 | ○ |  |
| `getDrafts` | GET | 必須 | ○ |  |
| `getEmoji` | GET | 任意 | ○ | Resolve a blue.moji.collection.item by AT-URI, indexing it on demand when it is not yet known. |
| `getEmojiCard` | GET | 任意 |  | Return everything the emoji guide's detail view needs for one custom emoji in a single response: the emoji, its author, bot-tan's explanation and up to 5 emojis with a similar meaning. Similar emojis are other emojis that currently pass moderation and are close in meaning by embedding; the list is empty when none is close enough. No distances, rankings, usage counts or weights are returned, and similar emojis carry no author. Answers 404 (not_found) when the emoji does not exist, does not pass moderation or is hidden by the operator. |
| `getEmojiComments` | GET | 任意 | ○ | えもじずかんのコメントを、書かれた順（古い順）に返す。 |
| `getEmojiExplanationHistory` | GET | 不要 |  | えもじずかんのコメント欄の「解説が更新されました」の区切りから、置き換わった前の解説を開く。 |
| `getEmojiExplanations` | GET | 任意 |  | Return bot-tan's explanations (Japanese and English) of the given blue.moji.collection.item URIs, in a short version (for hover and long-press) and a long version (for the emoji guide). Both versions are written from the same sources. Only emojis that currently pass moderation and have an explanation for their current content are answered; others are omitted. |
| `getEmojiGenerations` | GET | 必須 | ○ | 自分の絵文字生成を新しい順に返す。 |
| `getEmojiGuide` | GET | 任意 |  | Return custom emojis that currently pass moderation for the emoji guide: recently registered emojis (newest first, emojis with an explanation preferred) and often-used emojis (chosen by how many people used them as reactions recently, returned in random order). No usage counts or rankings are returned. An emoji appears in at most one list. |
| `getHomeDigest` | GET | 必須 | ○ | 認証した本人のおるすばんbotたん（ホームの要約）。 |
| `getHomeTimeline` | GET | 必須 | ○ |  |
| `getLinkMetadata` | GET | 必須 | ○ |  |
| `getLinkThumbnail` | GET | 必須 | ○ |  |
| `getMutes` | GET | 必須 | ○ | 自分がミュートしているユーザーとハッシュタグの一覧。 |
| `getMyNagi` | GET | 必須 | ○ |  |
| `getMyNewsSubmissions` | GET | 必須 | ○ | 認証した本人の最近のニュース審査依頼だけを返す。 |
| `getNewsByDay` | GET | 任意 | ○ | 指定した日（日本時間の暦日）に掲載されたニュースを新しい順に返す。 |
| `getNewsItem` | GET | 任意 |  |  |
| `getNewsQuotes` | GET | 任意 | ○ | ニュースを引用した投稿（みんなのコメント）を新しい順に返す。 |
| `getNewsSubmissionPreview` | GET | 必須 | ○ | 公開記事URLから、ユーザー追加ニュース用の編集不可メタデータを取得する。 |
| `getNotifications` | GET | 必須 | ○ |  |
| `getOmikuji` | GET | 任意 | ○ | 結ばれたおみくじ1枚（1人1年1枚）。 |
| `getOmikujiBoard` | GET | 任意 | ○ | 初凪の紐。 |
| `getOperatorHiddenEmojis` | GET | 任意 |  | Return which of the given blue.moji.collection.item URIs are hidden by the operator, including emojis whose author is hidden as a whole. Only the given URIs are answered. |
| `getPositiveNews` | GET | 任意 | ○ |  |
| `getPreferences` | GET | 必須 | ○ | 端末をまたいで同期する本人の設定（既読位置、お気に入り絵文字、フィードタブ、投稿・翻訳言語、コンテンツ表示、通知、最後のブックマークフォルダ）を返す。 |
| `getPrivateList` | GET | 必須 | ○ |  |
| `getPrivateSpaceStatus` | GET | 必須 | ○ | 本人の非公開データの保存先（AppView / 移行中 / 本人の PDS の space）を返す。 |
| `getProfile` | GET | 任意 | ○ |  |
| `getProfileApps` | GET | 不要 |  | プロフィールに出す「使っているアプリ」の中身を返す。 |
| `getProfiles` | GET | 任意 | ○ | DID の一覧のうち、Nagi に利用登録のある人だけの基本プロフィール（did・handle・表示名・アバター）を返す。 |
| `getProfileWebsite` | GET | 不要 |  |  |
| `getRadioHistory` | GET | 必須 | ○ | 認証した本人だけが取得できるbotたんラジオ履歴。 |
| `getRadioTrack` | GET | 必須 | ○ | 認証した本人の現在のbotたんラジオ曲と未読状態。 |
| `getReactionSenders` | GET | 必須 | ○ | 自分の投稿に自分以外がリアクションを付けた送り手と、送り手ごとの絵文字。 |
| `getRecommended` | GET | 任意 | ○ | おすすめ。 |
| `getSimilarNews` | GET | 任意 |  | ニュースのパーマリンクに出す「似ているニュース」。 |
| `getThread` | GET | 任意 | ○ |  |
| `getTimeline` | GET | 任意 | ○ |  |
| `getUnreadCount` | GET | 必須 | ○ |  |
| `getWrapped` | GET | 任意 | ○ | ふりかえり（年末の1年のまとめ）。 |
| `getZenkatsu` | GET | 任意 | ○ | ゼンカツ！の、ある1日のお題と全回答。 |
| `getZenkatsuDeck` | GET | 必須 | ○ | レコード。 |
| `listIndexableBlogs` | GET | 任意 | ○ |  |
| `listIndexableNews` | GET | 任意 |  |  |
| `markRadioSeen` | POST | 必須 | ○ | 本人が画面へ表示した最新のラジオ枠をAppViewで既読にする。 |
| `putBookmark` | POST | 必須 | ○ |  |
| `putBookmarkFolder` | POST | 必須 | ○ |  |
| `putCardWant` | POST | 必須 | ○ | まだ持っていないカードに「ほしい」を付ける、または外す。 |
| `putDraft` | POST | 必須 | ○ |  |
| `putPreferences` | POST | 必須 | ○ | 同期対象の本人設定を書き込む。 |
| `putWrappedShare` | POST | 必須 | ○ | 自分のふりかえりをシェアする・取り消す。 |
| `refreshPushSubscription` | POST | 不要 |  |  |
| `register` | POST | 必須 | ○ | Register the authenticated account as a Nagi user. Records from accounts that have not registered are not indexed. Idempotent: calling it again keeps the original registration time. |
| `registerPushSubscription` | POST | 必須 | ○ | 本人の端末のWeb Push購読を登録する。 |
| `reportEmojiExplanation` | POST | 必須 | ○ | Report bot-tan's explanation of a custom emoji to the operators. The explanation stays published; the report only puts it on the operators' review list. One report per user per emoji explanation: reporting again replaces the reason, and the hint when one is given. Reports the operators have dismissed are not reopened. |
| `requestNewsReview` | POST | 必須 | ○ | 本人のPDSに作成したニュースレコードを受け付け、その場で掲載する。 |
| `resetZenkatsu` | POST | 必須 | ○ | **開発専用。 |
| `resolveLexicon` | GET | 不要 |  | NSID を受け、publish 済み Lexicon のスキーマ定義を解決して返す。 |
| `searchActors` | GET | 不要 |  |  |
| `searchEmojis` | GET | 任意 | ○ |  |
| `searchNews` | GET | 任意 |  |  |
| `searchPosts` | GET | 任意 | ○ |  |
| `searchTags` | GET | 不要 |  | 投稿欄の #タグ 入力候補。 |
| `setMute` | POST | 必須 | ○ | ユーザーまたはハッシュタグのミュートを設定・解除する。 |
| `setPostMood` | POST | 必須 | ○ | 感情グラフの点（自分の投稿の気分）を本人が直す。 |
| `setPrivateListMember` | POST | 必須 | ○ |  |
| `startBlueskyMoodImport` | POST | 必須 | ○ | 本人の Bluesky 投稿（直近90日・最大300件、返信・引用を含み、リポストとラベル付きを除く）を気分の採点に回す（オプトイン）。 |
| `suggestEmojis` | POST | 必須 | ○ | 文章（日本語・英語）か投稿の URI から、意味の合うカスタム絵文字の候補を返す。 |
| `syncPrivateSpace` | POST | 必須 | ○ | 本人の非公開 space を AppView へ取り込む。 |
| `takeBoardCard` | POST | 必須 | ○ | おすそわけボードから、まだ持っていないカードを1枚、Ƶ を払って受け取る。 |
| `tieOmikuji` | POST | 必須 | ○ | 引いたおみくじを結ぶ場所を取る。 |
| `translatePost` | POST | 不要 |  |  |
| `translatePosts` | POST | 不要 |  |  |
| `updateSeen` | POST | 必須 | ○ |  |

## lexiconの無いエンドポイント

次のエンドポイントにはlexiconがありません。Nagiクライアント専用で、引数と応答の型は公開していません。

- `createGuestAffirmation`
- `deleteGuestAffirmation`
- `getDiaries`
- `getGuestAffirmation`
