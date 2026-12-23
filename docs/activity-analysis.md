# アクティビティ解析の ON/OFF（#407）

日記・感情グラフ・自分年表・ふりかえり・関心テーマ（トレンド）を、本人が1つのスイッチで止められる。
設定名は「アクティビティ解析」。既定は ON（既存・新規とも）。2026-12-23 の相談で決めた内容。

## 正本

`nagi.activity_analysis_pauses`（止めていた期間）。`ended_at` が null の行があるあいだは止めている。
スイッチの真偽だけでなく期間を残すのは、**止めていた期間に書いた投稿を、再開した後も解析しない**ため。
行は退会（`deleteAccountData`）でだけ消す。途中で記録を消す手段は用意しない。

Nagi の設定画面から切り替えるときは、期間を束ねない。止めるたびに1行で、件数の上限も置かない（space へ移した人の取り込みは下の「Spaces へ移した人」）。止めた時刻が過去の期間の開始時刻と同じ
（同じミリ秒の OFF→ON→OFF や、時計が戻ったとき）は、その行を開き直して止める。
止める・再開するは Nagi の利用登録（`nagi.registrations`）がある DID だけが受け付ける（`featureSwitches.ts`）。
行が際限なく増える問題（台帳259）はこれで閉じ、登録者本人が繰り返して行が増えるのは受け入れる
（2026-12-24 オーナー決定）。

判定と切り替えは `packages/database/src/activityAnalysis.ts` に集めた。

| 関数 | 使いどころ |
|---|---|
| `outsideActivityAnalysisPauses(did, at)` | 投稿を材料にする経路。止めていた期間の投稿を外す（列どうしの比較で、Date を渡さない） |
| `activityAnalysisActiveNow(did)` | 一覧から、いま止めている人を外す（ワーカーの選び出し） |
| `isActivityAnalysisPaused(did)` / `pausedActivityAnalysisDids(dids)` | 表示側で、結果を出さないか決める |
| `setActivityAnalysisEnabled(did, enabled)` | 本人の設定（putPreferences）からだけ呼ぶ |

投稿の時刻は `record_created_at`（日記の窓と同じ）。境界は「開始を含み、再開の時刻は含まない」。

## 止めたときに止まるもの

| 対象 | 止め方 |
|---|---|
| Nagi の日記（文章・称号） | `decideDiaryJobs` が止めている人の Nagi の投稿を数えない。決めた後に止めた分は `processNagiDiary` が skipped にする |
| 感情スコア | `NagiPostMoodWorker` が止めていた期間の投稿を採点しない（初めての気持ちの通知も出ない） |
| 自分年表 | 年表ワーカーが止めている人のジョブを取らない（ジョブは残り、再開したら作る）。手動の `/chronicle/run` は 409 |
| ふりかえり | 集計（sweep）と総評を作らない。材料から止めていた期間の投稿・リアクションを外す。`getWrapped` は本人にもシェア先にも 404、新しいシェアは 409（取り消しは受け付ける） |
| Bluesky からの感情グラフの引き継ぎ | 止めているあいだは開始を 409 で断る。止めた時点で途中なら残さずに取り消す。完了した分は残す |
| 関心テーマ（トレンド） | `NagiThemeWorker` が止めている人を選ばず、止めていた期間の投稿を材料にしない |
| 称号 | `getCurrentTitles` が止めている人の称号を返さない（Bluesky の日記・分析が書いた称号も） |
| プロフィールの関心タグ・ふりかえりのボタン | `getActorProfile` が返さない。名刺のタグは名刺の設定（#406） |
| ニュースのおすすめ理由 | `loadNewsGenres` が返さない |
| おたすけの日記参照・関心テーマ | `loadPostAssistMaterials` が材料にしない（ニュースの関心ジャンルの当たりも使わない） |
| ラジオの選曲の関心ラベル | `getNagiInterestLabels` が返さない |

どの結果も行は消さない。再開すると、それまでの記録がそのまま見える。

## 止めないもの

- **Bluesky の日記**（`is_diary`）。日記モードの人は、止めた日から Bluesky 側の日記に戻る
  （`decideDiarySurface` の `activityAnalysisPaused`）。
- 日記・年表の閲覧 API（本人だけのもの）。入口はクライアントが隠す。
- アドカレ・おやすみ紹介などの公開選出（#405 で再検討）。止めていた期間の投稿には感情スコアが
  付かないので、気分を条件にする選出からは自然に外れる。

## Spaces へ移した人（#421）

非公開データと設定を本人の space へ移した人は、`com.suibari.nagi.private.activityAnalysisPause`（1期間1レコード）が正本で、
この表は同期コピー。本人が space で期間を消す・縮めるのも受け入れる。重なる・隣り合う期間はまとめ、100期間を超えたら
古い側から1つに束ねる（落とさない）。詳しくは [atproto-spaces-migration.md](atproto-spaces-migration.md) 2.5。

## 設定の受け渡し

`getPreferences` は `featureSwitches: { activityAnalysis: boolean }`（全キー）を返す。`putPreferences` は
`featureSwitches` に変えたいキーだけを送る。知らないキー・真偽値以外は 400。キーごとの保存先は
`apps/nagi_appview/src/services/featureSwitches.ts` の表に登録する。#405・#406 のスイッチもここへ足す。

止めているあいだは、ふりかえりの未読（`wrappedReadyYear`）も返さない。

## デプロイ

新しい表は `drizzle:push` の追加だけ（#350 の移行に後から吸収する）。AppView・bot より先に DB を更新する。
