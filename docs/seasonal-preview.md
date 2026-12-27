# 季節イベントの公開前プレビュー（運営者だけ）

ふりかえり（wrapped）や初凪（hatsunagi）のような季節イベントを、公開前に運営者だけが本番の画面で
確かめるための仕組み。クライアント側の仕様は nagi_client の openspec `seasonal-events`。
サーバー側の判定は `apps/nagi_appview/src/services/seasonPreview.ts` の1か所にある。

## 規約

- **入口は直接 URL だけ。** クライアントは `?preview=1` の付いたページ（例: `/diary?tab=wrapped&preview=1`、
  `/hatsunagi?preview=1`）からだけ、既存の取得 API に `preview=1`（`true` も可）を付けて呼ぶ。
  トップ・メニュー・タブ・未読の点には出さない。
- **境界はサーバーの DID 判定。** 運営者は AppView の環境変数 `NAGI_SEASON_PREVIEW_DIDS`（カンマ区切りの DID）。
  未設定・空なら誰にも開かない。クライアントに DID を書かない。認証（service auth）した本人だけが対象。
- **公開前だけ。** イベントの公開時刻より前だけ開く。公開後は `preview` を付けても通常の経路と同じ応答で、
  プレビューだけの差分を出さない。運営者以外・ゲストの `preview` は黙って無視する（エラーにもしない）。
- **一切書かない。** 結果の行・draw の行・シェア・既読（`seasonalSeen`）・PDS のレコードを作らず、仮のデータを
  本番の結果テーブルへ保存しない。応答は `Cache-Control: private, no-store`。
- **LLM の生成は、メモリにだけ仮に置く。** ふりかえりの総評・流行語大賞だけは仮に書く（下の「ふりかえりの仮生成」）。
  おみくじの解説は書かない（紙の見本は固定の文面）。仮生成を足すときも、DB・PDS に書かず、開くたびに作り直さず、
  本番の生成の関数を共有する（プロンプトや選び方をコピーしない）。
- **印を付ける。** 応答に `preview: true` を付ける。クライアントはこれでシェア・結ぶなどの操作を隠し、
  プレビューであることを表示する。既読の送信（`putPreferences` の `seasonalSeen`）もしないこと
  （サーバーは今の年の既読を受け付けるので、送ると公開後の未読の点が消える）。

## イベントを足すとき

`SEASON_PREVIEW_EVENTS` に次の2つを1件足し、取得 API 側で `seasonPreviewYear(event, …)` が年を返したときだけ、
読み取りだけのプレビューデータを組み立てて `preview: true` を付けて返す。

```ts
{
  opensAt: (year) => Date,     // その年の回が公開される時刻（shared-configs/seasonalEvents.ts）
  previewYear: (now) => number // いまプレビューする回の年
}
```

プレビューデータは、本番と同じ数え方になるよう本番の読み取り・集計の関数を共有して作る（コピーしない）。
lexicon には `preview` パラメータと応答の `preview` を optional で足す（後方互換）。

## いまのイベント

| イベント | API | 公開時刻 | プレビューの中身 |
|---|---|---|---|
| ふりかえり | `getWrapped?actor=<本人>&preview=1`（作り直しは `&refresh=1`） | 12/26 0:00 JST（`wrappedSnapshotAt`） | 本人の分だけ。結果の行があればそれ、無ければ `loadWrappedMaterial` + `buildWrappedStats`（packages/database/src/wrappedMaterial.ts、本番の生成と共有）でその場で集計して即返す。総評・流行語大賞は下の仮生成（`previewGeneration`）。書けるまで・書けなかったときは `status: "ready"` の集計だけ（総評が書けなかったときと同じ形）。投稿が無ければ `empty`（仮生成もしない）。他人の did は通常どおり 404。アクティビティ解析を止めていれば 404 |
| 初凪 | `getOmikujiBoard?preview=1` | 1/1 0:00 JST（`hatsunagiStartsAt`）。12月（JST）だけ翌年の回 | 翌年の盤面に、ダミーの結び目（`knots[].dummy: true` と `knots[].paper`）と引いたら出る紙の見本（`previewPaper`）を重ねる。`mine` は返さず、`drawOpen` は false。引く・結ぶは公開前は 403（Closed）のまま。本人の repo の `com.suibari.nagi.omikuji`（紙の写しを含む、[hatsunagi-omikuji-records.md](hatsunagi-omikuji-records.md)）はサーバーには書く経路が無く、プレビューではクライアントも書かない。ゲストの入口 `drawGuestOmikuji` は `preview` を見ず、公開前は運営者を含む誰にも 403（公開後も DB には何も書かない） |

## ふりかえりの仮生成（総評・流行語大賞）

運営者が公開前に総評と流行語大賞の出来を確かめるため、プレビューでも仮に書く。結果の行が無いときだけで、
本番の結果の行があればそれを見せる（仮生成は頼まない）。

| 項目 | 決まり |
|---|---|
| 置き場所 | **nagi_bot_server のプロセスのメモリだけ**（`apps/nagi_bot_server/src/wrappedPreviewCache.ts`）。DB・PDS に書かず、`wrapped_results` に行を作らない。再起動で消えてよい。AppView の API は2本あるので、AppView では覚えない（生成が二重になり、作り直しの結果が片方にしか載らない） |
| 経路 | AppView `getWrapped`（運営者・公開前の判定を通った後）→ bot server `POST /wrapped/preview {did, year, refresh}`（3秒で切る）。bot server は生成の完了を待たずに状態を返す |
| キー | 本人の DID × 年。プレビューは本人の分だけなので閲覧者と対象は同じ人。上限32件（古いものから捨てる） |
| 生成 | `generateWrappedPreviewTexts`（`NagiWrappedFeature.ts`）。材料は本番と同じ `loadWrappedMaterial` → `buildWrappedStats` → `buildStoredReviewInput`、生成も本番と同じ `selectWrappedBuzzwords`（失敗したら空）→ `generateWrappedReview`。LLM のルート・配慮（`NAGI_WRAPPED_REVIEW` / `NAGI_WRAPPED_BUZZWORD`）・Ollama の options は本番と同じ。違いは保存しないことと、総評の再試行（本番は最大5回）をしないことだけ |
| single-flight | 同じキーで生成中なら、新しく始めずに `generating` を返す（`refresh` が来ても同じ）。ポーリングで作り直さない |
| 失敗 | 総評が書けなければ `failed` を覚え、`refresh` が来るまで書き直さない。30分終わらない生成も `failed`。bot server に届かないときも AppView は `failed` を返す（覚えるのは bot server だけなので、開き直すと bot server がまだ覚えていなければ作り始める） |
| 作り直し | `refresh=1` は `preview` が効いているときだけ効く。生成中でなければ作り直しを始め、終わるまでは前の結果（`generatedAt` も前のもの）を `generating` で返す。作り直しが失敗したら前の結果も出さず集計だけ |
| 公開後 | 公開時刻を過ぎた年の分は捨て、bot server も 409 で断る。AppView の判定（`seasonPreviewYear`）で公開後はプレビューの経路自体に入らないので、本番の結果に混ざらない |

応答の `previewGeneration` は `{ state: "generating" | "ready" | "failed", generatedAt? }`。書けた総評・流行語大賞は
通常と同じ `review` / `reviewLang` / `buzzwords` / `botActor` に入る。クライアントは `generating` のあいだだけ
`preview=1`（`refresh` なし）でポーリングし、`ready` / `failed` で止める。`refresh=1` は最初の1回だけ送り、
URL から取り除く（再読み込みのたびに作り直さない）。
