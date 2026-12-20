# AIモデル / ServiceTier の割り当て（AIルート）

「どの機能にどのモデルを充てるか」は **`packages/shared-configs/src/config/aiRoutes.ts` の1ファイル**が管理する。
モデルを変えたいときに機能側のコード（`conversation.ts` など）を触る必要はない。

## 現在の全体方針

```bash
AI_TEXT_PROVIDER=ollama
AI_GROUNDING_PROVIDER=searxng
OLLAMA_BASE_URL=http://127.0.0.1:11434/v1
OLLAMA_MODEL=hf.co/unsloth/gemma-4-12B-it-qat-GGUF:UD-Q4_K_XL
SEARXNG_BASE_URL=http://192.168.1.200:8080
SEARXNG_API_KEY=<共通出口APIのキー>
```

`AI_TEXT_PROVIDER=ollama` では、原則として画像を除くテキスト機能を上記Ollamaモデルへ集約する。
`AI_FEATURES` に残るlite/flash/tierの表は、`AI_TEXT_PROVIDER=gemini` に変えたとき
従来のGemini構成へ一括で戻すための設定である。

`AI_ROUTE_<機能キー>` を明示した場合は全体既定より優先される。DJ・ラジオの曲選出はローカルLLMの1回の
構造化解析で、投稿に明示されたアニメ作品・アーティスト・題材と気分タグをまとめて抽出する。
アニメはAnimeThemesの公式OP/ED、アーティストはiTunes Searchの歌手名検索（ストアの並び＝おおむね代表曲）、
題材はiTunesの曲名検索・実績プールの曲名・SearXNG、それ以外は気分タグとジャンルから候補を作る。DJでは今回の依頼を優先しつつ直近20件も解析へ渡す。
`COMMON_MOOD_SONG_LOCAL`は統合解析・安全確認・紹介文に使うローカル専用経路である。
AnimeThemes / カタログ経路が失敗してもGeminiへは戻らず、ローカル検査を通ったbot memory候補だけを試す。

**通常のGroundingに Gemini は使わない。** 検索は bot 機に同居させた自前の SearXNG
（`searxng/compose.yml`、[共通出口API](search-egress.md)経由）で行い、本文取得も自前（`nagi-linkcard` の
`fetchReadableText`）で行う。利用者が第三者AIサービスの規約に同意する関係が生まれない
ことが採用理由で、これにより18歳以上要件の根拠が外れる。

定期ポストの `MoodSongResolver` は、bot memory の曲候補をローカルで言語・安全確認し、
YouTube APIで検証してからYouTubeリンクだけを本文へ載せる。`scheduled_post` スコープでは
カタログ候補を呼ばず、確認できる候補が無ければ曲を省略する。
DJ・Nagiラジオは `resolveLinkedMoodSong` / `resolveNagiRadioSong` で曲カードを作る。
ジャケットは iTunes Search と Deezer を並べて引き、歌手と曲名の両方が一致した結果だけを採る
（`resolveSongCard`、NowPlayingAt の `artworkMatch.ts` をコピー）。再生先は Spotify の検索結果
（`spotifySearchUrl`）。ジャケットが取れない曲は候補から落とす。どちらもキー不要で、
YouTube検索を必須にせず、日次枠を定期ポスト用に残す。出典は本文にもカードにも出さない。

気分（ムード）から曲を探す候補源は2つある（#262）。

- **iTunes のジャンル別ランキング**（旧RSS `itunes.apple.com/{jp,us}/rss/topsongs/.../genre=<id>/json`）。
  鮮度を担う。日本語は日本のストア、英語は米国のストア。対応表は `ITUNES_GENRE_IDS`。
- **実績プール**（`affirmative_bot.bot_known_songs`、botたんが覚えている曲）。公開した選曲に
  Ollama でムード・ジャンル・歌唱言語のタグを付けたもの。`pnpm known-songs:tag` で
  `bot_song_selections` から足してタグを付ける（下記）。iTunes に対応ジャンルが無いタグ
  （vocaloid・city pop・idol・visual kei・shibuya-kei）は実績プールだけで扱う。

占いのラッキー曲も iTunes のジャンル別ランキングから選ぶ。

投稿や興味でジャンルが決まっているときは、そのジャンルの曲だけを候補にし、ムードは順位の加点に使う。
ストアの検索結果からは、環境音・作業用BGM・ヒーリング集（`isLikelySong`）を外す。
アニメ作品の指定は AnimeThemes で OP/ED を引き、落ちている・作品が無いときは作品名でストアを検索して、
カバー・アレンジ・劇伴を除いた中でいちばん多く出てきた歌手の曲を使う。

実績プールのタグ付け:

```sh
# 書き込まない。公開済みの選曲を読み、タグを JSON に書き出す（評価用）
pnpm known-songs:tag --out=tmp/known-songs.json
# bot_song_selections から実績プールへ足し、未タグの行に付ける（本番はこちら）
pnpm known-songs:tag --apply
```

曲の再選除外はUTCの時刻を基準にしたローリング30日で、ちょうど30日前の選出も含む。
定期ポストは全体で1スコープ、DJはDIDごとに別スコープとする。選曲後は投稿前にDB予約を取り、
同じスコープの並行処理が同じ`videoId`または曲名・アーティストを投稿するのを防ぐ。通常予約は
15分で失効するが、外部投稿の直前に`publishing`へ昇格して30日保護する。投稿先が一つでも成功すれば
確定へ進み、確定DB更新だけが失敗しても`publishing`のまま30日間再選させない。全投稿先の失敗を
確認できた場合だけ解放し、成否不明の例外では重複防止を優先して保護を残す。

iTunes、Deezer、AnimeThemes、YouTubeの実通信は`MOOD_SONG_API_TIMEOUT_MS`（既定15秒）で打ち切り、
サービス・操作・成否・所要時間だけを`[MOOD_SONG_API]`ログへ残す。投稿本文、検索語、APIキーは
ログへ出さない。Ollamaは既存の`OLLAMA_TEXT_TIMEOUT_MS`とは別管理である。

iTunes と Deezer はプロセス内でサービスごとに直列化し、間隔を空ける（iTunes 3秒、Deezer 200ms）。
429（iTunes は 403 も）は短く待ち、その間の送信は通信せずに失敗させる。連続5回の失敗で
`CATALOG_CIRCUIT_COOLDOWN_MS`（既定30分）の間そのサービスを止め、開始と解除だけを
`[MOOD_SONG_API] service=itunes|deezer circuit=open|closed`として1行ずつ残す。
両方が止まっている間は候補探索（LLMの分析・安全確認を含む）と Nagi ラジオの選曲を飛ばす。
Last.fm の 403 が1日1万行超の WARN になった（#262）のと同じことを起こさないため。

構成は**用途によって非対称**である。

| policy | 機能 | 検索のタイミング |
|---|---|---|
| `required` / `preferred` | 季節の話題作（7日キャッシュ）、ポジニュース（6時間スロット） | **同期**。バッチなので体感レイテンシに影響しない |
| `deferred` | リプライ系（肯定リプライ・会話・気まぐれ） | **同期では検索しない** |
| `off` | それ以外 | 何もしない |

### リプライ側（deferred）: 知らない語はその場で認め、あとで覚える

```
リプライ生成（ローカルLLM 1回）
  └→ {reply, unknownTerms[]} を構造化出力
        reply         → 利用者へ
        unknownTerms  → affirmative_bot.research_jobs へ（語だけ。投稿本文は入らない）

botMemoryResearchWorker（非同期・同時実行1・60秒間隔）
  └→ その語で SearXNG 検索 → 要約（ローカルLLM 1回）
        → bot_memory_documents (source_type='web_research')

次に同じ語が来たリプライ
  └→ searchBotMemory(sources:['web_research']) が拾い、
     <grounding_research> として根拠に使う
```

**「何を知らなかったか」は、返信を書いたモデル自身に申告させる。** その投稿を読んだ
直後のモデルが一番よく知っているからで、判定のための追加 LLM 呼び出しも正規表現も要らない。

正規表現で「最新」「ニュース」等を拾う方式は**採ってはいけない**。実際に一度そうして
「薬屋のひとりごと見た！」のような新語だけの投稿を丸ごと取りこぼした。新語を覚えるという
目的そのものが機能しなくなる。

調べてある語が無ければ「知らないことは知らないと言う」指示だけを渡す。この指示は
`<grounding_research>` で包まない — `fitOllamaMessages` が予算超過時にそのブロックを
最優先で削るため、包むと会話が伸びたときに真っ先に消える。

bot memory は Bluesky と Nagi で共通なので、片方で覚えた語をもう片方でも使える。

- `AI_GROUNDING_PROVIDER=searxng`: 自前SearXNGを有効化（既定）
- `AI_GROUNDING_PROVIDER=off`: 外部調査を無効化
- 画像生成は指定Gemmaモデルで代替できないためGeminiルートを維持する（現在は呼び出し元なし）

### 検索クエリの書き方（実測）

SearXNG（実体は Bing）はクエリをリテラルに引く。Gemini は内部で言い換えてから
検索していたので曖昧な語でも通っていたが、同じ書き方は通用しない。

- **トピック語を先頭に、年を末尾に置く。** 年を先頭にすると「2026年カレンダー」の
  配布サイトばかりが返る（`夏アニメ 2026` ✅ / `2026年 夏ドラマ` ❌）
- 相対語（今 / 現在 / 最近 / latest）で始めない。辞書・時計ページに落ちる
- 1クエリ1トピック。語を積むと最も強い単語以外が捨てられる

`wikipedia` / `wikidata` は `results` ではなく `infobox` を返す。固有名詞の実在確認に
効くので既定エンジンに含める。日本語で使えるのは実質 Bing 単独（duckduckgo は CAPTCHA、
brave/startpage/qwant はブロック、mojeek は日本語0件）。

### `tools: [{ googleSearch: {} }]` のリテラルを残している理由

機能側のコード（`util.ts`、`conversation.ts`、`seasonalWorks.ts`、
`judgePositiveNewsBatch.ts` ほか計8ファイル）には、いまも Gemini 用の
`{ googleSearch: {} }` / `{ urlContext: {} }` が書かれている。Ollama 運用では
`stripGroundingTools` が送信前に剥がすので Google へは飛ばず、実質「この機能は
grounding を要求する」という**印**として機能している。

ベンダー中立な名前へ一斉リネームすると8ファイルに波及し、`AI_TEXT_PROVIDER=gemini`
での切り戻し経路も壊れるため、あえて現状維持としている。

## 仕組み（3層）

```
機能キー          →  ルート名        →  モデル別名        →  実モデルID
BSKY_CONVERSATION →  lite-standard   →  AI_TEXT_PROVIDER=ollama → OLLAMA_MODEL
                     └ AI_TEXT_PROVIDER=gemini → gemini-lite / standard
```

1. **モデル別名 → 実モデルID** … 実際のモデル名が書かれている唯一の場所。`MODEL_*` env で差し替え可。
2. **ルート = 別名 × ServiceTier** … `lite-flex`、`flash-standard` のような名前付きの組み合わせ。
3. **機能 → ルート** … `AI_FEATURES` の表。`AI_ROUTE_<機能キー>` env で差し替え可。

`ServiceTier` は Google の per-request なコスト/レイテンシ階層。`flex` は安いが遅い/失敗しやすい、`standard` は通常。
ルート名の `-auto` は「**`serviceTier` を送らない**（Google の既定に任せる）」を意味する。

## 変え方

### 1機能だけ変える（一番よく使う）

```bash
# 会話機能だけ品質を上げる（bsky と Nagi の両方に効く）
AI_ROUTE_BSKY_CONVERSATION=flash-standard
```

有効なルート名: `lite-flex` `lite-standard` `lite-auto` `flash-flex` `flash-standard` `flash-auto`
`ollama-chat` `ollama-embed` `ollama-translate` `ollama-bot-translate`

画像生成は**別レジストリ**なのでここには入らない（後述「画像生成のルーティング」）。
`AI_ROUTE_BSKY_IMAGE` に上のテキスト用ルート名を書いても通らない。

未知の値を入れた場合は **warn を出して既定にフォールバックする**（bot は落ちない）。起動ログの `source` 列が `env-invalid` になる。

### モデル世代を一括で上げる／下げる

```bash
# lite-* ルートを使う全機能のモデルが一斉に変わる
MODEL_GEMINI_LITE=gemini-3.0-flash-lite
MODEL_GEMINI_FLASH=gemini-3.0-flash
```

### 恒久的に変える

`aiRoutes.ts` の `AI_FEATURES` の該当行を書き換える。env は「一時的な調整」、レジストリは「既定」。

## 割り当て表

以下のlite/flash割り当てはGemini切り戻し時の表である。Ollama時は全テキスト行が
`OLLAMA_MODEL`、ServiceTierなしになる。`packages/shared-configs/test/aiRoutes.test.ts` が
Ollama既定とGemini切り戻しの両方を全機能ぶんピン留めしている。

### 共通（Bluesky botたん と Nagi の両方から呼ばれる）

**ここを変えると両方のbotに効く。** 片方だけ変えたい場合は機能キーの分割が必要。

| 機能キー | 既定ルート | 用途 |
|---|---|---|
| `COMMON_USER_DIARY` | `lite-flex` | ユーザ日記 本文（ラダーを通さず直接呼んだ場合のみ） |
| `COMMON_DIARY_ATTEMPT_EARLY` | `lite-flex` | 日記 1〜2回目 |
| `COMMON_DIARY_ATTEMPT_MID` | `lite-standard` | 日記 3〜4回目 |
| `COMMON_DIARY_ATTEMPT_LATE` | `flash-standard` | 日記 5回目以降 |

日記は本文と称号を1回の構造化レスポンスで返す。

ユーザ日記も**失敗するたびに段を上げる再試行ラダー**になっている
（`packages/bot_brain/src/ai/generateUserDiaryResilient.ts`）。1ユーザ1日1回しか機会が無く、
落とすとその日の日記が丸ごと欠測するため。平常時は EARLY の1回で終わるのでコストは変わらない。
実運用の呼び出しは必ず `requestOptions` で model/serviceTier を明示上書きするので、
`COMMON_USER_DIARY` が実際に効くのは `generateUserDiary` を直接呼んだときだけ。

待ち時間は 30s → 2m → 10m → 30m → 60m（±20%ジッタ）で、開始から3時間で打ち切る。
打ち切っても、ローカル22時を過ぎているユーザーは毎時の再スキャンが拾い直す
（Nagi は `nagi.diaries` の (subject, date)、Bluesky は `followers.last_diary_date` で二重生成を防ぐ）。

### Bluesky 全肯定botたん（bsky_bot_server のみ）

| 機能キー | 既定ルート | 用途 |
|---|---|---|
| `BSKY_AFFIRMATIVE_REPLY` | `lite-standard` | 通常AIリプライ（スコア付き） |
| `BSKY_CONVERSATION` | `lite-standard` | 会話モード（`chats.create`） |
| `BSKY_ANALYZE` | `lite-flex` | botたん分析 |
| `BSKY_FORTUNE` | `lite-flex` | 占い |
| `BSKY_BOT_DIARY` | `lite-flex` | botたん自身の日記（Leaflet/Zenn 投稿） |
| `BSKY_QUESTIONS_ANSWER` | `lite-flex` | 質問への回答 |
| `BSKY_RECOMMENDED_SONG` | `lite-flex` | おすすめソング（DJ機能） |
| `BSKY_WHIMSICAL_REPLY` | `lite-flex` | 気まぐれ投稿へのリプライ |
| `BSKY_CHEER_SUBJECT` | `lite-flex` | 応援対象かどうかの判定 |
| `BSKY_CHEER_RESULT` | `lite-flex` | 応援メッセージ |
| `BSKY_OMIKUJI` | `lite-flex` | おみくじ |
| `BSKY_ANNIVERSARY` | `lite-flex` | 記念日 |
| `BSKY_RECAP` | `lite-flex` | 1年のまとめ |
| `BSKY_ROOM_WELCOME` | `lite-flex` | お部屋招待のお出迎え |
| `COMMON_MOOD_SONG_LOCAL` | `ollama-chat` | 作品名抽出・気分タグ分類・候補の安全確認・紹介文 |
| `BSKY_IMAGE_PROMPT` | `ollama-chat` | 画像生成用に日本語の情景文を booru タグへ直す（必ずローカル） |
| `BSKY_IMAGE_INSPECT` | `ollama-chat` | 生成した絵の人体破綻（腕の左右逆・本数違いなど）を投稿前に検査する |
| `BSKY_DRAWING_REQUEST` | `ollama-chat` | お絵描き: botたんに絵を頼んでいるか・題材・描いてよい依頼かの判定（Nagi の依頼。Bluesky のお絵描きは 2026-10 に終了） |

肯定返信（`generateAffirmativeWord`）と会話（`conversation`）の実装は Nagi からも呼ばれるが、
**Nagi は必ず `requestOptions` で model/serviceTier を明示上書きする**（再試行ラダー）ので、
上の2キーが実際に効くのは Bluesky 側だけ。Nagi 側を変えるときは `NAGI_REPLY_ATTEMPT_{EARLY,MID,LATE}` を触る。

bsky の全機能は `callbacks.ts` の共通リトライ（初回+2回）に包まれているので、flex の一時失敗は自動で拾われる。

### biorhythm_server（定期ポスト生成）

| 機能キー | 既定ルート | 用途 |
|---|---|---|
| `BIORHYTHM_STATUS` | `lite-flex` | botたんの現在状況（三人称の描写文） |
| `BIORHYTHM_SPRITE_SCENE` | `ollama-chat` | Nagi の「いまのbotたん」のドット絵: mood から動作・小物・服・一緒にいる子を英文で起こす（Sleep は呼ばない） |
| `BIORHYTHM_GOOD_NIGHT` | `flash-flex` | おやすみポスト |
| `BIORHYTHM_QUESTION` | `flash-flex` | 質問生成 |
| `BIORHYTHM_WHIMSICAL_POST_PLAN` | `flash-flex` | 気まぐれ投稿: 企画フェーズ（function calling） |
| `BIORHYTHM_WHIMSICAL_POST_WRITE` | `flash-flex` | 気まぐれ投稿: 執筆フェーズ（構造化JSON） |

気まぐれ投稿は企画と執筆の2段を維持する。指定Ollamaモデルはtool calling capabilityを
公開していないため、企画フェーズのfunction declarationをJSON Schemaへ変換し、
返ったJSONを従来の`functionCalls`形へ戻す。Gemini切り戻し時は従来のfunction callingを使う。

### Nagi

| 機能キー | 既定ルート | 用途 |
|---|---|---|
| `NAGI_REPLY_ATTEMPT_EARLY` | `lite-standard` | リプライ 1〜2回目（ユーザーが待つため応答時間優先） |
| `NAGI_REPLY_ATTEMPT_MID` | `lite-standard` | リプライ 3〜4回目 |
| `NAGI_REPLY_ATTEMPT_LATE` | `flash-standard` | リプライ 5回目以降 + 会話は初回から |
| `NAGI_ANALYSIS` | `lite-standard` | 自動アクター分析 |
| `NAGI_CARD_COMMENT` | `lite-standard` | カードのbotたんコメント |
| `NAGI_DRAWING_GIFT` | `ollama-chat` | お絵描きの贈り物: 投稿者の気持ちが大きく動いているかと、贈る絵の場面 |
| `NAGI_AUTO_REACTION` | `ollama-chat` | botたん が返信・総評と同時に付ける最初の絵文字選び（ローカル固定） |
| `NAGI_EMOJI_CAPTION` | `ollama-chat` | カスタム絵文字の画像から文字と連想語を読み取る（絵文字の意味検索の材料。ローカル固定） |
| `NAGI_WELCOME` | `ollama-chat` | Nagi への初投稿で、返信のあとへ足すようこそのひと言（名前入り） |

Nagi のリプライは**失敗するたびに段を上げる再試行ラダー**になっている（`apps/nagi_bot_server/src/nagiReplyRetry.ts`）。
段の刻み方（1-2 / 3-4 / 5以降）はコード側、各段が何を使うかは上の3キーが決める。
リプライは1試行 = 1ワーカーパスの永続キュー（`nagi.bot_reply_jobs`）で、日記のようにプロセス内で待たない。
エラーの分類（どれを再試行するか）は日記と共通で `packages/shared-configs/src/config/aiRetryLadder.ts` にある。

### ニュース

| 機能キー | 既定ルート | 用途 |
|---|---|---|
| `NEWS_POSITIVE_GATE` | `lite-flex` | ポジニュース判定（構造化JSON） |
| `NEWS_POSITIVE_COMMENT` | `lite-flex` | ポジニュースのbotたんコメント |

### ローカル Ollama（ServiceTier なし）

| 機能キー | 既定ルート | 用途 |
|---|---|---|
| `OLLAMA_PREDEFINED_AFFIRMATION` | `ollama-chat` | 定型文リプライの分類/LLM選択 |
| `OLLAMA_FEATURE_INTENT` | `ollama-chat` | 投稿が呼んでいる機能（占い・日記など）の判定 |
| `OLLAMA_NEWS_PRESCREEN` | `ollama-chat` | ニュースの事前スクリーニング |
| `OLLAMA_EMBED` | `ollama-embed` | 埋め込み（投稿/ユーザ/チャンネル/ニュース） |
| `OLLAMA_TRANSLATION` | `ollama-translate` | 投稿の一般翻訳 |
| `OLLAMA_BOT_TRANSLATION` | `ollama-bot-translate` | botたん投稿のペルソナ翻訳 |
| `OLLAMA_POST_ASSIST` | `ollama-chat` | Nagi ポストおたすけ（書きかけへの声かけ） |

## モデル別名と env

| 別名 | env | 既定 |
|---|---|---|
| `gemini-lite` | `MODEL_GEMINI_LITE` | `gemini-2.5-flash-lite` |
| `gemini-flash` | `MODEL_GEMINI_FLASH` | `gemini-2.5-flash` |
| `ollama-chat` | `OLLAMA_MODEL` | `hf.co/unsloth/gemma-4-12B-it-qat-GGUF:UD-Q4_K_XL` |
| `ollama-embed` | `OLLAMA_EMBED_MODEL` | `snowflake-arctic-embed2` |
| `ollama-translate` | `OLLAMA_TRANSLATION_MODEL` | → `OLLAMA_MODEL` → 指定Gemma 4 |
| `ollama-bot-translate` | `OLLAMA_BOT_TRANSLATION_MODEL` | → `OLLAMA_MODEL` → 指定Gemma 4 |

`OLLAMA_BASE_URL` はモデルではなくエンドポイントなので、レジストリではなく各所で直接読む。
`predefinedAffirmation.ts` は `OLLAMA_MODEL` の**有無**を「Ollama が設定済みか」の判定に使い続けている点に注意（モデルの選択自体はレジストリ）。

### ローカル呼び出しの必須ルール

テキスト生成は**必ずネイティブ `/api/chat`** を使い、**`think: false` と共通の `num_ctx`
（`OLLAMA_TEXT_CONTEXT_LENGTH`、レジストリの定数）を毎回送る**。env では変えられない。

- `think` を切らないと、思考するモデルが reasoning に生成上限を使い切り、`content` が
  **空文字**のまま返る。分類のように上限が数トークンの経路は機能ごと死ぬ。
- `num_ctx` を送らないと Ollama の既定 4096 になる。`SYSTEM_INSTRUCTION` だけで約3,900
  トークンあり、grounding の調査ブロックが乗ると**応答が空になる**（実測）。
- OpenAI互換 `/v1/chat/completions` には `num_ctx` を渡す手段がない（`options` は黙って
  無視される）。値がずれた経路が1つでもあると、Ollama が runner を作り直して26Bモデルを
  5〜8秒かけてリロードし、呼び出しが交互に来るたびに繰り返す。
- 埋め込み（`/v1/embeddings`）と死活監視（`/v1/models`）は別モデル・推論なしなので `/v1` のままでよい。

## コードから使う

```ts
// 機能側: model を書かず feature キーを名乗るだけ
await generateContentWithRetry({ feature: "BSKY_FORTUNE", contents, config: { ... } });

// retry wrapperを使わない場合もprovider対応関数を使う
await generateContentForFeature("NEWS_POSITIVE_GATE", { contents, config: { ... } });

// モデル名の文字列そのものが欲しい場合（DBの model カラムに残すときなど）
model: aiModel("NAGI_ANALYSIS"),
```

**DB に model を記録するときは、必ず生成に使ったのと同じ機能キーで `aiModel()` を引くこと。**
別のキーや固定文字列を書くと、ルートを変えた瞬間に記録が嘘になる。
対象カラム: `nagiNewsApprovals.model` / `nagiNewsReviewJobs.model` / `nagiActorAnalyses.model` / `nagiCardInstances.commentModel`。

## 起動時ログ

各アプリは起動時に、自分が使う機能ぶんの解決済みテーブルを1回だけ出す。

```
[INFO][AI_ROUTE] resolved AI routing table
┌─────────┬──────────────────────────┬──────────────────┬─────────────────────────┬────────────┬───────────┐
│ (index) │ feature                  │ route            │ model                   │ tier       │ source    │
├─────────┼──────────────────────────┼──────────────────┼─────────────────────────┼────────────┼───────────┤
│ 0       │ 'BSKY_AFFIRMATIVE_REPLY' │ 'lite-flex'      │ 'gemini-2.5-flash-lite' │ 'flex'     │ 'default' │
└─────────┴──────────────────────────┴──────────────────┴─────────────────────────┴────────────┴───────────┘
```

`source` は `default`（レジストリの既定）/ `env`（`AI_ROUTE_*` で上書き）/ `env-invalid`（不正な環境変数を警告してフォールバック）/ `unknown-feature`（本番で未知の機能キーを警告して `lite-flex` へフォールバック）。

## 実装上の注意

**レジストリは module scope で `process.env` を読まない。** 各アプリの `dotenv.config()` はモジュール本体で走る＝ESM では全 import 評価の**後**なので、トップレベルで env を読むと `.env` の上書きが黙って無視される。解決は `resolveAiRoute()` の初回呼び出し時に行い、メモ化している。テストで env を書き換えたら `resetAiRouteCache()` を呼ぶこと。

未知の機能キーは呼び出し側のタイプミスを隠さないよう、開発・テスト（`NODE_ENV !== "production"`）では例外にする。本番だけはビルド不整合時の可用性を優先し、警告を出して `lite-flex` へフォールバックする。不正な `AI_ROUTE_*` 環境変数は、どの環境でも警告してその機能の既定ルートへ戻す。

同じ理由で、`positiveNewsModel` は `const` ではなく関数になっている。


---

## 画像生成のルーティング

**テキストとは別のレジストリ**（`AI_IMAGE_ROUTES` / `AI_IMAGE_FEATURES`）を使う。
同じ表に混ぜていないのは、混ぜると壊れるものが3つあるため。

1. `generateContentForProvider()` は provider を「`ollama` かそれ以外か」で二分岐している。
   画像の provider を足しても黙って Gemini 側へ落ちる
2. `AI_ROUTE_NAMES` は `AI_ROUTE_<機能キー>` env の検証テーブル。画像ルート名を混ぜると、
   テキスト機能に画像ルートを指定しても検証を通ってしまう
3. `resolveUncached()` の gemini→ollama 一括差し替えは「表にテキストしか無い」ことに依存している

| ルート名 | provider | モデルの持ち主 |
| --- | --- | --- |
| `image-local` | `local` | GPU 機のサイドカー（チェックポイントと LoRA のファイル名を持つ） |

**画像生成はローカルだけ。** Gemini の画像生成（`image-gemini`、gemini-2.5-flash-image-preview）は
費用が高すぎるので経路ごと削除した（#334）。`AI_ROUTE_BSKY_IMAGE=image-gemini` が残っていても
警告を出してローカルで描く。

| 機能キー | 既定 | 用途 |
| --- | --- | --- |
| `BSKY_IMAGE` | `image-local` | botたんがその日の印象的な出来事を1日1枚描く（おやすみポストに添える） |

絵の材料は**おやすみポスト本文＋その日の行動履歴**（`ScheduledPostCoordinator.ts` の
`todayActivityLines`）。本文だけを渡すと毎日「夜・寝室・目を閉じた botたん」になる。
おやすみポストは Sleep ステータスへの遷移で発火するので `currentMood` は必ず就寝中の描写に
なり、本文プロンプトの冒頭も「あなたはこれから就寝します」だからで、本文が寝室に寄るのは
仕様どおり。直すべきは画像側の主題の取り方なので、`SCENE_SYSTEM` にも「就寝のあいさつという
枠は主題ではない」を無条件で置いている。足す行動履歴は記録済みの事実だけで、要約のための
LLM 呼び出しはしない。

同伴者は `morpho` / `latte-chan` / `kotomi-chan`。**女の子は botたんと合わせて2人まで**で、
3人目は捨てて warn を出す（`MAX_GIRLS`）。予定表は3人同伴の日を作るが、左右2分割の領域を
3分割すると 1216x832 では1人ぶんの幅が足りずキャラが崩れる。

### Gemini へは戻さない

サイドカーが落ちたら絵を添えない。課金経路へ逃がす口はコードに無い。
以前は `AI_ROUTE_BSKY_IMAGE=image-gemini` の1行で、おやすみポスト・ひとりごと・お絵描きの
すべてが Gemini の画像生成に乗った。戻す道を残さないために削除した（#334）。

### 生成された絵の行き先

| 行き先 | 添付するか | どこで |
| --- | --- | --- |
| Bluesky の投稿 | **しない** | — |
| Nagi のおやすみポスト | する | `apps/nagi_bot_server/src/ScheduledPostFeature.ts` |
| Leaflet の日記のヘッダー | する（`coverImage`） | `packages/clients/src/LeafletDiaryService.ts` |

`bsky_bot_server` も `image` を受け取るが、**Bluesky の投稿には載せない**。
Leaflet の日記が Bluesky 側のおやすみポストの副作用として発行されているため、
その日記のヘッダー画像として使うためだけに渡している。

`pub.leaflet` の `coverImage` は **1,000,000 バイト上限**の blob。
サイドカーに上限を渡して、品質を落としながら収めさせている（実測 229KB 程度）。

---

## Gemini ハイブリッド（#334）

**ほぼすべてをローカルで生成し、返信キューが超混雑したときだけ、その返信を Gemini で書く。**
対象はいま **Nagi の返信だけ**（Bluesky の返信は対象外）。実装は
`packages/shared-configs/src/config/aiHybrid.ts`（設定と判定）と
`apps/nagi_bot_server/src/nagiAiHybrid.ts`（DB を読む側）。

### 絶対条件

- **Gemini はテキスト生成だけ。画像生成には使わない。** 画像生成のためのテキスト処理
  （`BSKY_IMAGE_PROMPT`・`BSKY_IMAGE_INSPECT`・`BSKY_DRAWING_REQUEST`・`NAGI_DRAWING_GIFT`・
  `BIORHYTHM_SPRITE_SCENE`・`NAGI_EMOJI_CAPTION`）も、許可リストに書くと設定ミスとして off に倒れる。
- **規約の改定前は外へ送らない。** `AI_HYBRID_REQUIRED_TERMS_VERSION`（コードの定数）が `null` の間は、
  `AI_HYBRID=auto|on` でも observe として動く。環境変数だけでは有効にできない。規約を改定して
  `NAGI_TERMS_VERSION` を上げる PR で、この定数へ同じ版を書く。送るのは、その版以降に同意した人の返信だけ。
- **常にローカル**：18歳未満（Nagi の申告、または Bluesky の `is_u18`）、年齢未確認（未申告）、
  非公開投稿（こっそり、ルートがこっそりのスレッド、AppView にしか無い投稿、3行日記など Nagi の投稿以外、
  まだ取り込まれていない投稿）。年齢未確認は、規約の改定まで安全側に倒してローカル。
- Grounding に Gemini は使わない。Gemini へ回すときも、その場調べの材料は自前の Grounding
  （SearXNG とリンクの本文）で指示側へ入れ、Google Search / URL Context のツールは送らない。
  ユーザ投稿がプロンプトのいちばん後ろに来る並びも変わらない。添付画像は投稿の一部として送る。

### 判定

混雑は「自分以外の未処理が `AI_HYBRID_QUEUE_THRESHOLD` 件**超**」または「処理できる状態に
なってから `AI_HYBRID_WAIT_SECONDS` 秒**超**」。返信ワーカーが1件を掴んだ時点で測る。

| モード | 混雑時 | 外部送信 |
|---|---|---|
| `off` | 何もしない | しない |
| `observe`（既定） | `nagi.ai_hybrid_events` に「送るはずだった」ことと理由・送れない理由を記録 | しない |
| `auto` | 送れる返信は Gemini で書く | する（規約の改定後だけ） |
| `on` | 混雑に関係なく、送れる返信は Gemini で書く | する（規約の改定後だけ） |

- 1日（直近24時間）の上限 `AI_HYBRID_DAILY_LIMIT` を超えたらローカルで続ける（定型文には落とさない）。
  数えるのは送った回数（失敗も含む）。台帳は `nagi.ai_hybrid_events` の `outcome in ('gemini','gemini_failed')`。
- Gemini が失敗したら**再試行せず**、その返信をすぐローカルで作り直す。連続で
  `AI_HYBRID_FAILURE_LIMIT` 回失敗したら `AI_HYBRID_COOLDOWN_SECONDS` 秒は回さない。
- 判定そのものが落ちてもローカルで続ける。

### 環境変数

**どれか1つでも不正な値なら、ハイブリッド全体を off に倒す**（起動時に `[WARN][AI_HYBRID]`）。

| 変数 | 既定 | 意味 |
|---|---|---|
| `AI_HYBRID` | `observe` | `off` / `observe` / `auto` / `on` |
| `AI_HYBRID_FEATURES` | `NAGI_REPLY` | 対象（許可リスト） |
| `AI_HYBRID_QUEUE_THRESHOLD` | `10` | キューの長さの閾値 |
| `AI_HYBRID_WAIT_SECONDS` | `120` | 待ちの閾値（秒） |
| `AI_HYBRID_DAILY_LIMIT` | `130` | Gemini へ送る回数の上限（直近24時間） |
| `AI_HYBRID_ROUTE` | `35-lite-standard` | 回す先（Gemini のテキストルート） |
| `AI_HYBRID_FAILURE_LIMIT` | `5` | 連続失敗でこの回数に達したら止める |
| `AI_HYBRID_COOLDOWN_SECONDS` | `600` | 止める時間 |
| `AI_HYBRID_GEMINI_TIMEOUT_SECONDS` | `20` | Gemini 1回の待ち時間の上限 |

### 観察期間の集計

```sql
-- 日ごとに、送るはずだった件数と理由、送れない理由
select date_trunc('day', created_at) as day, outcome, reasons, blockers, count(*)
from nagi.ai_hybrid_events
group by 1, 2, 3, 4 order by 1, 2;
```

`blockers` が空の `observed` が、auto にしたとき実際に Gemini へ送る件数の見込み。
返信の総数は `nagi.bot_reply_jobs` から数える。行は30日で消える。
