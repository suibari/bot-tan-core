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
  本番の結果テーブルへ保存しない。LLM の生成（総評・流行語大賞・おみくじの解説）も走らせない。
  応答は `Cache-Control: private, no-store`。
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
| ふりかえり | `getWrapped?actor=<本人>&preview=1` | 12/26 0:00 JST（`wrappedSnapshotAt`） | 本人の分だけ。結果の行があればそれ、無ければ `loadWrappedMaterial` + `buildWrappedStats`（packages/database/src/wrappedMaterial.ts、本番の生成と共有）でその場で集計。総評・流行語大賞は無し（`status: "ready"`、総評が書けなかったときと同じ形）。投稿が無ければ `empty`。他人の did は通常どおり 404。アクティビティ解析を止めていれば 404 |
| 初凪 | `getOmikujiBoard?preview=1` | 1/1 0:00 JST（`hatsunagiStartsAt`）。12月（JST）だけ翌年の回 | 翌年の盤面に、ダミーの結び目（`knots[].dummy: true` と `knots[].paper`）と引いたら出る紙の見本（`previewPaper`）を重ねる。`mine` は返さず、`drawOpen` は false。引く・結ぶは公開前は 403（Closed）のまま |
