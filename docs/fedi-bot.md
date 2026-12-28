# Fediverse 版botたん 仕様（misskey.io）

2026-11-22 時点の決定事項。Bluesky 版（`apps/bsky_bot_server`）の体験を、misskey.io 上の
専用アカウントへ最小構成で移す。

## 決定事項

| 項目 | 決定 |
|---|---|
| 展開方法 | Misskey 系サーバに専用アカウントを作り、Misskey API で動かす（Bridgy Fed は採らない）。第一候補は misskey.io。接続先は `FEDI_MISSKEY_ORIGIN` で切り替えられるようにする |
| 返信対象 | botたんをフォローした人。フォローされたらフォローを返し、ホームタイムラインの投稿へ返信する |
| 記憶 | Fediverse の投稿は記憶・公開メモリグラフ・未読リプライ（`replies`）に**入れない** |
| 返信の種類 | 定型文のみ、1人10分に1回（Bluesky の非サブスクと同じ） |
| 機能 | 定型文リプライ / 返信頻度コマンド / 定期ポスト / 定期ポストへの返答（返信・リアクション） / 占い / 性格分析（ノートのみ） |
| 管理者アカウント | `@suibari@misskey.io`（プロフィールに記載） |

## misskey.io の規約への対応

規約「Botの運用について」（https://go.misskey.io/tos ）の各項目と対応。

| 規約 | 対応 |
|---|---|
| 自動投稿が主ならBotフラグ | アカウント設定で「これはBotアカウントです」を有効にする |
| 概要欄かピン留めに管理者のアカウント | プロフィールに `@suibari@misskey.io` を書く |
| ユーザー操作で返信するbotはレートリミット | 1人10分に1回 ＋ アカウント全体の送信キュー（後述） |
| 不適切な単語に反応しない | NG 語（`hasNGWord`、shared-configs）を含むノートには返信しない |
| 連続した投稿をパブリックで行わない | 返信は最大でも `home`（ダイレクトには本人だけのダイレクト）。パブリックは定期ポスト（1日数本）だけ |

プロフィールには次も書く: AI 生成であること、フォローすると返信が始まること、返信を減らしたいときは
返信頻度コマンド、止めたいときはフォロー解除でよいこと。

## Fediverse の慣習として守ること

- プロフィールに `#nobot` / `#nobots` がある人には、フォローされても返信しない（フォロー返しもしない）。
- `isBot` が立っているアカウントには返信しない（bot 同士の無限応答を防ぐ。Bluesky の「handle に bot を含む人」除外の置き換え）。
- 返信はパブリックにしない。ダイレクトにはダイレクトで返す（フォロワー限定への返信は `home`、「返信の公開範囲」参照）。

## 構成

```
biorhythm_server ──POST /posts/scheduled──▶ apps/fedi_bot_server ──Misskey API──▶ misskey.io
                                              │
                                              ├ bot-brain（定型文・占い・性格分析・定期ポスト返答の生成）
                                              └ database（fedi_followers ほか）
```

- 新規アプリ `apps/fedi_bot_server`。systemd ユニット `fedi-bot`（置き先が決まってから作る）。
  Misskey クライアントは `fetch` と `ws` の自前実装（`src/misskey/`）。使う API が数本で、429 の扱いを
  自分で持ちたいので `misskey-js` は使わない。
- `features/` の `BotFeature` は AT Protocol の型（`CommitCreateEvent`・`ProfileView`）に縛られているので
  **共通化しない**。Fedi 側は薄い専用パイプラインから `bot-brain` を直接呼ぶ。
- アクセストークンの権限: `read:account` `write:notes` `read:following` `write:following` `write:drive`。

### 共通化のために移すもの

| 現在地 | 移動先 | 理由 |
|---|---|---|
| `bsky_bot_server/src/features/featureIntent.ts` | `bot-brain/feature-intent`（済） | 意図判定を Fedi でも使う。Ollama 呼び出しを持つので `bot-runtime` ではなく `bot-brain` に置いた。`allowedIntents` で経路ごとに受け付ける機能を絞る |
| `bsky_bot_server/src/bsky/util.ts` の `NG_WORDS` / `hasNGWord` | `shared-configs`（済） | NG 語判定を共有する |
| `bsky_bot_server/src/features/fortuneImage.ts` | `bot-brain/post-image`（済） | 占い画像の合成 |
| `bsky_bot_server/src/util/canvas.ts`（`textToImageBufferWithBackground`） | `bot-brain/post-image`（済） | 性格分析画像の合成。読み込むとフォントを登録する副作用があるので、bot-brain の本体（index）からは出さず別の入口にした |

`UserInfoGemini.follower` は Bluesky の `ProfileView` 型なので、Misskey のユーザーから
`{ did: <内部ID>, handle: "user@host", displayName }` を詰めた互換オブジェクトを作って渡す。

## 受信

- ストリーミング `main`（`followed` / `mention` / `reply`）と `homeTimeline` を購読する。
- 再接続したら `notes/timeline` と `notes/mentions` を `sinceId` で読み、切断中の取りこぼしを埋める。
  10分より古いノートには返さない。
  Bluesky の Jetstream と違い、フォローしている人の投稿しか届かない。
- 定期的な処理（フォロワー同期など）は `startWorkerLoop` で回す（AGENTS.md）。

### フォローの扱い

| イベント | 処理 |
|---|---|
| フォローされた | 除外条件を確認し、問題なければフォローを返して `fedi_followers` に登録 |
| 1時間ごとの同期 | `users/followers` と突き合わせ、増減を直す。後から `#nobot` を書いた人も外す |

Misskey のストリーミングは「フォローを外された」ことを知らせない（`main` の `unfollow` は自分が外したとき）。
そのため解除は同期でしか拾えず、外された人への返信は最長1時間続きうる。同期では必ずこちらのフォローも外す。
フォロワー一覧が空で返ったとき（5人より多く登録があるのに0件）は、API の不調とみなして誰も外さない。

相手が鍵アカウントでフォロー承認待ちになった場合は、承認されるまで投稿が届かないだけなので何もしない。

### 返信の公開範囲

公開範囲では投稿を除外しない。返信の公開範囲は「ダイレクトにはダイレクト、それ以外は `home`」（`replyVisibilityFor`）。
メンションへの返信・定期ポストへの返信・リアクション返信・占いと性格分析の画像付き返信は、どれもこれを通る。

| 元の投稿 | 返信 |
|---|---|
| パブリック・ホーム | ホーム（パブリックで返さないのは規約「連続した投稿をパブリックで行わない」のため） |
| フォロワー限定 | ホーム |
| ダイレクト | 本人だけのダイレクト |

フォロワー限定は 2026-12-01 から本人だけのダイレクトで返していたが、2026-12-14 にホームへ変えた（利用者からの要望、
オーナー決定）。Misskey のフォロワー限定は「知らない人に見せたくない日常」の用途が主で、ダイレクトで返すと
個別に話しかけられた形になる。ホームで返すと、元の投稿は見えないまま、返信だけが**botたんの**フォロワーに見える。
この形でよいことはオーナー確認済み。本物のダイレクトにはそのままダイレクトで返す。

性格分析の材料は今までどおりパブリック・ホームのノートだけ（結果の画像はホームの返信に載るため）。

以前は `followers` / `specified` を入口で捨てていたが、ダイレクトで性格分析を頼まれても黙って無視する形になったので改めた。

### 返信しない投稿

botたん宛て（メンション・botたんへの返信・ダイレクトの宛先）なのに返さないときは、理由を1行ログに出す
（`note to bot skipped: <理由>`）。ふだんのタイムラインの取捨は数が多いので書かない。

- CW 付きの投稿（Bluesky のラベル付き投稿除外に相当）
- 本文のないリノート
- 他人への返信、他人だけへのメンション（割り込まない）
- NG 語を含む投稿

## 機能

### 1. 定型文リプライ

- 既存の `createPredefinedReply`（bot-brain）をそのまま使う。
- 10分制限は `fedi_followers.last_replied_at` で判定する。
- 返信の公開範囲は「返信の公開範囲」のとおり（パブリック・ホームには `home`）。`localOnly` は付けない。
- 返答は日本語に統一する（`FEDI_LANGUAGE`）。Misskey のユーザーは大半が日本語話者で、ノートには言語の情報も無い。
- 分類結果を教師データ（`recordPolaritySample`）に積まない。投稿の本文を残さないため。
- 実測（Bluesky、2026-11-21〜22）は1日約3,100件、1件あたり Ollama 1回・約0.4秒。
  同じ `OLLAMA_MODEL` なので runner の作り直しは起きない。

#### カスタム絵文字のリアクション

Misskey は絵文字の文化なので、定型文リプライにあわせて io のカスタム絵文字を1つ付ける（`src/autoReaction.ts`）。
選び方は Nagi の自動リアクション（`chooseAutoReactionEmoji`、`surface: "misskey"` で導入文だけ差し替え）と同じ。

- 候補は io で実際によく使われている絵文字。`notes/featured` とローカルタイムラインの `reactions` を数え、
  多い順に40個（`FediEmojiPool`）。6時間ごとに作り直す（`FEDI_EMOJI_POOL_REFRESH_MS`）。取れなければ前の候補を使う。
- センシティブ・ロール限定の絵文字は使わない。連合しない絵文字（`localOnly`）はリモートの人のノートに出さない。
- 説明はタグ（`aliases`）と、画像を `captionEmoji` で読んだ文字・絵柄・連想語。説明の無い絵文字は候補に入れない。
  読み取りはリアクションへの返信（`ReactionEmojiDescriber`）と使い回す。Ollama を並列で叩かないよう、ノートと同じ列へ1件ずつ並べる。
- 同じ人へ直近3回に付けた絵文字は外す。
- 返信を並べてから選ぶ。1件あたり Ollama を1回余分に使う。リアクションは捨ててよいジョブ（返信と同じく遅れたら付けない）で、
  失敗しても返信には影響しない。
- `FEDI_AUTO_REACTION=0` で止める。`NAGI_AUTO_REACTION` のルートがローカルの Ollama でなければ自動で止まる。
- トークンに `write:reactions` の権限が要る。

### 2. 返信頻度コマンド

- Bluesky の `FrequencyFeature` に相当。botたん宛ての投稿から 0〜100 の整数が取れたら
  `fedi_followers.reply_freq` に保存する（意図判定は `bot-brain/feature-intent` の `reply_frequency`。
  `allowedIntents: ["reply_frequency"]` で絞るので、呼ばれていない投稿では LLM を呼ばない）。
- 定型文リプライの前に `reply_freq`% の確率で返すかを決める。既定は100。0 なら返さない。
- 確認の返信は定型文（LLM を使わない）。botのノートへの返信でも受け付ける。

### 3. 定期ポスト

- `ScheduledPostNetwork`（`packages/clients/src/ScheduledPostService.ts`）に `"fedi"` を足した。
  送り先は `FEDI_BOT_SERVER_URL`（既定 `http://localhost:3005`）、受け口は fedi_bot_server の
  `POST /posts/scheduled`（`FEDI_BOT_SERVER_PORT`、127.0.0.1 だけで待つ）。
- `SCHEDULED_POST_TARGETS=bsky,nagi,fedi` で配信する。種類は morning / whimsical / good-night（monologue は Nagi 専用のまま）。
- 本文は日本語だけ（`scheduledPostRequests.ts` の `fediScheduledText`）。気まぐれで Bluesky が英語の回も Fedi は日本語。Bluesky は別の言語を
  Nagi の投稿へのリンクにし、本文と末尾（ハッシュタグ・曲）が300字に収まらなければスレッドに分ける。
  Fedi は末尾まで1ノート（最大3,000字）で投稿する。
  配信も Nagi を待たない（Bluesky だけが Nagi の投稿を待つ）。
  - 気まぐれの Nagi ニュースは、Bluesky のリンクカードの代わりに本文の末尾へニュースページの URL を置く。
    カード（URL プレビュー）は閲覧側のクライアントが OGP から出すもので、添付の絵とは別枠に描かれる。
    そのため Bluesky のように2本へ分けず、絵と URL を1ノートに置く（「定期ポストの添付」）。
  - 添付（#338、2026-12-20）。当初（2026-11-22）は最小構成で始めるため「おやすみには絵も夜の動画も付けない」と
    していたが、技術的な制約ではなかったので揃えた（「定期ポストの添付」）。
    - おはよう・気まぐれ: いまのbotたんのドット絵を空に載せた1枚絵（Bluesky と同じ絵。Nagi には付けない）。
      Nagi の気まぐれに毎回添える AI の場面絵（#345）は Misskey には付けない（AI 生成絵は Nagi に閉じる、2026-12-20 オーナー決定）。
      場面絵を描く回は、ドット絵と場面絵を合わせて最大300秒、Misskey の投稿もその絵を待ってから出る。
    - おやすみ: いまのbotたんの1枚絵（寝姿）＋夜の動画（絵 → 動画の順）。**おやすみの AI 生成絵（その日の絵）は
      Nagi（と Leaflet の日記）に閉じ、Misskey にはドット絵1枚絵＋動画を出す**（2026-12-20 オーナー決定）。
      #338 の希望表では動画だけで、同日にいったん「Nagi と同じその日の絵＋夜の動画」としたが、この決定で取り消した。
- 公開範囲は `public`。ハッシュタグは残し（`#全肯定質問コーナー` で見つけてもらうため）、メンションと MFM 関数は無効にする。
- Misskey には URI と CID が無いので、応答の `uri` と `cid` のどちらにもノート ID を入れる。
- ドライランでは `dry-run-<時刻>` を返す（返答の照合には一致しない）。

#### 定期ポストの添付

- 画像は biorhythm が base64 で送る（`ScheduledPostImage`）。受け口の上限は 2MB（`FEDI_SCHEDULED_BODY_LIMIT`）、
  画像はデコード後 1.5MB まで・PNG / JPEG / WebP だけ・実バイトの署名が mime と合うものだけを受ける。
  `drive/files/create` で上げ、`fileIds` で付ける。代替テキストは `comment`（512字まで）。
- 夜の動画は biorhythm から**動画ポストの URI と CID だけ**を受ける（base64 では送らない）。fedi_bot_server が
  `bot-runtime` の `fetchNightVideoFile` で、DID ドキュメントから botたんの PDS を引き、`com.atproto.repo.getRecord` で
  動画ポストのレコードから mp4 の blob の CID を取り、`com.atproto.sync.getBlob` で取ってくる（どちらも公開の XRPC で、ログインしない）。
  botたん自身の repo の投稿・mp4（記録の mimeType と実バイトの `ftyp`）・100MB 以下のものだけを扱う。
  blob の見つけ方は Nagi の `resolveNightVideo` と共通（`resolveNightVideoFromPds`。どちらも AppView を通さず PDS を直接読む、#448）。
  夜の動画は Bluesky の投稿が参照しているので、Tranquil の未参照 blob の GC（6時間）には掛からない。
- アップロードもノートと同じ送信の列に並べる（429 は列が送り直す）。動画のアップロードは5分まで待つ。
- おやすみの絵は、おはよう・気まぐれと同じ「いまのbotたん」の1枚絵（`buildScheduledSpriteImage`）。その step で積んだ
  ドット絵の行を積んでから最大150秒待ち、間に合わない・失敗・無効なら絵なし（動画と本文）。古い絵で代用しない。
  その日の絵（`buildGoodNightImage`）は `fedi` に載せない。
- 添付は1つずつ独立に失敗を飲む。おやすみなら、絵だけ・動画だけ・本文だけのどれにも落ちる。公開範囲は public のまま。
  ドライランでは上げない。1ノートの添付は最大2つ（Misskey の上限は16）。
- ニュース回の URL プレビューと添付は同居する。確認の根拠は次のとおり（2026-12-20）。
  - コード: Misskey 2025.4.1 の `packages/frontend/src/components/MkNote.vue` は、添付を `MkMediaList`（`appearNote.files`）、
    本文の URL を `MkUrlPreview`（`extractUrlFromMfm` で抜いた URL、`isEnabledUrlPreview` のときだけ）で別々に描く。
    添付の有無はプレビューの条件に入っていない（詳細表示の `MkNoteDetailed.vue` も同じ）。
  - 実機: 開発用 Misskey（`scripts/fedi-dev/`）へ本番と同じ配線（`scheduledPostDeps`）で絵＋ニュース URL のノートを出し、
    絵の下に Nagi のニュースのカード（見出し・説明・画像）が出ることを確かめた。
  - プレビューを抑える `?[テキスト](URL)`（silent リンク）は使っていない。抑えたくなったときはこれで書けばカードだけ消せる。
  - misskey.io の `/api/meta` は `enableUrlPreview: true`。ただし io の版（`2026.7.0-io`）の画面そのものは確かめていない。

### 4. 定期ポストへの返答

- Bluesky の `postReplyOfAnswer`（朝の質問）と `doWhimsicalPostReply`（気まぐれ・おやすみ）に相当（`src/scheduledReply.ts`）。
- 照合するノート ID は、Bluesky と別のキーで `bot_state` に置く。書き込みは `ScheduledPostCoordinator` が
  `results.fedi` のあるときだけ行う。Bluesky 側の後処理（`clearReplies`・`incrementLang` など）は今までどおり
  `results.bsky` だけに連動させる。

| キー | 中身 |
|---|---|
| `fedi_question_state` | 朝の質問ノートの ID とテーマ。テーマも持つのは、Bluesky への投稿が失敗した日に古いテーマで答えないため |
| `fedi_scheduled_post_context` | 最新の気まぐれ・おやすみノートの ID と、返答生成に渡す全文（とニュースの見出し） |

- 定期ポストへの**直接の返信**を親ノート ID で照合する。親ノートの情報が省略されても ID が一致すれば返答する。
- 1人1回。`claimFediScheduledReply` で `fedi_followers.question_note_id` / `last_whimsical_note_id` を先に書き換えて枠を取り、
  日次上限・生成失敗・投稿失敗のときは `releaseFediScheduledReply` で戻す。429 のときはキューが送り直すので戻さない。
- 朝の質問への返答は `generateQuestionsAnswer(..., { badge: false })`。Bluesky 版はバッジとラベラー（Bluesky の URL）の
  案内を含めるが、Fediverse にはラベラーが無い。案内が無いぶん `assertSourcedUrls` を通し、3回まで作り直す。
- 気まぐれ・おやすみへの返答は `generateWhimsicalReply`（ガードと再試行は中にある）。
- 生成は Bluesky と同じルート（既定は Ollama）。Gemini の日次上限（`checkRPD`）は Bluesky と共有する。
- 閲覧注意でない画像は4枚まで材料に渡す。
- 朝の質問への答えの要約（`appendQuestionAnswerSummary`）には Fedi 側の答えを入れない。
  入れると、おやすみポストで Bluesky に公開されるため（「記憶に入れない」決定に合わせる）。
- `conv_history` にも利用統計（`logUsage`）にも残さない。botたんの状況（botContext）も段階2では渡さない
  （読むだけだが clients パッケージへの依存が増えるため）。
- Bluesky の実績は7日間で気まぐれ返答14件・質問回答36件。AI 生成だが件数は少ない。

#### 定期ポストへのリアクション

Misskey では返信より絵文字リアクションで答える人が多いので、リアクションにも返す（`src/scheduledReaction.ts`）。
リアクションした本人がきっかけなので、こちらから絡みに行く投稿には当たらない、という判断（2026-12-01）。

- main チャンネルの `reaction` 通知を受け、今の朝の質問・気まぐれ（おやすみ含む）へのものだけ扱う。
  フォロワー以外・bot・自分のリアクションには返さない。
- **返信と同じ枠**（`question_note_id` / `last_whimsical_note_id`）を使う。返信とリアクションの早いほうにだけ、1人1回返す。
  枠の戻し方も返信と同じ。
- 返事は定型文でなく LLM で作る（`generateWhimsicalReactionReply`）。リアクションには本文が無いので、定期ポストへの
  返信として出し、本文の頭に `@acct` を付けて本人に届ける。生成文の中のメンションは無効にする。
- カスタム絵文字は名前がローマ字のことが多いので、Nagi の EmojiCaptionWorker と同じく画像を `captionEmoji` で読み、
  タグ（ローカルの絵文字は `emoji` エンドポイントの `aliases`）と合わせて資料として渡す（`src/reactionEmoji.ts`）。
  読み取りは絵文字ごとにプロセス内で使い回す。センシティブな絵文字の画像は読まない。
- Ollama を並列で叩かないよう、ノートと同じ直列の列に並べる。

### 5. 占い

- 実装は `src/imageFeatures.ts`（`handleFortune`）と `src/imageFeatureGeneration.ts`。
- 意図判定は `bot-brain/feature-intent` に `allowedIntents: [..., "fortune"]` を渡す（botが呼ばれたか
  トリガーワードを含むときだけ LLM を叩く既存の挙動のまま）。
- 間隔は Bluesky と同じ8時間（`fedi_followers.last_fortune_at`）。枠は `claimFediTimedSlot` で取り、
  日次上限・生成失敗・送信失敗のときは `releaseFediTimedSlot` で戻す（429 はキューが送り直すので戻さない）。
  間隔が空いていなければ Bluesky と同じく次の処理（定型文・定期ポストへの返答）へ流す。
- 画像は Bluesky と同じ固定背景（`bot-brain/post-image` の `composeFortuneImage`）。`drive/files/create`
  （multipart）で上げ、`fileIds` で添付する。占い本文を代替テキスト（`comment`、512字まで）に入れる。
- ラッキーバッジ（ラベラー）は付けない。案内の文も入れない。
- ラッキーアクションの「Blueskyにポストする」は、相手のサーバのソフトに合わせて言い換える（`fortunePostAction`）。
  io と Misskey 系は「Misskeyにノートする」、Mastodon は「Mastodonに投稿する」、それ以外は「SNSに投稿する」。

### 6. 性格分析

- 実装は `src/imageFeatures.ts`（`handleAnalyze`）。
- `users/notes`（返信・リノートを除く）で本人のノートを最大100件取り、公開範囲 `public` / `home`・CW 無し・
  本文ありのものだけを材料にする。いいねは使わない。
- 間隔は Bluesky と同じ6日（`fedi_followers.last_analyze_at`）。枠の扱いは占いと同じ。
- **ノートが少ないときの扱い**: misskey.io 以外のサーバの人については、misskey.io に届いたノート
  （誰かがフォローしてから後のもの）しか取れない。20件に満たなければ分析せず、
  「もう少しノートが溜まってからまた呼んでね」と定型文で返し、枠は戻す（溜まったらすぐ呼べるように）。
- 背景は Bluesky と同じ `img/bot-tan-analyze.png`。分析本文が空なら3回まで作り直す。
- 称号はバッジの代わりに返信本文へ書く。称号は `assertSourcedUrls` を通し、材料に無い URL を含むなら載せない。
- 分析本文を代替テキストに入れる。

### ドライブの容量

占い・性格分析の画像はbotたんのドライブに溜まる（1枚200KB前後）。添付中のファイルを消すとノートからも
消えるので、自動では消さない。misskey.io の容量の上限が近づいたら古いものから手で消す（未決）。

2026-12-20（#338）から、定期ポストの1枚絵（おやすみを含め1日数枚、1枚 30〜60KB）と夜の動画（1日1本、数MB〜数十MB）も溜まる。
動画は占いの画像より桁が大きく、容量を先に食うのはこちら。これも自動では消さない（古いおやすみのノートから
動画が消えるため）。misskey.io のドライブ容量と1ファイルの上限は実機で確かめていない。

## 投稿前の処理

Misskey は本文中の `@user` / `@user@host` を自動でメンションに、`#tag` をハッシュタグにする。
Bluesky の `sanitizeBotPostFacets` に相当する処理が効かないので、`sanitizeMisskeyText`
（`apps/fedi_bot_server/src/misskeyText.ts`）で次を行う。

- `@` メンションはすべて全角の `＠` にして無効にする。返信先への通知は `replyId` で届くので本文には要らない。
- `#` タグも全角の `＃` にする（返信がハッシュタグのタイムラインに出ないように）。ゼロ幅スペースでは
  ハッシュタグが切れない（タグ名の一部になる）。
- MFM の関数構文（`$[`）は `$` と `[` の間をゼロ幅スペースで切る。

## 送信の制御

- 1人10分に1回に加えて、アカウント全体の送信をキューで直列化し、毎分の上限を環境変数
  `FEDI_MAX_NOTES_PER_MINUTE` で決める。初期値は控えめにし、試験運用で misskey.io の API 制限
  （429）を見て調整する。
- 429 を受けたら `Retry-After` に従う。定型文リプライは2分以上待たされたら捨てる（遅れて返さない）。
  フォロー操作と返信頻度の確認は捨てずに並べ直す。
- 本番以外での書き込みは `ALLOW_DEV_FEDI_WRITES=true` が無いと拒否する（Bluesky の `ALLOW_DEV_BOT_PDS_WRITES` と同じ）。
- `FEDI_DRY_RUN=1` のときは生成までしてログに出し、投稿しない。

## 死活監視

bot-tan.com のステータスボードの fedibot タイル（bot-tan-com #14）向けに、`bot_state` の `health:*` へ2つ書く。
fedi-bot を外へ公開せず、biorhythm_server の公開 `/health`（Tunnel 経由）に `fedi` タイルとして載せる。

| 部品 ID | 書く場所 | 意味 | 鮮度 |
|---|---|---|---|
| `fedi-bot` | 起動後、`startWorkerLoop` で30秒ごとに `reportHeartbeat` | fedi-bot プロセス（自前） | 既定（90秒で stale、180秒で down） |
| `misskey-stream` | `MisskeyStream` の open / pong で `reportHeartbeat`、error / close で `reportHealthFailure` | 接続先 Misskey サーバーとのストリーミング接続（上流） | Jetstream と同じ（120秒 / 300秒） |

- 書き込みは `reportHeartbeat` が1サービス60秒に1回へ間引く（bsky-bot / nagi-bot と同じ）。
- 停止のためにこちらから閉じた close は失敗にしない。`lastError` は公開されるので、トークンは伏せる。
- `fedi` タイルの state は `fedi-bot` だけで決める（#398 と同じく、上流の不調で自前を悪く見せない）。
- fedi-bot を動かしていない環境（`FEDI_BOT_SERVER_URL` が無く、`SCHEDULED_POST_TARGETS` に `fedi` も無い）では、
  2部品とも `unconfigured`。本番は URL を書かず既定値で送っているので、送り先の `fedi` でも判断する。

## DB

Bluesky の `followers` には入れず、新しいテーブル `fedi_followers` を作る。`followers` は
フォロワー数の集計や Bluesky API を叩く一括処理が全行を前提にしているので、混ぜると
Bluesky 側を壊す。

| 列 | 型 | 用途 |
|---|---|---|
| `user_id` (PK) | text | `<FEDI_MISSKEY_ORIGIN のホスト>:<Misskey のユーザーID>` |
| `acct` | text | 表示・ログ用（`user@host`、変わりうる） |
| `reply_freq` | integer | 返信頻度（0〜100、既定100） |
| `last_replied_at` | timestamptz | 定型文の10分制限 |
| `last_fortune_at` | timestamptz | 占いの8時間制限 |
| `last_analyze_at` | timestamptz | 性格分析の6日制限 |
| `question_note_id` | text | 朝の質問への回答済み判定 |
| `last_whimsical_note_id` | text | 定期ポストへの返答済み判定 |
| `created_at` | timestamptz | 登録日時 |

日時の比較は AGENTS.md に従い、型付き演算子で書く（`claimFediReplySlot` は `lte` で判定と更新を1文で行う）。
NG 語は返信しないだけで足りるので、Bluesky の24時間ブラックリストに当たる列は持たない（Fedi は常に定型文）。
手動適用用の SQL は `packages/database/drizzle/0107_fedi_followers.sql`。

Gemini の日次上限（`checkRPD`）と biorhythm のカウンタは Bluesky と共有する。

## 段階

| 段階 | 内容 | 完了の目安 |
|---|---|---|
| 0. 準備 | misskey.io アカウント作成、Botフラグ、プロフィール、トークン発行 | 規約の項目をすべて満たす |
| 1. 定型文リプライ | 受信・フォロー返し・除外判定・送信キュー・`sanitizeMisskeyText`・返信頻度コマンド（`featureIntent` の移動を含む）。開発用 Misskey（`scripts/fedi-dev/`）で確認済み。本番は置き先が決まってから `FEDI_DRY_RUN=1` で数日 | ドライランのログで誤反応がない |
| 2. 定期ポストと返答 | `"fedi"` 宛先の追加、`bot_state` の Fedi 用キー。開発用 Misskey で確認済み | 朝の質問への回答に返せる |
| 3. 占い・性格分析 | 画像合成（`fortuneImage.ts`・`canvas.ts`）を `bot-brain/post-image` へ移す。開発用 Misskey で確認済み | Bluesky 側のテストが通ったまま Fedi で動く |

## テスト

- 返信しない投稿の判定（CW・`#nobot`・`isBot`・他人への返信）
- `sanitizeMisskeyText`（第三者メンション・ハッシュタグ・MFM）
- 返信の公開範囲（最大 `home`、フォロワー限定には `home`、ダイレクトには本人だけのダイレクト）
- `reply_freq` が 0 のとき返信せず、範囲外の値を保存しないこと
- 性格分析がノート20件未満で分析を呼ばないこと、`followers` 公開のノートを使わないこと
- `ScheduledPostCoordinator` が `results.fedi` だけ成功したときに Bluesky 側の状態を進めないこと
- `fedi_followers` のクエリの `params` に `Date` インスタンスが残らないこと（AGENTS.md）
- Ollama を呼ぶ新しい経路があれば、`options` に `num_ctx` が無く `temperature` があること

## 本番のデプロイ

deploy.sh は `apps/fedi_bot_server/` か `packages/` が変わると `fedi-bot.service` を再起動する。
初回のマージで既に再起動がかかるので、**サービスと `.env` はマージ前に入れておく**
（unit が無いと deploy.sh が `set -e` で止まり、`.env` が無いと起動直後に落ちて再起動を繰り返す）。

1. 本番の `.env` に `FEDI_MISSKEY_ORIGIN=https://misskey.io`・`FEDI_MISSKEY_TOKEN`・`FEDI_DRY_RUN=1` を足す。
2. サービスを入れて、読み込ませる（起動はまだしない。コードが main に入っていないため）。

```ini
# /etc/systemd/system/fedi-bot.service
[Unit]
Description=Fediverse (Misskey) Bot Server
After=docker.service biorhythm-server.service

[Service]
EnvironmentFile=/home/suibari/work/bsky-affirmative-bot/.env
ExecStart=/usr/local/bin/pnpm --filter fedi-bot-server run start
WorkingDirectory=/home/suibari/work/bsky-affirmative-bot/
Restart=always

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable fedi-bot   # 起動時に立ち上がるように。--now は付けない
```

3. main にマージして deploy.sh を回す。`schema.ts` が変わるので `drizzle:push` が走って `fedi_followers` が作られ
   （`0107_fedi_followers.sql` は手動適用用の記録）、その後 fedi-bot が起動する。
4. `journalctl -u fedi-bot -f` で数日ドライランのログ（`[DRY_RUN]` / `queued` / `[FOLLOW]` / `ERROR`）を見て、
   問題なければ `FEDI_DRY_RUN` を外し、`SCHEDULED_POST_TARGETS` に `fedi` を足して biorhythm-server と fedi-bot を再起動する。

## 未決事項

- ~~置き先のサーバ~~: 2026-11-28 に misskey.io が登録を再開し、**`@bottan@misskey.io`** で登録した。
  （それまでは登録停止中で、mk-juice.dev などから始めて後で引っ越す案も検討していた）
- 本番のデプロイ（「本番のデプロイ」の節）
- ドライブの容量の運用（「ドライブの容量」の節。夜の動画が毎日溜まる）
