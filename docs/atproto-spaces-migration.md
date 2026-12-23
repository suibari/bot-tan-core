# Nagi の個人データを ATproto Spaces へ移す計画

2026-11-28 作成。Spaces は 2026-12-01 に β リリースの予定。
**この計画に沿った PR は、β を実機で確認してからオーナーがマージする。** それまではマージしない。

仕様の出典は [AT Protocol Spaces Field Guide](https://atproto.how/atproto-spaces-field-guide)（2026-11-26 改訂版）と、
lexicon 正本の `bluesky-social/atproto` `permissioned-data` ブランチ（`lexicons/com/atproto`）。
ガイドには β の範囲、`@atproto/pds` の対応バージョン、Bluesky 公式 PDS の対応時期が**書かれていない**。
この計画はそこを前提にせず、未対応 PDS が長く残ることを前提に組んでいる。

---

## 1. 結論

- **置き場所は personalspace を1ユーザ1つ。** space type は `com.suibari.nagi.private`、skey は `self`。
  ガイドが personalspace の例に挙げているのが、まさにブックマーク・ミュート・下書き。
  Nagi AppView しか読まないので、種別ごとに space を分けても credential と同意の手間が増えるだけ。
- **AppView の既存テーブルは消さずにキャッシュとして残す。** タイムラインのミュート除外、
  ホームの非公開リスト、Push の通知設定、botたんの呼び名などはサーバ側で引く必要があり、
  Spaces でもアプリは自前の syncer（コピー）を持つ前提になっている。読み取りクエリはほぼ変わらず、
  変わるのは「書き込み経路」と「取り込み（PDS → テーブル）」だけ。
- **ユーザごとに保存先を切り替える二重運用にする。** 本番の Nagi ユーザ 69人のうち 53人が
  bsky.network（Bluesky の PDS）にいる。Bluesky の PDS が β 初日に Spaces を有効にする保証はないので、
  「対応 PDS のユーザだけ任意で移る」形にし、AppView 保存の経路はしばらく残す。
- **データは少ない。** 移行対象は全部で約 700 行（最大でも 1 人 1 テーブル数十行、下書きの最大 11KB）。
  データ量より、認可と同期の仕組みを作るほうが規模の大半を占める。

---

## 2. 対象データの棚卸し

本番の件数は 2026-11-28 に読み取りのみで確認した。

### 2.1 Space へ移すもの

本人が決めて、本人だけが見る設定・一覧。PDS が正本になっても AppView の判断が要らないもの。

| テーブル | 行数 / 人数 | space の collection | rkey |
|---|---|---|---|
| `mutes` | 10 / 5 | `com.suibari.nagi.private.mute` | 対象の正規形の sha256（base32） |
| `private_list_members` | 71 / 24 | `com.suibari.nagi.private.listMember` | メンバーの DID |
| `bookmark_folders` | 68 / 63 | `com.suibari.nagi.private.bookmarkFolder` | 既存の UUID |
| `bookmarks` | 16 / 6 | `com.suibari.nagi.private.bookmark` | 既存の UUID |
| `drafts` | 8 / 3 | `com.suibari.nagi.private.draft` | 既存の UUID |
| `bookmark_preferences` | 38 | `com.suibari.nagi.private.bookmarkPreferences` | `self` |
| `language_preferences` | 4 | `com.suibari.nagi.private.languagePreferences` | `self` |
| `moderation_preferences` | 8 | `com.suibari.nagi.private.moderationPreferences` | `self` |
| `notification_preferences` | 5 | `com.suibari.nagi.private.notificationPreferences` | `self` |
| `diary_day_preferences` | 34 | `com.suibari.nagi.private.diaryDay` | `self`（本人が選んだ値だけ） |
| `emoji_favorites` | 69 | `com.suibari.nagi.private.emojiFavorites` | `self` |
| `tag_favorites` | 2 | `com.suibari.nagi.private.tagFavorites` | `self` |
| `feed_tabs` | 11 | `com.suibari.nagi.private.feedTabs` | `self` |
| `affirmative_bot.feature_opt_outs`（#405・#406） | — | `com.suibari.nagi.private.featureSwitch` | スイッチの名前（2.5） |
| `activity_analysis_pauses`（#407） | — | `com.suibari.nagi.private.activityAnalysisPause` | 開始時刻の sha256（2.5） |

設定は**今のテーブルの分け方のまま、1テーブル1レコード**にする。space の `putRecord` には
`swapRecord` が無いので、複数の設定を1レコードにまとめると、別々の端末が別々の設定を
変えたときに後から書いたほうが丸ごと勝ってしまう。各レコードは `updatedAt` を持ち続け、
クライアントの後勝ちの判定はそのまま使う。

`diary_day_preferences` のうち、ブラウザから毎回自動で届くタイムゾーン（`detected_timezone`）は
AppView に残す。space に置くのは本人が選んだタイムゾーンと区切りの時刻だけ。

### 2.2 AppView に残すもの

| テーブル | 残す理由 |
|---|---|
| `card_instances` / `zenny_*` / `card_draws` 系 | 改竄防止のため AppView が権威（既存コメントの判断のまま） |
| `notifications` / `reaction_notice_ledger` | AppView が生成するもの。台帳は消してはいけない |
| `push_subscriptions` | 端末ごとの宛先と capability の秘密。サーバから送るのでサーバに置く |
| `age_assurance` | 法令対応の記録。本人が書き換えられてはいけない |
| `preferred_names` | `source = declared` は**botたんが会話から書いていた**（2026-12-04 廃止、既存行は残る）。AppView は本人の PDS へ書く権限（OAuth）を持たないので、正本を移せない。設定画面の入力（`manual`）だけ移すと出所が二つになるため、まとめて残す |
| `diary_day_schedules` | AppView が設定から導出する履歴。過去の区切りを固定する役割なので本人が書き換えられると困る |
| `actor_analyses` / `actor_interest_*` / `chronicle_events` 等 | AppView が生成した派生データ。本人のエクスポート対象にはするが、正本は AppView |
| モデレーション・ジョブ・埋め込み | 運営側のデータ |

### 2.3 判断を保留するもの（初回は移さない）

`read_positions`（186 行）、`chronicle_read_years`、`advent_read_states`、`radio_read_states`。

既読位置はスクロールのたびに書かれる。Spaces では書き込み1回が「PDS の commit → space host への通知 →
AppView の pull」になり、今の単調更新（巻き戻らない upsert）を PDS の後勝ちで再現するのも手間がかかる。
失っても困らない情報でもあるので、本体の移行が安定してから測って決める。

### 2.4 第2段：画像付きの下書き（こっそり投稿は見送り）

設定類の移行（同期・credential・オプトイン・未対応 PDS の扱い）が落ち着いてから、それを使い回して入れる。
今は「参照するレコードが無いと blob が消える」ため、下書きに画像を付けられない。
space のレコードは blob を参照できるので、space に移った人はこの制約が外れる。

**画像付きの下書き（12/1 実装）**

- space に移った人の下書きにだけ、画像（最大4枚・ALT・CW）とリンクカードのサムネイルを保存できる。
  AppView 保存の人は今までどおり画像なし（`containsBinaryRepresentation` の拒否は残す）。
- 下書きのレコード（`com.suibari.nagi.private.draft`）の `content` は、`putDraft#draftContent` に画像とサムネイルを
  足した space 専用の定義にした。AppView は取り込みで blob の参照の形を検証する（`parseSpaceDraftContent`）。
- クライアントは画像の CID を自分で計算し、まだ上げていないものだけを `com.atproto.repo.uploadBlob` で上げる。
  復元は本人の OAuth で `com.atproto.space.getBlob` を呼ぶ。読むのは本人のブラウザだけなので、
  credential の期限にも AppView の画像配信にも関係しない。
- 今のスコープ（`blob:image/*` と space の許可）で足りるので、移行済みの人に再認可は要らない。

**こっそり投稿は見送り（12/1、オーナー判断）**

当初は、space に移った人の新しいこっそり投稿を space（`com.suibari.nagi.post`）に置き、AppView が同期で
`applyMutation({ appviewOnly: true })` に流す計画だった。一度実装して通し確認まで行ったが、外した。

- **画像を付けられない。** space だけが参照する blob は公開の `com.atproto.sync.getBlob` で `BlobNotFound` になる
  （実 PDS 0.6.0 で確認）。AppView が読めるのは本人から預かった credential が有効な間（既定10分）だけで、
  他の人がスレッドを開いたときの `/api/blob` や、後から走る botたんの返信ジョブでは読めない。
  出すには、取り込み時に AppView が画像を控え、botたんへ内部 API で渡す仕組みが要る。
- **本人の持ち物になる利点が薄い。** AppView は表示のために中身を DB に写す。botたんの返信は personalspace に
  書けないので AppView に残り、スレッドが混在する。既存のこっそり投稿（本番 172件・10人、11/28 時点）は
  URI が変わるので移せず、置き場所が2つに分かれる。
- **無理が増える。** AppView 発行の URI と space の rkey の対応表、URI の衝突の扱い、削除 API の振り分けが要る。
  受け渡しに失敗すると「space には書けたのにスレッドに出ない」状態が起き、投稿が消えたように見える。
  β の仕様変更が本体の投稿機能に及ぶ。collections を足すと、PDS がトークン発行時に展開するため移行済みの人に再認可も要る。

再開するなら、AppView が画像を控える仕組みか、本人と botたんをメンバーにした memberspace が前提になる。

**別件：公開 repo に残っている古いこっそり投稿**

完全非公開化（2026-08-18）より前のこっそり投稿 43件（7人分）は、今も本人の公開 repo にあり、
`listRecords` で誰でも読める。Spaces とは別に、本人に知らせて非公開側へ移す導線を検討する。

### 2.5 botたんの自動機能とアクティビティ解析の設定（#421、2026-12-24 オーナー決定）

自動機能の ON/OFF（#405）、名刺の ON/OFF（#406）、アクティビティ解析の停止期間（#407）も、ほかの非公開データと
同じく space を正本にし、AppView の表を同期コピーにする。**bot 側の判定は変えない**（今までどおり
`feature_opt_outs`・`activity_analysis_pauses` を見る）。名刺の候補・解析結果などサーバーが作るものは移さない。

- **レコード**：`com.suibari.nagi.private.featureSwitch` は1スイッチ1レコード（rkey はスイッチ名、`{ enabled, updatedAt }`、
  レコードが無ければ ON）。対象は activityAnalysis 以外の全スイッチ（spacesBadge・videoSelection を含む）。
  アクティビティ解析は `com.suibari.nagi.private.activityAnalysisPause`（1期間1レコード、`{ startedAt, endedAt? }`）で、
  終わっていない期間があれば止めている。スイッチの真偽だけでなく期間を持つのは #407 と同じ理由。
- **取り込み**（`privateSpace/settings.ts`）：表を丸ごと置き換えない。今の表と比べて切り替わったスイッチだけを、
  設定画面と同じ書き込み（`services/featureSwitches.ts`）に通す。名刺を隠す・候補を作り直す・引き継ぎを取り消す
  といった後始末が、取り込みのたびに重なったり、space 経由の切り替えで漏れたりしないようにするため。
  停止期間は space のとおりに置き換える（本人が消す・縮めるのも正本どおり受け入れる）。止まったときの後始末は同じ関数を通す。
- **停止期間の上限**：重なる・隣り合う期間は1つにまとめる。100期間を超えたら、古い側から1つに束ねる
  （束ねた間の止めていなかった時間も止めていた扱いになる＝材料が減る方向）。黙って落とすと止めていた期間の投稿が
  材料に戻るので落とさない。束ねた期間の数は `getPrivateSpaceStatus.bundledPausePeriods` で本人に見せる。
- **移行済みの人**：`nagi.private_spaces.settings_moved_at` が「設定も移したか」の印。null のあいだは storage が space でも
  設定の正本は AppView の表で、取り込みは space の設定を読まない（段階移行の前の人の OFF が、空の space で消えないように）。
  クライアントは次に開いたとき、`exportPrivateData(scope: settings)` で今の値を受け取って space へ書き、
  `completePrivateSpaceMigration(scope: settings)` で照合してから正本を切り替える。照合と表の書き込みは同じ鍵で直列にするので、
  照合してから切り替えるまでの間に止めた分が space に無いまま切り替わることはない。新しく移行する人は、移行の書き出しと照合に
  設定が入るので、移行の完了と同時に切り替わる。「Nagi に戻す」と space の削除で印を外す（表がそのまま正本に戻る）。
- **同期に失敗したとき**：設定を移した人からも、OFF（止める）だけは AppView の `putPreferences` が受け付けて表へ即時に反映し、
  `pending_feature_offs` に受け付けた時刻を残す（ON は 409）。取り込みは、そのスイッチの space のレコードが受け付けた時刻以降に
  更新されるまで（アクティビティ解析はその時刻を含む期間が入るまで）止めた状態を優先する。クライアントは開いたときに、残っている
  OFF を space へ書き直す。「止める」は押した瞬間に効く必要があり、PDS の不調で止められない時間を作らないため。
- **再認可**：space type の `collections` に2つ足したので、すでに移行した人の OAuth セッションでは書き込みが権限不足に
  なりうる（3段の注記と同じ）。そのときは設定を移さず AppView のままにし、再認可へ案内する。

---

## 3. 仕組み

### 3.1 登場人物

| 役割（ガイドの用語） | Nagi での担当 |
|---|---|
| Space authority | ユーザ本人の DID |
| Repo host / Space host | ユーザ本人の PDS（personalspace なので同じ PDS） |
| Syncer | Nagi AppView |
| 書き手 | Nagi クライアント（ブラウザ。本人の OAuth セッションで書く） |

### 3.2 書き込み

```
クライアント ──OAuth──▶ 本人のPDS  com.atproto.space.putRecord / applyWrites / deleteRecord
     │
     └──service auth──▶ AppView  com.suibari.nagi.syncPrivateSpace { delegationToken }
                              │
                              └─▶ 本人のPDS  listRepoOps(since) → テーブルへ反映
```

- AppView は OAuth セッションを持たない（クライアントは `token_endpoint_auth_method: none` の
  ブラウザ公開クライアント）。**書くのは常にクライアント。**
- 書いた直後に AppView の `syncPrivateSpace` を叩いて即時に取り込ませる。Jetstream を待たない
  `ensureNagiBotRecordIndexed` と同じ考え方で、ミュートした直後のタイムラインに反映させるため。
  space host からの `notifySpaceUpdate` は、ほかの端末やほかのアプリが書いたときの回収経路。
- 移行済みユーザに対しては、従来の書き込み API（`setMute`、`putPreferences` など）が
  `409 moved_to_private_space` を返す。古いタブが AppView 側だけに書いて、PDS と分岐するのを防ぐ。

### 3.3 AppView の credential

1. クライアントが本人の PDS で `com.atproto.space.getDelegationToken` を取る（60秒・1回限り）。
2. AppView へ渡す。AppView は自分の P-256 鍵（`credentialKey`）を添えて
   `com.atproto.space.authorizeSpaceSync` を呼び、space credential（既定10分・最長60分）と
   通知の登録（`notify`）を得る。
3. credential の期限内は、通知が来たら AppView が自分で pull できる。
4. **期限が切れたら、AppView だけでは更新できない。** 次にクライアントが開いたとき
   （起動時・復帰時・書き込み時）に delegation token を渡してもらう。

4 は制約だが、Nagi の私的データを書くのはほぼ Nagi クライアントなので、書いた本人が
オンラインのうちに取り込める。Push の通知設定やタイムラインのミュートは AppView のコピーを読むので、
オフラインのあいだも動く。

- personalspace の policy にはフィールドが無く `allowedApps` も無いので、client attestation
  （JWKS 鍵の署名）は要らない見込み。**要ると分かった場合はブラウザ公開クライアントでは作れず、
  機密クライアント（BFF）化が必要になる。** β で最初に確かめる項目（5章）。
- AppView の credential 鍵は `NAGI_SPACE_CREDENTIAL_KEY`（P-256、秘密）として持つ。漏れても
  delegation token が無ければ新しい credential は取れないが、取得済み credential は期限まで使える。

### 3.4 取り込み

- `listRepoOps(since)` を `cursor` が尽きるまで辿り、LtHash で `commit.data` と突き合わせる。
  一致しなければ `getRepo`（STAR）で全件取り直す。PDS 移行後も op log が空になるので同じ経路で回復する。
- 各レコードは既存の `validateRecord.ts` と同じ考え方で検証し、通らないものは取り込まない
  （今は AppView の API が入口で検証しているが、PDS が正本になると任意の値が書けるため）。
- 既存テーブルに `space_rkey` / `space_cid` を足し、どのレコード由来かを持たせる。
  同期状態は `nagi.private_spaces` に列を足して持つ（最後の rev、LtHash、
  credential の期限、通知の登録 token）。
- 通知の受け口は `POST /xrpc/com.atproto.space.notifySpaceUpdate` と `confirmRegistration`。
  通知は token 以外の認証が無く、データも載っていないので「pull のきっかけ」以上には信じない。
  `#spaceDeleted` は `authorizeSpaceSync` で `SpaceDeleted` を確かめてからコピーを消す（ガイドの指示）。
- 定期回収は `startWorkerLoop` で回す（AGENTS.md）。即時起動の口（`syncPrivateSpace`）があるので、
  間隔は分単位でよい。

### 3.5 保存先の判定

新テーブル `nagi.private_spaces` の `storage`（`appview` | `migrating` | `space`）で持つ。行が無い人は `appview`。`nagi.actors` は取り込み用の表で行が無いログインユーザもいるので使わない。
読み取りはどちらでも同じテーブルを見るので、判定が要るのは書き込み API と取り込みだけ。

PDS の Spaces 対応は、ガイドに検出方法の記載がない。クライアントが `com.atproto.space.listSpaces` を
呼び、`MethodNotImplemented` / 404 / 501 なら未対応とみなす。結果は端末にだけ覚え、
一定期間ごとに再確認する（PDS の更新で対応することがあるため）。

### 3.6 OAuth スコープ

`space:com.suibari.nagi.private?manage=create`（`action` は既定の read/create/update/delete）。

- ガイド 8章の例は bare の `space:<type>` で space を作っているが、9章では `createSpace` に
  `manage=create` が要るとしており食い違っている。β の実装で確かめ、要るほうに合わせる。
- 既存の permission-set `com.suibari.nagi.appviewAccess` に `include` で足すと、全員に再同意が要り、
  認可サーバのキャッシュも最大24時間残る。**permission-set には入れず、既存のオプトイン機構
  （`src/lib/optin/scope-optin.ts`。クロスポストと同じ）で、移行を選んだ人にだけ追加で求める。**
- personalspace の読み手は「本人のアカウント経由で認可したアプリ」に限られ、scope の外で絞る手段は無い。
  同意画面には space type の `title`（「Nagi の非公開データ」）が出る。

---

## 4. データ移行の手順

ユーザが設定画面から「非公開データを自分の PDS へ移す」を選んだときに、クライアント主導で行う。
読み込み中はスピナーを出す。

1. **対応確認**：`listSpaces` で PDS の対応を確かめる。未対応なら理由を表示して終わる。
2. **同意**：`space:` スコープの追加で再サインインする（オプトインの保留フラグ → 戻ってから続行）。
3. **開始**：AppView の `com.suibari.nagi.beginPrivateSpaceMigration` で `storage = migrating`
   にする。この間、従来の書き込み API は `423` を返し、クライアントは書き込みを待たせる。
4. **作成**：`com.atproto.space.createSpace`（personalspace policy、skey `self`）。既にあれば流用。
5. **書き出し**：AppView の `com.suibari.nagi.exportPrivateData` で 2.1 の行を受け取る。
6. **書き込み**：`applyWrites` で分けて書く（1回あたりの上限はガイドに記載が無いので、
   最初は50件で区切り、β で測って調整）。rkey が決まっているので、途中で失敗しても
   やり直せば同じレコードに上書きされる。
7. **照合**：delegation token を渡して `syncPrivateSpace`。AppView が全件取り込み、
   移行前の行とコレクションごとの件数・内容のハッシュを比べる。
8. **切り替え**：一致したら `storage = space`。一致しなければ `appview` に戻し、
   書いた space はそのまま（次回の再試行で上書きする）。

**戻す手順**：AppView にコピーが残っているので `storage = appview` に戻せば従来どおり動く。
PDS 側の space は本人の持ち物なので AppView からは消さない（消すならクライアントが `deleteSpace`）。

**アカウント削除**：`deleteAccountData` は AppView のコピーと同期状態を消す。本人の PDS の space は
本人のデータなので残す（設定画面で `deleteSpace` も選べるようにする。`manage=delete` が要る）。
authority のアカウントが消えると space も消え、AppView は firehose の `#account` で知る。

### 4.1 取り込みで扱う既知の注意点（β 後の取り込みワーカーで対応）

- `drafts.id` と `bookmark_folders.id` は全ユーザで一意の UUID。space のレコードは本人が任意の rkey を
  書けるので、他人の行と同じ UUID を持ち込まれる可能性がある。取り込みは所有者が違う行を上書きせず、
  そのレコードを飛ばす。
- 他のユーザがアカウントを消すと、`deleteAccountData` は全員のミュート・非公開リストからその DID を消す。
  移行済みの人の space にはレコードが残るので、次の全件取り込みでコピーに戻る。表示上の害は無い
  （消えたアカウントの投稿は出ない）が、取り込み側で存在しないアカウントを数えないようにする。

---

## 5. 実現性の確認項目（2026-12-01 に確認）

β は `@atproto/pds@0.6.0`（2026-11-30 公開）。確認は、リリースノート、タグ時点のソース、
npm の公開状況、各 PDS への認証なしの呼び出しで行った。

| # | 確認すること | 結果 |
|---|---|---|
| 1 | Bluesky の PDS（bsky.network）が Spaces を有効にしたか | **まだ。準備は進んでいる。** `amanita` の `_health` は 11/27 のコミット（0.6.0 より前）で動いていて、`spacesMigration` が出ている（store の移行 495,122 / 495,127、KEM 鍵の公開 10,053）。`authorizeSpaceSync` は今も `401 AuthMissing`。自前 PDS のユーザでも、0.6.0 に上がっている PDS はまだ見当たらない（sharkgirl.pet は 0.5.69 で移行中、eurosky.social は 0.5.63）。**当面の試験は開発機の PDS で行う** |
| 2 | personalspace で client attestation が要るか | **要らない。** attestation で絞るのは memberspace の `allowedApps` だけ（`isAppAuthorized`）。personalspace は「delegation token の repo が authority 本人」であれば credential が出る。ブラウザ公開クライアントのままでよい |
| 3 | `createSpace` に `manage=create` が要るか | **要る**（`assertSpace(ref, { manage: 'create' })`）。`NAGI_PRIVATE_SPACE_SCOPE` の形で正しい。消す導線を作るなら `manage=delete` も足す |
| 4 | credential を delegation token 無しで延長できるか | **できない。** personalspace は毎回 delegation token が要る。credential は最長 3600 秒。**通知の登録も credential の期限で切れる**（`expiresAt` = credential の `exp`、再認可で延長）。3.3 のとおり、クライアントが開くたびに delegation token を渡し、そのたびに再認可して通知の登録を延ばす |
| 5 | `applyWrites` の上限、レート制限 | `applyWrites` は1回 200 件まで。レコードは 1 MiB まで。`space-write-hour` 5,000 点・`space-write-day` 35,000 点（create 3・put 2・delete 1、公開 repo とは別枠）。移行は最大でも数百件なので足りる |
| 6 | TypeScript の参照実装が npm に出るか | **出た。** `@atproto/space@0.1.0` に credential・delegation token・HTTP 署名・LtHash・MAC・STAR の検証（`verifyRepoStar`）がそろっている。自前実装は要らず、6章の規模は下がる |
| 7 | 試験 PDS で一連の流れが通るか | 試験 PDS（Tranquil）は対象外のまま。開発機に `@atproto/pds@0.6.0` を立てて通す（次の作業） |
| 8 | space のレコードの blob | 上げ方は `com.atproto.repo.uploadBlob`。blob の置き場所は公開 repo と space で共通で、どちらかのレコードが参照していれば残る。**下書きの画像をそのまま投稿に流用できる**（上げ直し不要）。注意点は下記 |

**追加で分かった注意点**

- **space type の宣言は公開しておく必要がある。** OAuth のトークン発行時に、PDS が `space:<type>` の宣言を
  lexicon 解決して `collection=` を展開する。解決できないとトークン発行が失敗する（狭い許可で通すことはしない）。
  移行の入口を開く前に `private.json` を公開しておき、解決できることを確かめる。
  また、展開はトークンの発行時に行われるので、collections を足したあとは再認可するまで新しいコレクションに書けない（第2段の通し確認で確認。collections を足す変更は、移行済みの人全員に再認可を求めることになる）。
- **space だけで参照している blob は、公開の `com.atproto.sync.getBlob` では取れない（`BlobNotFound`）。**
  12/1 の当初の確認では取れると書いたが、第2段の通し確認（実 PDS 0.6.0）で誤りと分かった。読めるのは
  `com.atproto.space.getBlob`（本人の OAuth か credential）だけ。下書きの画像はこれで読む。
- **同期には KEM 鍵が要る。** syncer の MAC は、アカウントの `#atproto_kem` 鍵との ECDH で作る。
  PDS は `space:` を含む OAuth トークンを発行したときに KEM 鍵を DID ドキュメントへ公開する。
  オプトインで `space:` のスコープを取ってから同期を始める順序にする。

---

## 6. 変更規模

| 場所 | 内容 | 見積もり |
|---|---|---|
| `packages/nagi-lexicon` | space type 宣言、record lexicon 7本、XRPC 4本（`syncPrivateSpace` / `beginPrivateSpaceMigration` / `exportPrivateData` / `getPrivateSpaceStatus`）、型生成 | 約 400 行 |
| `packages/database` | `private_spaces`（保存先と同期状態）、対象テーブルへ `space_rkey` / `space_cid`、マイグレーション | 約 250 行 |
| `apps/nagi_appview` 新規 `spaces/` | space XRPC クライアント（credential 署名ヘッダ付き）、credential 管理、取り込みワーカー、通知の受け口、コレクションごとの対応付けと検証。署名・LtHash・検証は `@atproto/space` を使う | 約 1,200 行 |
| `apps/nagi_appview` 既存 | 書き込み API の保存先ガード、`deleteAccountData`、エクスポート | 約 300 行 |
| テスト | 対応付け・検証・照合・ガード・ワーカー・通知 | 約 1,200 行 |
| `nagi_client`（別リポジトリ） | オプトイン、space 書き込みアダプタ、ミュート・非公開リスト・ブックマーク・下書き・設定・お気に入りの各ストアの二重経路、移行画面 | 約 1,800 行 + テスト |

合計でおよそ 5,500〜6,000 行。PR はリポジトリをまたぐので、少なくとも2本に分ける。

1. **bsky-affirmative-bot**：lexicon・DB・AppView（機能フラグ `NAGI_PRIVATE_SPACE_ENABLED` 既定 off）
2. **nagi_client**：オプトインと移行画面（AppView の PR が本番に出てから）

---

## 7. スケジュール

作業は「プロトコルに依らない部分」と「PDS と実際に話す部分」に分ける。前者は β 前に作れるが、
後者（credential の署名ヘッダ、LtHash の照合、通知の受け口、delegation token の受け渡し）は
実機のレスポンスを見ないと正しく書けないので、β 後に作る。後者は「ちょっと直す」ではなく
AppView 側の作業の半分以上を占める。

| 時期 | 内容 | マージ |
|---|---|---|
| 11/28〜11/30 | プロトコルに依らない部分：lexicon、DB マイグレーション、保存先の判定と書き込み API のガード、エクスポート API、レコード ⇄ テーブルの対応付けと検証（単体テスト付き）。ブランチに積むだけで PR は出さない | — |
| 12/1〜12/3 | β の実機確認（5章）。開発機に Spaces 対応 PDS を立て、curl で一連の流れを通す。結果で計画を直す | しない |
| 12/3〜12/8 | PDS と話す部分：space XRPC クライアント、credential 管理、LtHash、取り込みワーカー、通知の受け口。開発機の PDS と結合テストする | — |
| 12/8〜12/12 | クライアントのオプトインと移行画面。開発環境で移行と戻しを通す。**全部そろったら AppView とクライアントの PR を出す** | オーナー判断でマージ（AppView はフラグ off のまま） |
| 12/13〜 | 本番でフラグを on。最初はオーナーのアカウントだけ、次に希望者へ案内 | — |
| 全員が移れるまで | AppView 保存の経路は残す。Bluesky の PDS が未対応なら、ここが延びる | — |

2.3 の既読状態と、AppView 保存経路の撤去は、上のすべてが落ち着いてから別に決める。

---

## 8. 進み具合

### 11/28 にブランチへ積んだもの（β 前に作れる部分、フラグ off、PR は未提出）

- lexicon：space type 宣言 `com.suibari.nagi.private`、レコード13本、XRPC 4本
  （`getPrivateSpaceStatus` / `beginPrivateSpaceMigration` / `abortPrivateSpaceMigration` / `exportPrivateData`）。
  XRPC は permission-set の rpc に追加した。**再公開（`pnpm lex:publish`）はマージ時にオーナーが行う。**
  β 後にすべて実装してから PR を出す（途中の PR は出さない）。
- DB：`nagi.private_spaces`（保存先。行が無ければ appview）。
- AppView：
  - `privateSpace/guard.ts`：従来の書き込み API の門番。ミュート・非公開リスト・ブックマーク・下書き・
    設定のうち移る項目は、移行中 423、移行後 409。ブックマークの既定フォルダの自動作成も、移行後は止める。
  - `privateSpace/records.ts`：テーブル ⇄ レコードの変換と、取り込み時の検証（従来の API と同じ検証関数を使う）。
  - `privateSpace/storage.ts`：移行の開始・中断・状態・書き出し。開始は書き込みと同じ advisory lock を取る。
  - `NAGI_PRIVATE_SPACE_ENABLED`（既定 off）。off でも門番は効く。
- テスト：変換の往復、検証、門番、lexicon のそろい（`privateSpace.test.ts`）、Postgres を通した状態遷移
  （`privateSpace.postgres.test.ts`、`NAGI_PRIVATE_SPACE_TEST_DATABASE_URL`）。

### 12/1 に足したもの（PDS と話す部分）

- 取り込みは**差分を追わず、毎回 `getRepo` で丸ごと取って置き換える**。1人あたり多くても数百件なので、
  `listRepoOps` と LtHash の差分管理を持つより単純で壊れにくい。`getLatestCommit` の rev が前回と同じなら
  `getRepo` を省く。commit の MAC と全レコードの集合ハッシュは `@atproto/space` の `verifyRepoStarFull` が検証する。
- `privateSpace/spaceClient.ts`：DID 解決（PDS と `#atproto_kem`）、`authorizeSpaceSync`、`getLatestCommit`、
  `getRepo`。本番は SSRF ガード付きの `safeFetch`。credential の鍵はプロセスごとに作り直す（秘密を持ち回らない）。
- `privateSpace/sessions.ts`：credential をメモリに持つ。期限の1分前から無効扱い。
- `privateSpace/sync.ts`：
  - `syncPrivateSpace`（XRPC）：クライアントから delegation token を受け取り、credential に換えて取り込む。
    同時に通知の登録も延ばす（登録は credential の期限で切れるため）。
  - `completePrivateSpaceMigration`（XRPC）：space を読み戻して AppView の行と照合し、一致すれば `space` へ切り替える。
  - 通知の受け口（`com.atproto.space.confirmRegistration` / `notifySpaceUpdate`）：`(space, token)` が登録済みのものだけ扱う。
    `repoWrite` は credential があれば即取り込み、無ければ dirty。`spaceDeleted` は space host に確かめてから
    AppView 保存へ戻す（コピーは残すのでデータは失わない）。
  - 回収ワーカー（`startWorkerLoop`、60秒）：dirty で credential が生きている人だけ取り込み直す。
- `privateSpace/apply.ts`：取り込んだレコードでテーブルを置き換える。上限（非公開リスト200・フォルダ100・
  ブックマーク1万・下書き30）は新しい順に取る。他人の行と同じ UUID の下書き・フォルダは飛ばす。
  日記の区切りは履歴を伴うので `putDiaryDayPreferences` を通す。
- `nagi.private_spaces` に `notify_token`・`synced_rev`・`synced_at`・`dirty_at`・`last_error`・`skipped_records` を足した。
- 設定：`NAGI_PRIVATE_SPACE_ALLOW_INSECURE`（開発のみ。ローカルの http の PDS を許す）、`NAGI_PLC_URL`（試験用の PLC）。

**実 PDS を相手にした試験**（`test/privateSpace.pds.test.ts`）

移行 → 照合 → 切り替え、以後の取り込み、通知による取り込み、照合の食い違い、delegation token の使い回しの拒否を、
`@atproto/pds@0.6.0` を相手に通した。`@atproto/dev-env` はネイティブビルド（better-sqlite3）が要り、
ワークスペースの方針（`allowBuilds`）に触れるので依存に入れていない。別のディレクトリで立てる:

```sh
mkdir /tmp/spaces-devnet && cd /tmp/spaces-devnet && npm init -y && npm i @atproto/dev-env@0.7.27 tsx
cat > devnet.mts <<'TS'
import { TestNetworkNoAppView } from "@atproto/dev-env";
const network = await TestNetworkNoAppView.create({ pds: { disableSsrfProtection: true } as any });
console.log(JSON.stringify({ pds: network.pds.url, plc: network.plc.url }));
setInterval(() => {}, 1 << 30);
TS
PDS_DISABLE_SSRF_PROTECTION=true npx tsx devnet.mts
# 別の端末で
NAGI_PRIVATE_SPACE_TEST_DATABASE_URL=postgres://.../nagi_private_space_test \
NAGI_SPACE_TEST_PDS_URL=<pds> NAGI_SPACE_TEST_PLC_URL=<plc> \
  npx tsx --test apps/nagi_appview/test/privateSpace.pds.test.ts
```

通知の宛先は IP リテラルだと PDS の `safeFetch` が `Invalid hostname` で弾くので、`localhost` を使う。

### 12/1 の公開と通し確認

- **lexicon を本番に公開した。** permission-set（`appviewAccess`）と移行用の XRPC 6本は `goat lex publish`。
  space type の宣言 `com.suibari.nagi.private` は goat 0.2.7 が `"type": "space"` を読めないので、
  `com.atproto.lexicon.schema` のレコードを直接作った（rkey は NSID）。`@atproto/pds` 0.6.0 の lexicon 解決で読めることを確認した。
- **レコードの lexicon（`com.suibari.nagi.private.*`）も公開した。** NSID の権限者が `private.nagi.suibari.com` になるので、
  DNS に `_lexicon.private.nagi.suibari.com TXT "did=did:plc:uixgxpiqf4i63p6rgpu7ytmx"` を足してから `goat lex publish` した（12/1）。
- **ブラウザで通し確認した。** ローカルの PLC・PDS 0.6.0（lexicon はローカルの authority から解決）・AppView（開発用 DB）・クライアントで、
  権限なしのログイン → 移行 → 再認可 → 自動で続き、移行後のミュートの追加・解除（PDS の space に保存、公開 repo は空、AppView のコピーに同期）、
  2段階の「Nagi に戻す」、戻した後の保存が AppView へ行くこと。手順は nagi_client の `openspec/changes/archive/2026-12-01-move-private-data-to-pds/tasks.md`。
- 開発用 DB（`nagi_dev`）には `0108_nagi_private_spaces.sql` を適用済み。本番 DB には未適用（マージ時に `drizzle:push`）。

### goat のバージョン（12/1）

`deploy.sh` は lexicon に差分があると `goat lex publish --update lexicons/com/suibari/nagi` を実行し、失敗すると非ゼロで終わる。
goat 0.2.9 以前は `"type": "space"` を読めず `unexpected schema type: space` で止まる。0.2.10 で読めるようになった。
Homebrew がまだ 0.2.9 なので、本番機と開発機に公式リリースの 0.2.10 を `~/.local/opt/goat/0.2.10/goat` に置き、
`brew unlink goat` したうえで `/home/linuxbrew/.linuxbrew/bin/goat` からシンボリックリンクを張った
（github-webhook.service の PATH はこのディレクトリが先頭）。0.2.7 は Cellar に残っている。
Homebrew が 0.2.10 以降を出したら、`brew upgrade goat && brew link --overwrite goat` で戻す。

### 第2段（12/1）

- 下書き（`com.suibari.nagi.private.draft`）の `content` に画像（最大4枚・ALT・CW）とリンクカードのサムネイルを足した。
- 中身が空の space（レコード0件）で `getRepo` が `RepoNotFound` を返し、移行が失敗して戻っていたのを直した（空の repo として扱う）。
- こっそり投稿を space に置く実装は、通し確認まで行ったうえで外した（2.4）。
- 通し確認: 実 PDS 0.6.0 とブラウザで、移行（不一致0）と、下書きの画像/ALT/CW の復元を確認した。
- マージ時の作業: deploy.sh による lexicon の再公開（`private/draft.json`、goat 0.2.10）。DB の変更と再認可は無い。

### 第3段：リアクション（12/2）

公開 repo のリアクション（`com.suibari.nagi.reaction`）は、`listRecords` や firehose から誰が誰に付けたかを辿れる。
移行した人のリアクションを本人の space に置く。クライアント側の仕様は nagi_client の
`openspec/changes/move-reactions-to-private-space/`（FEED-13・FEED-14・API-13・API-14）。

- `com.suibari.nagi.private.reaction` を足し、space type の `collections` に加えた。中身は公開のリアクションと同じ。
  rkey は `"reaction" + U+0000 + subject + U+0000 + emojiKey` の SHA-256（emojiKey は `nagiReactions.emojiKey` と同じ）。
- 取り込みは `privateSpace/reactions.ts`。行は公開のリアクションと同じ `nagiReactions` に置き、URI を
  `at:space/...` にする。検証・Bluemoji の解決・重複判定・通知は `applyMutation`（`spaceRecordUri`）をそのまま通す。
  表示・おすすめ・年表・分析・biorhythm の統計（`totalReactions`・時間別の集計）はテーブルを共有するので、そのまま数えられる。
- 未移行の人と Spaces 未対応の PDS の人は、今までどおり公開 repo に書く。過去の公開リアクションもそのまま受け付ける。
- 「Nagi に戻す」の後も space のリアクションは有効なまま。戻した人の受け渡し（`syncPrivateSpace`）も受け付け、
  リアクションだけを取り込む（移したデータは AppView のコピーが正本なので、space の中身で上書きしない）。
- 照合（`reconcileRepo`）は公開 repo と突き合わせるので、`at://` のリアクションだけを対象にした。
  含めると、公開 repo に無い space のリアクションを消してしまう。
- 移行の書き出しと照合にはリアクションを含めない（AppView のテーブルから書き出すものではないため）。
- 送り手を所有者にだけ返す処理（`groupReactionViews`）は以前からあり、変えていない。
- `collections` を足したので、PDS がトークン発行時に展開する都合上、移行済みの人は space へのリアクションで
  権限不足になりうる。クライアントは公開 repo へ逃がさず、再認可へ案内する。
- マージ時の作業: deploy.sh による lexicon の再公開（`private.json`・`private/reaction.json`）。DB の変更は無い。
  クライアント（nagi_client の PR）は、この AppView が本番に出てから出す。

### 残り

- 第2段の PR。マージはオーナー。
- 第3段の PR（AppView → クライアントの順に出す）。

---

## 9. リスク

- **仕様がまだ動く。** ガイドは 11/26 に改訂されたばかりで、記述の食い違い（3.6）もある。
  lexicon と XRPC の型は `permissioned-data` ブランチから取り込み、β の変更に追従しやすくしておく。
- **暗号化はされない。** 本人の PDS の運営者は中身を読める。今は Nagi の運営者が読める状態なので
  「誰が読めるか」が入れ替わる。プライバシーポリシーの記述を移行の公開前に直す。
- **公開レコードとの取り違え。** space の書き込みは `com.atproto.space.*`、公開レコードは
  `com.atproto.repo.*`。ミュートや非公開リストを誤って `repo.createRecord` で書くと全世界に公開される。
  クライアントの space アダプタは私的コレクションを `repo.*` に渡せない型にし、テストで固める。
- **AppView のコピーの鮮度。** credential が切れているあいだに他アプリが書いた分は、本人が次に
  Nagi を開くまで反映されない。Nagi 以外が書く想定は今のところ無い。
- **規模の割に恩恵が届く人が少ない。** 初期に移れるのは自前 PDS のユーザ（16/69）だけの可能性がある。
  そのため AppView 側を先に作り、フラグ off でマージしておき、対応 PDS が増えた時点で順次案内する。
