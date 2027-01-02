# AI Agent Rules for bsky-affirmative-bot

## Database timestamp parameters

Drizzle の `sql` テンプレートへ JavaScript の `Date` を直接補間してはいけない。
Drizzle 管理下の timestamp 列に結び付かない raw パラメータは、postgres.js へ
`Date` のまま渡り、クエリ送信時に次の例外を起こす。

```text
TypeError [ERR_INVALID_ARG_TYPE]: The "string" argument must be of type string ...
Received an instance of Date
```

### 禁止例

```ts
sql`dismissal.expires_at > ${now}`;
sql`${now} < scheduled_end_at`;
sql`${sql.param(now)} < scheduled_end_at`;
```

`sql.param(date)` だけでは timestamp 列のエンコーダが付かないため、安全策にはならない。
raw SQL の相関サブクエリ内でも同じ規則を適用すること。

### Drizzle 管理下の列

timestamp 列と値を `eq`、`gt`、`gte`、`lt`、`lte` などの型付き演算子で比較する。
相関サブクエリは `notExists`、`and`、`alias` と型付き列を組み合わせる。

```ts
gt(dismissal.expiresAt, now);
lt(job.expiresAt, now);
```

これにより、列のエンコーダが `Date` をPostgreSQL用の文字列へ変換する。

### ORM定義のない外部テーブル

やむを得ずraw SQLを使う場合は、ISO 8601文字列へ変換し、PostgreSQL側の型を
明示する。

```ts
const currentTime = now.toISOString();
sql`${currentTime}::timestamptz < scheduled_end_at`;
```

### レビューとテスト

- 日時を含むraw `sql`を追加・変更したら、`${date}`や`${now}`の直接補間がないか確認する。
- `.toSQL()`でSQL文字列だけを確認しても、この不具合は検出できない。`params`に
  `Date`インスタンスが残っていないことも検証する。
- 可能な限り、Drizzleとpostgres.jsの実ドライバ境界を通るテストを追加する。
- raw SQLが必要な場合は、ISO文字列への変換と明示キャストをテスト対象にする。

## Ollama の num_ctx

**Ollama へのリクエストに `options.num_ctx` を入れてはいけない。**
サーバ側の `OLLAMA_CONTEXT_LENGTH`（LLM 機の
`/etc/systemd/system/ollama.service.d/override.conf`）が唯一の源で、
送らないクライアントは全員そこに乗る。

Ollama は num_ctx が違うと**同じモデルでも runner を作り直す**。11GB の 26B が
丸ごと読み直され、同じ Ollama を共用している別アプリまで巻き込む。

### 禁止例

```ts
options: { num_ctx: ollamaTextContextLength(), num_predict: 1024 }
options: { num_ctx: 16384, temperature: 0 }
```

2026-09-02 の実測では、32768 と 4096 が交互に来て `load_tensors` が **1時間に114回**。
I/O を食い切り（`%iowait` 36% に対し `%user` 17%）、同居している ARDY の生成が
17秒 → 129秒 → 300秒超（タイムアウト）と崩れた。

### 正しい形

```ts
options: { num_predict: numPredict, temperature }
```

`num_predict` は**必ず送る**。省くと Ollama 既定の `-1`（＝残りコンテキストまで）になり、
プロンプトが num_ctx を埋めた瞬間に生成余地が数トークンになる。エラーにはならず、
リプライが空文字や表示名だけになって投稿される。

`temperature` も**必ず送る**。以前は呼び出し側が指定したときだけ載せていたので、
リプライ生成だけが Modelfile 側の既定（gemma 系は 0.8〜1.0）で走っていた。いちばん
事実の読み取りが要る経路が、いちばん揺れる設定になっていたということ。既定値は
`ollamaDefaultTemperature()`（`ollamaBudget.ts`、既定 0.6 / env `OLLAMA_TEMPERATURE`）が
持ち、`generateOllamaContent` が未指定なら載せる。0 にはしないこと — ペルソナの
言い回しが毎回同じになる。

### ollamaTextContextLength() の役割

この関数は**送る値ではなく、プロンプト予算の計算がサーバ既定をミラーするためのもの**。
Ollama は num_predict を考慮せずプロンプトを num_ctx まで詰めるので、出力枠は
`ollamaBudget.ts` が先に取り置く。そのために「サーバがいくつで動いているか」だけは
知っている必要がある。

VRAM が足りなくなったら、**まず systemd の `OLLAMA_CONTEXT_LENGTH` を下げ、それから**
`OLLAMA_TEXT_CONTEXT_LENGTH` を同じ値へ合わせる。順序を逆にすると予算計算だけが
小さくなり、プロンプトが無駄に切り詰められる。
ズレは `biorhythm_server` の健康監視が `/api/ps` の `context_length` と突き合わせて
`[WARN][OLLAMA_CTX]` を出す。

## 画像の実効解像度

**モデルへ送る画像は `prepareModelImages`（`packages/bot_brain/src/ai/imagePreprocess.ts`）を
必ず通すこと。** 生の blob を base64 にして `inlineData` へ入れる新しい経路を足してはいけない。

gemma4 の視覚エンコーダは**実効896px相当で頭打ち**になる。2026-09-06 の実測
（`/api/chat` の `prompt_eval_count` 差分）:

| 入力 | 画像トークン | 小さい文字の読み取り |
|---|---|---|
| 512x794 | 244 | 「全肖定」「A+Pまたは一枚」 |
| 896x1389 | 317 | 「レヤー」「A+Proto京校」 |
| 2000x3100（原寸） | 317 | 「botだん」「A+Photo商店」 |

つまり PDS の原寸 blob（実測 2.5MB）を送っても、モデルが見る情報量は 896px と変わらない。
**縮小は純粋な軽量化であって、詳細の回復にはならない。** 詳細を戻す唯一のレバーはタイル分割で、
「全体1枚 303tok」で誤読していた画像内の文字が「全体+2x3タイル 1,947tok」でほぼ正確になった。
タイルは既定で有効（`AI_IMAGE_TILES`、既定4枚・`0` で無効）。追加コストは実測 0.3 秒未満
（画像整形 104→119ms、生成 1,456〜1,553→1,555〜1,853ms、プロンプト 6,857→7,948 トークン）。

`@napi-rs/canvas` の `loadImage` は**壊れた入力で reject せず永久に固まる**
（`Buffer.from([1,2,3])` で再現）うえ、**途中で切れた PNG・JPEG・WebP、正常な HEIC、巨大な寸法の画像では
プロセスごと落ちる**（SIGSEGV / abort、#343）。try/catch でもタイムアウトでも防げない。
画像を開くときは `decodeImageSafely`（`imagePreprocess.ts`）を通すこと。デコード前に
`inspectImageStructure`（`imageStructure.ts`）がファイルの終わりまでの構造を確かめている。
自前で `loadImage` を呼ぶとここを踏む。落ちうる入力を試すときは必ず子プロセスで
（`test/imageDecodeChild.ts` を参照）。

画像の並びは「全体 → そのタイル」を守ること。`fitOllamaMessages` は画像を**後ろから**落とすので、
この順序であれば予算が苦しいときに細部から捨てられ、全体像が最後まで残る。

## プロンプトの並び順

**ユーザの投稿はプロンプトのいちばん後ろに置く。**

`prepareOllamaGrounding` の `<grounding_research>` と `formatBotContext` の bot 状況
（直近24時間の行動履歴で最悪4000字）は、どちらも contents の末尾へ積まれる。プロンプトを
1本の文字列で組み立てると、今回のユーザ投稿の**後ろ**に数千字が続く形になる。26B の
量子化モデルはそこで主体や時制を取り違える。

2026-09-05 の実例:

- 「**子供のやってる**ポケモンのぞいたら…名前つけてて草」→「**すいばり**、センスが最高すぎるよ」（行為者のすり替え）
- 「EO5-5**終わらせたら**、感想をまとめないとな」→「**クリアおめでとう**！」（未完了を完了として祝った）

そのため肯定リプライは contents を `[指示ブロック, ユーザ投稿, 画像…]` に分け、
`groundingAnchor: 'first'` で調査ブロックを指示側へ寄せている（`ScoredPromptParts`）。
プロンプトへ材料を足すときは**指示側**へ入れること。ユーザ投稿より後ろに置いてよいのは
画像パートだけ（画像は投稿の一部）。

会話モードも同じ（#466、[docs/conversation-context.md](docs/conversation-context.md)）。今回のメッセージは
`prepareOllamaGrounding` の**後**に足す。後ろに置いてよいのは、予定の結果を聞く1行（`followUp`）だけ。いま返信しているスレッドは共有履歴（`history`）へ混ぜず `threadHistory` で渡し、
重複の除去と並べ方は `conversationThread.ts` に任せる。混ぜると、別の会話の数字で答える。

実際に何がどの順で送られたかは `AI_PROMPT_DUMP_DIR` を設定すると JSON で確認できる。

### レビューとテスト

- Ollama を叩くコードを追加・変更したら、`options` に `num_ctx` が無いことを確認する。
- `options` に `temperature` が載ることも確認する（`num_ctx` と違い、こちらは必須）。
- 評価スクリプト（`scripts/evaluateLocalModels.mts` など）も対象。ここが本番と違う
  num_ctx を送ると、評価を回すだけでリロード地獄を起こす。
- リクエスト本体を組み立てるコードにはテストを添え、`num_ctx` を含めないことを検証する。
- OpenAI 互換 `/v1/chat/completions` は `options` を黙って捨てるので自動的にサーバ既定へ
  乗る。ネイティブ `/api/chat` を使うのは `think: false` を送るためであって、
  num_ctx を送るためではない。

## 生成文の URL とリンク

**投稿する生成文は `assertSourcedUrls`（`packages/bot_brain/src/ai/urlGuard.ts`）を通すこと。**
プロンプトへ入れた材料を `createUrlAllowance({ materials, origins })` に渡し、材料に無い URL が
本文にあれば `UnsourcedUrlError` を投げて再生成へ回す。

モデルは指示に無い URL を「ありそうな形」で作る。2026-10-06 のおやすみポストでは、表示名
「📛 Transgender Mahou Shoujo」が `https://x.com/TransgenderMahouShoujo` に化け、X アカウントを
持たない人のリンクが Bluesky と Nagi に公開された。プロンプトで禁じても 0 にはならない。

投稿時の facet は `sanitizeBotPostFacets`（shared-configs）で絞っている。Bluesky の `post.ts` と
Nagi の `detectNagiFacets` の両方がこれを通る。

- リンクは本文に `https://` から書かれたものだけ。スキーム無しのドメイン（名前に使ったハンドル
  `xxx.bsky.social`、表示名の `admin.education` など）はリンクにしない。
  例外は、コードが組み立てた自前サービスへのリンク（定期ポストの「🌐 English」「…もっと見る」から
  Nagi の同じ投稿へ張るもの、`buildNagiLinkedPost`）だけで、`post()` の `linkFacets` でサニタイズの
  後に足す。リンク先は投稿結果の AT URI から作る。生成文から取り出した URL をここへ渡さないこと。
- URL の直後の日本語と句読点はリンクに含めない。
- メンションは返信相手の DID だけ残す。生成文が写した第三者の `@ハンドル` で通知を飛ばさない。

### レビューとテスト

- 公開テキストを生成する経路を足したら、`assertSourcedUrls` を通しているか確認する。
  `origins` は自前サービスの固定 URL に限る。
- `createUrlAllowance` の材料にモデル自身の出力（2段生成の1段目など）を入れない。
  捏造した URL が出典扱いになる。

## つらい話への返信（配慮ルールとガード）

**利用者の言葉を受けて返す経路は、`careTopicRules`（`packages/bot_brain/src/ai/careRules.ts`）を
プロンプトに入れ、生成結果を `withCareGuard`（`careGuard.ts`）に通すこと。**

2026-12-21、体の痛みが治らないという話に、会話モードが「早く楽になっちゃえばいいのに」と返した。
主語が無いので、死を願う言い方に読める。配慮ルールは全肯定モードにだけ入っていて、
同じ話でも、botたんへの返信として続けた途端に効かなくなっていた（#365）。

- ルールの正本は `careRules.ts` の1か所。経路ごとの違いは `CareRoute` の差分として足し、文面をコピーしない。
- ルールも書き直しの指示も**指示側**（ユーザ投稿より前）へ入れる。
- ガードは「つらい文脈 × 危険な言い方」の両方に当たったときだけ、1回だけ書き直させ、残れば定型文にする。
  例外を投げて呼び出し側の再試行へ回さない。
- ガードのログ（`[WARN][CARE_GUARD]`）に本文と DID を出さない。

### 死・喪失・強い悪態と、笑いの返信（#464）

2027-01-02、ペットの死を皮肉と強い悪態で書いたフランス語の投稿に、「MDR !」（笑）だけで返した。

- 日英以外も含む死・喪失・強い悪態の語と、笑いの表現は `replyCareContext.ts` に置く。**返信の経路だけ**で使い、
  `CARE_CONTEXT` や `isPainfulText` へ移さない（日記・総評の材料と文面が変わる）。
- 笑いの返信は `findLaughRisks` が止める。死・喪失・悪態・つらい話には笑いを一切入れず、ほかの投稿にも、
  本人が笑っていなければ笑いだけでは返さない。💀 は本人が笑っている根拠にしない。
- **AI を使わない定型文の返信も対象。** 候補は `templatesForPost`（`predefinedAffirmation.ts`）が絞る。死・喪失・
  強い悪態には `CARE_FALLBACK_REPLIES_*` だけ、「LOL!」のような文は本人が笑っているときだけにする。
  定型文を選ぶ経路を足すときもここを通す。
- 語を足すときは、当たる例と、慣用句・喜びの悪態（`mort de rire`、`笑死我了`、`FUCK YES`）の当たらない例を
  `careMultilingual.test.ts` へ足す。

### 投稿を材料に、本人のことを書く経路

総評・記念日・日記のように、返事ではなく本人のことを**書く**経路は、短い版の `careNarrativeRules` を
プロンプトに入れ、`withNarrativeCareGuard` に通す（#366）。

- 触れない・美談にしない・回復を約束しない、が中身。経路だけの決まりは `own` に1〜3行で渡す。
- ガードの文脈は**出力の同じ文か隣の文**で見る。長い材料全体を文脈にすると、ほぼ全員が常に
  「つらい文脈」になる。残ったときは定型文にせず、当たった文だけを除く。
- 本文に残ると困る話は、書かないよう指示するだけでなく、**渡す前にコードで外す**（総評・お部屋・ラジオ・
  おやすみ）。外しただけだと、つらい時期を「穏やかだった」と書くので、外したことを1行で伝える（`careOmittedRule`）。
- 分析と名刺は、本人が公言していても健康情報を書かない（`containsHealthInfo`。2026-12 オーナー決定）。
- 日記は、つらい日（投稿の言葉か、気分の採点が -3 以下）だけカオス要素を外し、ガードを既存の再試行に乗せる。
  判定はコードで行い、モデルに申告させない。頻度は `diary_care_day` のログで見る。DID と同じ行に出さないこと。
- 応援は、つらい話の告白そのものが主題なら拡散しない。つらい題材の**作品**は拡散する。
- 機能キーごとの要否と理由は `packages/shared-configs/src/config/careClassification.ts`。
  キーを足したら必ずここにも書く（書かないと型検査で落ちる）。
- 定型文（`affirmativeword_negative*.json`）に「必ずよくなる」「きっと大丈夫」のような約束を足さない。

### 人の言葉を材料に、botたん自身のことを書く経路

気まぐれポストと状況文は、フォロワーの返信を botたん自身の行動や話題として書く。つらい話を渡すと、
それが「きょうのわたし」として全員に公開される（#372）。

- 材料は**渡す前にコードで外す**。未読返信は `loadUnreadRepliesForPrompt`（`apps/biorhythm_server/src/unreadReplies.ts`）
  で読み、`MemoryService.getUnreadReplies` を直に呼ばない。記憶の候補は `selectBotMemoryTopics` が順位づけの前に外す。
- 判定は広めの `isPainfulMaterial`。この2つの経路だけで使う。ほかの経路で要る語が見つかっても、
  ここの語を `isPainfulText` へ移さない（日記や総評の文面まで変わる）。
- プロンプトの決まりは全員向けの `carePublicRules`。`careNarrativeRules` は「静かに一言なら触れてよい」なので使わない。
- 書き直しは返信と記憶を外して企画からやり直す。必須 URL の補完と投稿履歴の保存は、ガードの後に行う。
- 企画の中身（返信の言い換え）をログに出さない。出すのは件数だけ。

### レビューとテスト

- 生成経路を足すと `careRouteInventory.test.ts` が落ちる。配慮が要るかを考えて分類すること。
  既に載っているファイルへ同じ機能キーで関数を足した場合は検出できないので、レビューで見る。
- 検出パターンを足すときは、当たる例と当たってはいけない例の両方を `careGuard.test.ts` へ足す。
  例文は合成し、利用者の投稿を写さない。
- ルールの文面を変えたら、返信は `pnpm care:evaluate`、語る経路と気まぐれポスト・状況文は `pnpm care:evaluate:narratives` で
  変更前後を比べる（開発機の Ollama。CI では回さない）。

## アクティビティ解析の ON/OFF（#407）

**本人の投稿から日記・感情スコア・年表・ふりかえり・関心テーマを作る経路、その結果を出す経路は、
`packages/database/src/activityAnalysis.ts` の判定を通すこと**（[docs/activity-analysis.md](docs/activity-analysis.md)）。
正本は `nagi.activity_analysis_pauses`（止めていた期間）。

- 投稿を材料にするときは `outsideActivityAnalysisPauses` で、止めていた期間の投稿を外す。再開した後も材料にしない。
- ワーカーの選び出しは `activityAnalysisActiveNow` で、いま止めている人を外す。結果の行は消さない（再開したら戻る）。
- 表示（称号・関心タグ・おすすめ理由・ふりかえり）は止めているあいだ出さない。
- Bluesky の日記（`is_diary`）は止めない。面の決め方は `decideDiarySurface` の1か所。
- 記録を消すのは退会（`deleteAccountData`）のときだけ。途中削除の口を足さない。
- 非公開データと設定を本人の space へ移した人は、space の停止期間が正本で、表は同期コピー（#421、下の「設定の Spaces 同期」）。

## botたんの自動機能の ON/OFF（#405）

**プレゼントお絵描き・おたすけ（絵文字の候補を含む）・自動リアクション・ラジオ・Space の開催中の印・動画選出を
新しい経路から動かすときは、`packages/database/src/botFeatureSwitches.ts` の判定を通すこと**
（[docs/bot-feature-switches.md](docs/bot-feature-switches.md)）。正本は `affirmative_bot.feature_opt_outs`
（行があれば止めている）。既定は全部 ON。

- 贈り物は「積む前・判定の前・投稿の直前」の3か所で見る。待っている間や描いている間に止めた人にも贈らない。
  依頼のお絵描きは止めない。
- 自動リアクションは `reactAfterBotPost` の1か所で見る（ようこそ・ゼンカツ総評後も同じ）。別の入口を足さない。
- 動画選出は DID 単位で Nagi・Bluesky の両方に効く。候補の SQL は bot-tan-youtuber にある（表名と値を変えるなら両方）。
- 退会（`deleteAccountData`）では Nagi だけの機能の行を消し、動画選出は残す。

### 設定の Spaces 同期（#421）

非公開データと設定を本人の space へ移した人（`nagi.private_spaces.settings_moved_at` がある人）は、
`com.suibari.nagi.private.featureSwitch`（1スイッチ1レコード）と `com.suibari.nagi.private.activityAnalysisPause`
（1期間1レコード）が正本で、`feature_opt_outs`・`activity_analysis_pauses` は同期コピー。bot 側の判定は今までどおり表を見る
（[docs/atproto-spaces-migration.md](docs/atproto-spaces-migration.md) 2.5）。

- 取り込み（`privateSpace/settings.ts`）は表を丸ごと置き換えない。切り替わったスイッチだけを `services/featureSwitches.ts` の
  書き込みに通す（名刺を隠す・作り直す、引き継ぎを取り消すなどの後始末を二重にも漏れにもしない）。スイッチの書き込みを足すときもここを通す。
- 設定を移し終えていない人（`settings_moved_at` が null）の space の設定は読まない。読むと AppView で止めている機能が ON に戻る。
- 停止期間は重なり・隣り合いをまとめ、100期間を超えたら古い側から1つに束ねる。黙って落とさない（止めていた期間の投稿が材料に戻る）。
- 移した人からの ON は 409、OFF は受け付けて `pending_feature_offs` に残し、space に新しい記録が入るまで止めた状態を優先する。
- 名刺の候補・解析結果などサーバーが作るものは space へ移さない。

## おるすばんbotたん（#423）

**ホームの要約の材料と表示は、ホームTLと同じ可視性（`timelineQuery`）を通すこと**（[docs/home-digest.md](docs/home-digest.md)）。
材料は `selectHomeDigestCandidates`、表示は `hydrateHomeDigestPosts`（`queries/timeline.ts`）。条件をコピーして別に持たない。

- 上限は最大5個・別枠は最大2個（2026-12-24 オーナー決定、`HOME_DIGEST_LIMITS`）。リアクション数を材料にしない。
- 範囲は最後に見た（ホームTLを開いた・「わかった」）ところから今まで全部。時間で区切らない。見た位置を進めるのは `recordHomeView` と ack だけ。
- 対象は直近1ヶ月に投稿・リアクションをした（`nagiRecentlyActive`）か、ホームを開いた（`home_digest_states.seen_at`）人（2026-12-24 オーナー決定、`listHomeDigestViewers`）。期間は `nagiActivityCutoff` を使い、別に持たない。
- Push は既定 OFF（未設定は送らない。2026-12-24 オーナー決定）。選んだ人にも、前の Push の後にホームを見ていなければ送らない（無視されたら続けて送らない）。
- 作者が解析を止めていた期間の投稿は材料にしない。いま止めている作者の画像はモデルに見せない。
- 重い開示のグループは本文を返さない。Push の文面に投稿の中身・名前・件数を載せない。
- 機能名は「おるすばんbotたん」（UI の文言）。コードの識別子・Lexicon の ID・設定のキーは `homeDigest` にそろえる。

## 季節イベントの公開前プレビュー

**運営者の公開前プレビューは `apps/nagi_appview/src/services/seasonPreview.ts` の判定を通すこと**
（[docs/seasonal-preview.md](docs/seasonal-preview.md)）。運営者は `NAGI_SEASON_PREVIEW_DIDS`（未設定なら無効）。

- 新しいイベントは `SEASON_PREVIEW_EVENTS` に公開時刻とプレビューする年を足す。イベントごとの if を各所に書かない。
- プレビューでは一切書かない（結果・draw の行、シェア、既読、PDS のレコード）。応答は `private, no-store` と `preview: true`。
- LLM の仮生成はふりかえりの総評・流行語大賞だけで、nagi_bot_server のメモリにだけ置く（`wrappedPreviewCache.ts`）。
  開くたび・ポーリングのたびに作り直さず、失敗も覚えて `refresh=1` まで書き直さない。生成は本番の関数を共有する。
- 公開後・運営者以外・ゲストは `preview` を無視し、通常の経路と同じ応答にする。
- プレビューのデータは本番の読み取り・集計の関数を共有して作る（ふりかえりは `packages/database/src/wrappedMaterial.ts`）。

## 季節イベントの参照年（#462）

**「いまどの年の回か」を `getUTCFullYear()` などの暦年で直に求めない。** 12月に開いて年明けまで見せるイベント
（アドカレ・ふりかえり）は、1月のうち前年を指す。`packages/shared-configs/src/seasonalEvents.ts` の
`decemberEventYear` を使う。ずれると、年が明けた瞬間に既読が空に見え、演出が再発し、保存も拒否される。

- 定義はクライアント（nagi_client の `src/lib/advent/advent.ts`・`src/lib/seasonal/calendar.ts`）と同じにする。仕様は SEASON 系。
- イベントを足す・期間を変えるときは、次の2つの境界表に行か列を足す。12/31・1/1・表示の最終日と翌日・1/31・2/1 を並べ、
  期待値は仕様から書き写す（サーバーの関数で作ると、ずれても気づけない）。
  - 参照年：`packages/shared-configs/test/seasonalEvents.test.ts`
  - API がクライアントの送る年を受けるか：`apps/nagi_appview/test/seasonalYearBoundary.test.ts`
- 参照年で動くワーカーは、終わりの時刻を別に持つ（1月も前年を指すので、止めないと前年の処理が走り続ける）。

## 初凪のおみくじの紙（#439）

**本人の repo の `com.suibari.nagi.omikuji` に載る紙の写し（title / items / comment*）を、表示にも照合にも使わない。**
正本は AppView の `omikuji_draws`（[docs/hatsunagi-omikuji-records.md](docs/hatsunagi-omikuji-records.md)）。

- `validateRecord` で写しの形を理由に false を返さない。照合が削除として流し、本人が紐から落ちて結び直せなくなる。
- 結んでいない紙を公開レコードに置く経路を足さない。
- ゲストの紙は端末にだけ置く。DB に保存しない・紐に並べない（同じ文書の「ゲスト」）。

## 名刺の公開（#406）

**名刺（`nagi.actor_analyses`）を変えるのは、本人が候補を「これにする」で選んだときだけ。**
自動の分析・作り直しは候補（`nagi.actor_card_candidates`）へ `saveBusinessCardCandidate` で書く
（`packages/database/src/businessCard.ts`、[docs/business-card.md](docs/business-card.md)）。

- `actor_analyses` へ直に insert / update する経路を足さない。黙って差し替える口（旧 `--silent`）も作らない。
- `actor_analyses` を読んで外へ出す経路（プロフィール・ホバー・ひとこと・人物検索の埋め込みなど）は
  `publishedBusinessCard()` を条件に入れる。非表示にした名刺・止めている人の名刺を出さないため。
- 名刺の ON/OFF は `setBusinessCardEnabled` を通す（`setBotFeatureEnabled` を直に呼ぶと、今の名刺が隠れない）。
- 候補の通知（`cardCandidate`）に Push を付けない。通知設定は名刺（`analysis`）に従う。

## 定期ワーカーの回し方

**`setInterval` で tick を直に回してはいけない。**
`@bsky-affirmative-bot/bot-runtime` の `startWorkerLoop`（`packages/bot-runtime/src/workerLoop.ts`）を使う。
Nagi 以外のサーバ（biorhythm_server など）のワーカーも同じ。

`setInterval` は前回の完了を待たない。1件ずつ掴むキューワーカーをこれで回すと、
ジョブが溜まっているとき「1回の処理時間 ÷ 間隔」本が同時に走る。総評生成は実測3.2秒
なので、1秒間隔なら再起動後のバックログを**4本並列**で処理し、そのぶん Ollama を殴る。
間隔を詰めるほど並列数が増える、という逆向きの効き方をする。

掴み取りのリース（`state` / `lease_expires_at`）はこれを防げない。あれはプロセスを
またぐ重複を止めるもので、同一プロセス内で重なった tick は**別の行を掴んで進む**だけ。

### 禁止例

```ts
setInterval(() => { void run().catch(console.error); }, WORKER_INTERVAL_MS);
```

### 正しい形

```ts
startWorkerLoop({ name: "ZENKATSU", intervalMs: WORKER_INTERVAL_MS, tick: run });
```

`name` は `[ERROR][<name>]` として出るログの識別子。起動直後に一度回すなら
`immediate: true`（ガード込みで走る）。戻り値の timer は必要なら `.unref()` する。

### 間隔の決め方

**その経路でユーザーが待っているのかを先に確かめる。** 待っている処理には、たいてい
コミット直後に叩く即時起動の口がある（総評なら AppView → `POST /zenkatsu/run`）。
そちらがあるなら、定期ワーカーが担うのは回収だけ ——
通知のHTTPが落ちたとき・リースが切れたとき・失敗のバックオフ待ち —— なので、
間隔は体感の待ち時間に乗らない。秒単位まで詰めても**速くならず、並列だけが増える**。

即時起動の口には in-flight ガードをかけないこと。ユーザーのペースでしか来ないので
並列は暴れず、ここで弾くと待っている本人の結果が次の tick まで遅れる。

### レビューとテスト

- ワーカーを追加・変更したら、`setInterval` を直に書いていないか確認する。
  既存の手書きガード（`if (processing) return`）も見つけたら `startWorkerLoop` へ寄せる。
- 間隔を縮める変更は、その経路に即時起動の口が無いことを確認してから出す。
  あるなら縮めても速くならない。
- 間隔を縮めるときは「1回の処理時間 ÷ 間隔」を並列数として見積もる。LLM を呼ぶ
  ワーカーなら、その本数がそのまま Ollama への同時リクエストになる。
- `setTimeout` チェーンで次を予約する形（`NagiThemeWorker`）は元から重ならないので対象外。

## Bluesky の自動返信の上限（#454）

**頼まれていない全肯定の返信は `createAutoReplyPost`（`apps/bsky_bot_server/src/bsky/autoReply.ts`）で投稿し、
5件/分（`BSKY_AUTO_REPLY_PER_MINUTE`）を超えないこと。** 1分間の返信数が多いことが 2026-12-26 の凍結の原因だった。

- 対象は `NormalReply` だけ。botたん宛メンションを含む投稿への返信と、会話・占いなど相手が待っている返信には
  上限をかけない（2026-12-30 オーナー決定）。Nagi は対象外。
- 投稿の呼び出しを足すと `replyRouteInventory.test.ts` が落ちる。対象かどうかを考えて分類すること。
- 待ちが10分（`BSKY_AUTO_REPLY_MAX_WAIT_SECONDS`）を超えたら `ReplyExpiredError` で捨てる。再試行や定型文への
  切り替えをせず、返信済みとしても記録しない。
- 投稿は必ず `post()`（`bsky/post.ts`）を通す。1分ごとの実績（`[INFO][REPLY_RATE]`）をここで数えている。
  このログに本文・DID を出さない。
- 列はメモリだけにある。再起動すると待っていた返信は出ず、直後の1分は上限を超えることがある。

## Nagi AppView への取り込み経路

**botたんが PDS へ書く Nagi の投稿は `publishNagiPost`（`apps/nagi_bot_server/src/nagiPost.ts`）、
ニュースは `publishNews` を通すこと。** どちらも書き込み直後に `ensureNagiBotRecordIndexed` で
AppView の `/internal/bot-records/ensure` を呼び、Jetstream を待たずに反映する。
createRecord / putRecord を直に呼ぶ新しい経路を足すときは、同じ呼び出しを添えること。

Jetstream は「接続は生きているのに数十分遅れて配る」ことがある。2026-10-01 は
jetstream2.us-east が約52分遅れたまま接続を保ち、切り替えも degraded も起きず、
bot の返信が52分表示されなかった。イベントの `time_us` は配信側が送出時に付けるので、
このときも受信時刻との差は0で、遅延の物差しにならない。

そのため AppView は、取り込み依頼を受けた bot の書き込みを目印に（`ingest/jetstreamLag.ts`）、
`NAGI_JETSTREAM_STALL_SECONDS`（既定300秒）を過ぎても Jetstream から届かなければ
接続先を切り替え、PDS 直読みの短周期巡回（degraded）へ移る。bot の書き込みが即時反映の
経路を通らないと、この検知も効かなくなる。

切り替えの判定は `ingest/jetstreamStall.ts`。届かないまま全候補を一巡したら切り替え間隔を
倍々に伸ばし（上限30分）、bot の書き込みが1件でも届いたら元に戻す（#398）。目印はメモリに
しか無いので、再起動後に bot の書き込みの到着を確かめるまでは、ヘルスの「AppView 配送遅延」を
unknown にする（degraded には入れない）。

Jetstream のイベント時刻は進んでいる（commit・`#identity`・`#account` の全イベントの time_us の
最大＝カーソルが、最後に進んでから300秒以内で、遅れている目印の取り込み依頼より後）のに
bot の書き込みだけが届かないときは、`stallScope: "bot-only"` としてハートビートを送り続け、
ヘルスでは indexer ではなく「上流（Jetstream）不調」と出す。
2026-12-22〜23 は PDS → relay は正常で、Jetstream が botたんの repo の分だけを出していなかった。
イベント時刻ごと止まっているとき（`all`）は従来どおり失敗として書く。

この判定を Nagi の流量（他の利用者の commit）に頼らないこと（#402）。`#identity` / `#account` は
wantedCollections に関係なくネットワーク全体の分が届くので、Nagi で誰も書かない夜間でも
繋がっている限り時刻が進む。他の利用者の commit で見ていたころは、早朝に `all` へ倒れて
上流の不調を indexer の障害として出していた（2026-12-23）。新しい受信経路を足すときも、
受け取ったイベントは種類を問わず `botWriteWatch.observe` へ渡すこと。

返信ジョブ（`nagi_bot_reply_jobs`）は nagi_bot_server の Jetstream と AppView の取り込みの
両方が積む。積むかどうかの判定は `decideNagiReplyJob`（bot-runtime）の1か所に置き、
片方だけ条件を変えないこと。

## 絵文字の解説レコード（botたんの PDS）

**`com.suibari.nagi.emojiExplanation` を PDS へ書くのは、indexer の調整ワーカー
（`apps/nagi_appview/src/ingest/emojiExplanationPublisher.ts`）だけ。** 生成・承認・取り下げ・判定などの経路は
DB を変えるだけにし、PDS を直に触らない（#384、`docs/emoji-explanation-records.md`）。

- 解説を外へ出す条件は、API が `publishableExplanation`（`services/emojiExplanations.ts`、公開の列に当てる）、
  レコードが `wantedExplanation`（`services/emojiExplanationRecords.ts`、「公開したい解説」の列に当てる。#385）。
  中身は同じ条件なので、変えるときは両方そろえること。
- 生成・承認の結果は `explanationWriteSet`、取り下げ・作り直しは `hiddenExplanationSet`（`services/emojiExplanationSource.ts`）で書く。
  公開の列（`explanation_short_*` など）を直に書いてよいのは、ここと取り込み（`ingest/emojiExplanationIngest.ts`）だけ
  （`test/emojiExplanationWrites.test.ts` が固定）。正本が `pds`（`NAGI_EMOJI_EXPLANATION_SOURCE`）のときは、
  公開の列は取り込みだけが書く。書いた時刻は、書き込んだ時刻ではなく解説を書いた時刻（レコードの createdAt）。
  取り下げは `markExplanationWithdrawn` を同じトランザクションで呼ぶ。
- `NAGI_EMOJI_EXPLANATION_SOURCE=pds` への切り替えは、段階1の全件突き合わせの一致をオーナーが確かめてから行う。エージェントは切り替えない。
- 段階1を戻すときの写しの削除（`emoji:explanation-records:purge --apply`）を、エージェントが本番で実行しないこと。

## Nagi AppView の停止と起動

**AppView の停止にかかる時間は、そのまま API の到達不能時間になる。** 停止処理で何かを
「終わるまで」待たないこと。

2026-12-07 のデプロイでは、停止に34秒かかった。照合（reconcile）が処理中のリポジトリを
終えるまで待っていたため（PDS を読みながら1件に数秒〜数十秒）。

- 停止は `SHUTDOWN_GRACE_MS`（3秒）まで待ち、`SHUTDOWN_DEADLINE_MS`（8秒）で必ず抜ける
  （`src/index.ts`）。systemd の `TimeoutStopSec` は15秒（`scripts/systemd/nagi-appview.service`）。
- 照合は `AbortSignal` でレコード1件の切れ目に切り上げる。冪等なので、残りは次の巡回が拾う。
  新しい長い処理を足すときも、待たずに捨てて次の起動でやり直せる形にする。
- 待ち受けは DB がつながった時点で始める。Jetstream・Push・worker の起動はその後。
  `listen` の前に時間のかかる初期化を足さないこと。
- デプロイ（`scripts/deploy.sh`）は、変更のあったワークスペースとそれに依存するアプリだけを
  再起動する。テスト・文書・`scripts/` だけの変更では再起動しない。

## 認証必須 XRPC の権限

- 認証必須 XRPC 追加時は、appviewAccess（`packages/nagi-lexicon/lexicons/com/suibari/nagi/appviewAccess.json` の `lxm`）と nagi_client の baseScopes の両方へ追加すること（片方だけだと PDS で拒否される。nagi_client #566）。

## デプロイ（deploy.sh）

`scripts/deploy.sh` は main への push を受けた呼び出し側が実行する。TTY も stdin も無い前提で動く（#347）。
本番の呼び出し側（raspberrypi の `/opt/github-webhook/`）は bot-tan-core のほかのリポジトリも振り分ける
ホスト側の仕組みで、**リポジトリ外の本番インフラであり、このリポジトリの成果物ではない**。webhook の
スクリプトは汎用例としても置かない（2026-12-20 オーナー決定。直列キュー・全体タイムアウト・署名検証は #351）。

### 呼び出し側に求めること（呼び出し契約）

- **同時に複数実行しない。** 実行は1本ずつにする。
- **実行中に新しい push が来たら取りこぼさない。** 完了後に最新の main でもう一度実行するか、待っている分を
  最新の1回へ集約する。deploy.sh は成功 SHA からの差分を見るので、集約しても途中のコミットの変更は漏れない。
- **stdin を閉じ、対話入力を待たせない。** deploy.sh 自身も `exec </dev/null` と `GIT_TERMINAL_PROMPT=0` を設定する。
- **全体タイムアウトを設ける。** 超えたら deploy.sh のプロセスグループへ SIGTERM を送る。deploy.sh は SIGTERM を
  受けると、その時点の段階名つきでタイムアウトを通知して終わる（終了コード 143）。
- **GitHub Webhook で起動するなら署名（`X-Hub-Signature-256`）を検証する。** 署名なしでは、URL を知る第三者が
  デプロイやサービスの再起動を発火できる。
- 終了コードは 0 が成功、それ以外は失敗か一部失敗。通知は deploy.sh が送るので、呼び出し側が送る必要はない。

### deploy.sh を変えるとき

- **入力を待つ処理を足さない。** `drizzle:push` は120秒（`DRIZZLE_PUSH_TIMEOUT_SEC`）で子プロセスごと止める。
  drizzle-kit の確認プロンプトに `--force`（自動承認）で答えないこと（オーナー決定）。プロンプト自体を
  出さない回避策は `prepareDrizzlePush.mjs`。
- **差分の基準は最後に成功した SHA**（`.git/bot-tan-deploy/last-success-sha`）で、pull の前後ではない。
  失敗後の再実行は、成功 SHA からの差分で push・再起動をやり直す。状態ファイルが無い・壊れている・
  その SHA が main の祖先でないときは、全部やる。
- 差分で決まる処理を足したら、失敗したときに成功 SHA を進めないこと（進めると再実行の差分から消える）。
  差分に関係なく毎回走る処理（お知らせのレコード、検索 gateway のイメージ確認）は進めてよい。
- 段階を足したら `STAGE` を更新する。失敗通知に「どこで落ちたか」として出る。
- 通知は `scripts/deploy-notify.sh` を `notify` 経由で呼ぶ。通知の失敗でデプロイの結果を変えない。
  `OPS_DISCORD_WEBHOOK_URL` は秘密情報なので、引数・ログ・通知文に出さない（curl へは標準入力で渡す）。
- 特定の呼び出し元（本番の webhook のサービス名や設定値など）を前提にした処理や文言を入れない。

## Nagi AppView の役割分担（API / indexer）

**AppView は API（`nagi-appview-api-1` / `-2`）と indexer（`nagi-appview-indexer`）に分かれる
（#274、`docs/nagi-appview-split.md`）。** 役割は `NAGI_APPVIEW_ROLE`（`all` / `api` / `indexer`）。

- API から indexer へ何かを頼むとき、**プロセス内の関数呼び出しやメモリ上の状態に頼らない**。
  依頼は `nagi.indexer_requests` に積む（`indexerRequests.ts`）。合図だけでよいものは NOTIFY でもよいが、
  合図が落ちても DB の状態から拾える形にする。HTTP で indexer を呼ばない（再起動中に落ちる）。
- 同じ DID を API と indexer の両方が触るなら `withDidLock` を通す（advisory lock でプロセスをまたぐ）。
- プロセスごとのメモリで数える枠は `perApiInstance` で割る。
- indexer にしか置けないもの（Jetstream、照合、Push、`botWriteWatch`）を API 側で起動しない。
  Push や照合が2本動くと、通知の二重送信と照合の競合になる。

## Nagi の利用登録

**Nagi の利用者かどうかの正本は AppView の `nagi.registrations` で、PDS の profile ではない。**
登録は、本人の service auth 付きで `com.suibari.nagi.register` を呼んだときだけ入る
（Nagi クライアントが初回サインインで呼ぶ）。

PDS のレコードは誰でも直接書ける。2026-12-01 には Nagi を使っていないアカウント
（standard.site 対応のブログへ一斉に記事を撒く GEO 目的のもの）が、`site.standard.publication`
の url を `https://nagi.suibari.com/blog/<did>` に向けて記事を書き、そのまま Nagi のブログとして
載った。botたんの返信・ラジオ・クライアントの再ビルドまで走り、`/.well-known/site.standard.publication`
も正規の Nagi ブログとして答えていた。

- 取り込み（`applyMutation`）は、登録の無い DID の**作成・更新**を入口で捨てる。**削除は通す**
  （退会で登録が先に消えても、遅れて届く削除イベントで行を消すため）。新しい取り込み経路を
  足すときも `applyMutation` を通すこと。
- 返信ジョブの判定は `decideNagiReplyJob` の `authorRegistered` に `isNagiRegistered` の結果を渡す。
  nagi_bot_server と AppView のどちらかだけ外さないこと。
- 照合（`reconcileRepo`）は、登録の無い DID について PDS を見ずに AppView の行を削除として流す。
- 退会は「全データを削除」（`deleteAccountData`）で、登録の行もここで消す。専用の退会ボタンは無い。
- botたん（`NAGI_BOT_DID`）は登録の判定を受けない。
- 導入時の既存利用者の移行は `prepareDrizzlePush.mjs` が表を作るときに一度だけ行う。
  毎回移すと、退会した人や profile を直接書いただけの人まで登録し直してしまう。

## アカウントの削除・停止・凍結（#330）

**アカウントの状態は、いま DID ドキュメントが指している PDS の `com.atproto.sync.getRepoStatus` で
確かめてから反映する**（`apps/nagi_appview/src/ingest/accountStatus.ts`）。Jetstream の `#account` は
きっかけに使うだけで、イベントの中身を信じない。PDS を移した人の旧 PDS は deactivated や deleted を
出すし、リレー（Bluesky）だけの凍結は Nagi では隠さない（2026-12-18 オーナー決定）。

- deleted（または did:plc の tombstone）：退会と同じ `deleteAccountData` で即座に消す。猶予は置かない。
  エラー名の無い 404・5xx・未知の状態は unknown として何もしない。削除の根拠を広げないこと。
- deactivated / takendown / suspended：`nagi.actors.status` に入れて表示を止める。行は消さない。
- botたん（`NAGI_BOT_DID`）は対象外。
- 定期の確認（`actorResolveWorker`）での削除は `NAGI_ACCOUNT_SWEEP_DELETE=true` のときだけ。
  導入前から消えていたアカウントは、棚卸し（`account-status:audit`、既定は表示だけ）の一覧を
  オーナーが確認してから消す。本番 DB で `--apply` をエージェントが勝手に実行しないこと。

PDS に repo が無い（listRecords が「Could not find repo」）DID は、照合の巡回を止める
（`ingest/missingRepos.ts`、#456）。1時間に1回、1コレクションだけ確かめ、戻っていれば通常の巡回に戻す。
ここを退会や削除の根拠にしない（行も登録も消さない）。1コレクションだけの 400（Bridgy Fed）は、
これまでどおりそのコレクションだけ飛ばす。照合の列を足すときは `claim` を通すこと。

投稿を一覧で返す新しい経路を足すときは `activeAuthorVisibility()`（`queries/postVisibility.ts`）を
条件に入れること。スレッドの中は `hydratePostViews` が `unavailableReason: "account-inactive"` の印にする。
会話の代表選出（`latestThreadActivity`）の兄弟にも同じ条件を入れてあり、外すと停止した人が最後に
返信したスレッドがタイムラインから丸ごと消える。

## Nagi のリアクション通知

**リアクションの通知行は `insertReactionNotification`（`apps/nagi_appview/src/ingest/reactionNotice.ts`）
で入れること。** `nagi.notifications` へ直に insert しない。

- 同じ相手・同じ対象への反応は、最初の反応から5分間を1件にまとめる（`group_key`）。Push はその最初だけ。
- 一度通知した絵文字は、外して付け直しても通知しない。元の時刻・外す前の既読状態で戻す
  （既読状態は台帳の `read_at` に `updateSeen` が残す。未読を勝手に既読にしないこと）。

通知行はリアクションを外すと一緒に消えるので、「通知済み」は `nagi.reaction_notice_ledger` に
残している。台帳はリアクションの削除では消さないこと。消すと付け外しのたびに Push が飛ぶ
（2026-11-06 まで実際にいたずらに使えた）。

一覧（`getNotifications`）と未読数（`getUnreadCount`）は `coalesce(group_key, id)` 単位で数える。
片方だけ行単位に戻すと、バッジと一覧が食い違う。

## Nagi の動画配信

**Nagi の投稿の動画は、AppView の `/api/video/:did/:cid/*`（`routes/video.ts`）経由で配信する。**
ビューの `playlist` / `thumbnail` に video.bsky.app の URL を直接入れてはいけない。

video.bsky.app は、Bluesky の投稿（`app.bsky.feed.post`）から参照されていない動画の変換結果を
数日で消す。2026-10-16 時点で Nagi の動画13件のうち、Nagi にだけ載せた2件が 404 になっていた
（同じ blob を Bluesky にも載せた動画は残っていた）。PDS の mp4 は Nagi のレコードが参照して
いるので残る。

`/api/video` は video.bsky.app にまだあれば 302 で回し、消えていれば PDS の mp4 から
fMP4 の HLS（`-c copy`、再エンコードなし）とサムネイルを作って返す（`services/videoFallback.ts`）。
置き場所は `NAGI_VIDEO_CACHE_DIR`（既定は tmp）。消えても次の再生で作り直すだけ。

### botたんの動画（nagi-video、#446）

**botたん（`NAGI_BOT_DID`）の動画だけは、`NAGI_VIDEO_SERVICE_URL` があれば `/api/video` から自前の
nagi-video（suibari/nagi-video）へ 302 で回す。** video.bsky.app は見ない。未設定なら、botたんも
ほかの利用者と同じ配信のまま。ほかの利用者は nagi-video へ回さない（2026-12-27 オーナー決定）。

- ビューは全員 `/api/video` のまま変えない。nagi-video の URL を直接入れると、止まったときに手元の HLS へ戻れない。
- nagi-video の確認は手元のキャッシュより先に行う。後にすると、変換済みの動画が移らない。
- 404・タイムアウト・壊れたプレイリストなら、手元の HLS とサムネイルに戻る。確認結果は有っても無くても1分だけ覚え、
  応答の `Cache-Control` も1分にする。長くすると、止まった後も戻った後も切り替わらない。
- 返信の文脈に使うサムネイル（`blobVideoToImageRefs`、bot-runtime）も同じ変数で切り替わる。
- 反映の順序：nagi-video の公開 → nagi_client の共有画像の許可リスト → core を変数なしで main へ → 本番の `.env` に設定して
  AppView の API 2本と nagi-bot を再起動 → bot-tan.com のタイル。戻すときは変数を外して同じものを再起動する。

## 本番環境への接続

本番は `ssh 192.168.1.200` で確認できる（2026-09-24 ユーザー指定）。
リポジトリは `/home/suibari/work/bsky-affirmative-bot`。
ラジオのログは `journalctl -u nagi-bot`、Bluesky bot は `journalctl -u bsky-bot`。

本番の Postgres は `127.0.0.1:5432` だけで待ち受ける（2026-10-07）。ほかのマシンからは
SSH トンネルで入る。開発機（.220）では user サービス `pi-postgres-tunnel.service` が
`127.0.0.1:15432` に常駐し、.220 で動く別プロジェクト（NowPlayingAt など）はそこへつなぐ。
`docker-compose.yml` の公開先を `0.0.0.0` に戻さないこと。

本番機のバックアップは `scripts/backup/`（restic → NAS が正本、Google Drive が副）。手順と鍵の置き場所は
`scripts/backup/README.md`。本番機へは `sudo scripts/backup/install.sh` で配置する。

## Nagi PDS（Tranquil）の更新と開放

手順は `scripts/nagi-pds/README.md`。PDS を止めると botたんの書き込みも止まる。

- **復元した Nagi PDS の DB を、外へつながる環境で起動しないこと。** 本番の署名鍵が入っていて、v0.10.0 以降は
  起動しただけで本物の plc.directory に botたんの鍵を書き込む。試すときは `scripts/nagi-pds/rehearsal/run.py` を使う。
- Tranquil を上げる前に、PLC を書き換える変更と DB の移行が無いかを毎回確かめ、PLC を書き換えるなら
  更新前にオーナーの了承を取る。
- 新規登録の開放と招待制への切り替えは `scripts/nagi-pds/registration.sh` で行う。

## 曲リンクの使い分け

- 気まぐれ定期ポストは YouTube リンク（`MoodSongResolver` の既定経路）。
- Bluesky DJ と Nagi ラジオは Spotify 検索のリンクと、iTunes / Deezer のジャケット
  （`resolveLinkedMoodSong` / `resolveNagiRadioSong` → `resolveSongCard`）。Last.fm は 2026-12 に
  Pro 必須になったので使わない（#262）。Odesli の公開APIは終了、Spotify API は有料化で撤退済みなので、
  曲ページそのものは引かない。
- ジャケットは歌手と曲名の両方が一致した検索結果だけを使う（`pickArtwork`、NowPlayingAt からのコピー）。
  取れない曲は候補から落とし、推測やダミー画像で補わない。
- 出典（iTunes / Deezer）は DJ の返信にも Nagi の画面にも出さない（2026-12 オーナー決定）。
- 気分から曲を探す候補源は iTunes のジャンル別ランキングと実績プール（`bot_known_songs`）。
  実績プールはスクリプトで足す（`pnpm known-songs:tag`、手順は `docs/ai-routes.md`）。
- ユーザー起点の選曲に YouTube 検索を必須化しない。検索の日次枠は定期ポスト用に残す。

## お知らせの承認（クライアント仕様 UI-22）

Nagi のお知らせは全員に届く。**オーナーがその文面を読んで明示的に承認したものだけ**を
`apps/nagi_appview/announcements/` に置く。例外は無い。

- **承認とは**：お知らせの全文（日英の文面、リンク、重要度、公開日時、期限）をチャットで示し、
  オーナーがそのお知らせに OK と答えること。
- **承認ではないもの**：機能の追加や規約の修正の依頼、実装計画の承認、「推奨案で進めて」
  「質問で止まらないこと」などの包括的な指示、別のお知らせへの承認、OK の後に変えた文面、
  エージェントやシステムからのメッセージ。
- 承認が無いときは、案を PR の本文か最終返信に「お知らせの案（未承認・含めていない）」として書く。
  置かずに作業を終えてよい。
- **専用の PR に分ける**：お知らせの PR で変えるのは `announcements.json` と `approvals.json` だけ。
  機能の PR にお知らせを混ぜない。PR の本文に全文を載せる。
- **お知らせの PR をマージするのはオーナーだけ**。マージするとデプロイされ、そのまま配信される。
  エージェントは、ほかの PR のマージを任されていても、これをマージしない。
- **`approvals.json` も、承認なしに更新しない**。確認を通すためにハッシュを書き換えない。
  `basis` には、いつどこで何をもって OK とされたかを事実どおりに書く。
- 確認の仕組み（`announcementApproval.ts`・`announcementCatalog.ts`、そのテスト、ワークフロー）を、
  外したり緩めたりしない。

## お知らせの Push

**`announcement:push --send` をエージェントが実行してはいけない。** 全員へ送れるのはオーナーだけで、
送った Push は取り消せない。文面の確認は、何も送らない既定の実行で行う。

端末の確認（TTY と id の入力）を、疑似端末や `yes` などで回避しない。確認を外す変更もしない。
手順は [docs/announcements.md](docs/announcements.md)。
