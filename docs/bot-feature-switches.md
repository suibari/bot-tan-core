# botたんの自動機能の ON/OFF（#405）

botたんが本人に頼まれずに行う機能のうち、止める手段の無かったものに ON/OFF を付けた。
既定は全部 ON（既存・新規とも）。2026-12-23 のオーナー決定に沿う。アクティビティ解析（#407）は
[activity-analysis.md](activity-analysis.md)。

## 正本

`affirmative_bot.feature_opt_outs`（`did`, `feature`, `created_at`、主キーは `(did, feature)`）。
**行があれば止めている。行が無ければ ON。** DID 単位なので、動画選出は Nagi と Bluesky の両方に効く。

判定と切り替えは `packages/database/src/botFeatureSwitches.ts` に集めた。`feature` の値は
nagi-lexicon の `NAGI_FEATURE_SWITCHES` のキーと同じ文字列。CHECK 制約は付けていない
（スイッチを足すたびに制約を付け替えて `drizzle:push` を止めないため。値はコードで検める）。

| 関数 | 使いどころ |
|---|---|
| `isBotFeatureEnabled(did, feature)` | 1人ぶんの判定 |
| `botFeatureEnabledFor(didColumn, feature)` | 一覧から止めている人を外す（相関サブクエリ。Date を渡さない） |
| `botFeatureDisabledDids(dids, feature)` / `disabledBotFeatures(did)` | まとめて引く |
| `setBotFeatureEnabled(did, feature, enabled)` | 本人の設定（Nagi の putPreferences）からだけ呼ぶ |
| `deleteNagiBotFeatureSwitches(did, tx)` | 退会（`deleteAccountData`）。動画選出は残す |

## Spaces へ移した人（#421）

非公開データと設定を本人の space へ移した人は、`com.suibari.nagi.private.featureSwitch`（1スイッチ1レコード）が正本で、
この表は同期コピー。判定は変わらず表を見る。取り込みは切り替わったスイッチだけを `services/featureSwitches.ts` の書き込みに通す。
移した人からの ON は 409（space へ書いてもらう）、OFF は同期の失敗に備えて受け付ける。詳しくは
[atproto-spaces-migration.md](atproto-spaces-migration.md) 2.5。

## 設定の受け渡し

Nagi は `getPreferences` / `putPreferences` の `featureSwitches`（#407 と同じ口）。キーは
`drawingGift` / `postAssist` / `autoReaction` / `radio` / `spacesBadge` / `videoSelection` / `businessCard`（#406） / `homeDigest`（#423、おるすばんbotたん）。
保存先の登録は `apps/nagi_appview/src/services/featureSwitches.ts`。

切り替えの入口は Nagi の設定画面だけ。Bluesky の依頼文では切り替えない（2026-12-23 オーナー決定）。
Bluesky 側の動画の候補は実質サブスク（botたんのファン）だけなので、止めたい人には Nagi に登録して
設定してもらう。止めた人の投稿は、Nagi・Bluesky のどちらの候補からも外す。

## 止めたときに止まるもの

| スイッチ | 止まるもの | 場所 |
|---|---|---|
| `drawingGift` | 気持ちが大きく動いた投稿への贈り物の絵。積む前・判定（LLM）の前・投稿の直前の3か所で見るので、待っている間や描いている間に止めた分も投稿しない（枠は返す） | `nagiDrawing.ts`（`enqueueNagiDrawingGift`・`processNagiDrawingJob`・`drawAndPublish`） |
| `postAssist` | おたすけbotたん（`generatePostAssist` は 409 `post_assist_disabled`）と絵文字の候補（`suggestEmojis` は空を返す）。古いクライアント向け。新しいクライアントは呼ばない | `services/postAssist.ts`・`services/emojiSuggest.ts` |
| `autoReaction` | 最初の1件のリアクション。返信前・ゼンカツ総評後・ようこその絵文字のどれも | `nagiAutoReaction.ts` の `authorSkipReason`（台帳には積まない） |
| `radio` | 自動選曲。放送の対象（`getNagiRadioAudience`）から外し、`generateNagiRadioForUser` でも見る。過去の選曲・コメントは残す。表示（メニュー・ペイン）はクライアント | `packages/database/src/index.ts`・`NagiRadioWorker.ts` |
| `spacesBadge` | ナビの Space の「開催中」の印。サーバは保存するだけで、出し入れはクライアント | — |
| `videoSelection` | 夜の動画（bot-tan-youtuber）の紹介候補。Nagi・Bluesky の両方 | bot-tan-youtuber `shorts/pipeline.py` の候補 SQL |
| `businessCard` | 名刺（#406）。候補を作らず、今の名刺（ひとこと・人物検索の埋め込みを含む）も出さない。再開しても前の名刺は戻らない。切り替えは `setBusinessCardEnabled` を通す | [business-card.md](business-card.md) |
| `homeDigest` | おるすばんbotたん（#423）。作らず、Push も送らない。止めると開いている要約を消す（「わかった」の位置は残す） | [home-digest.md](home-digest.md)・`services/featureSwitches.ts` |

止めないもの:

- 依頼のお絵描き（本人が頼んだもの）。
- 返信確率（今までどおり別の設定）。返信確率 0% でもプレゼントが ON なら贈る。
- ニュース表示、公開選出（アドカレ・おやすみ紹介など）、ゼンカツ部長賞。

## 退会

Nagi の全データ削除では、Nagi だけの機能の行を消す。動画選出は Bluesky の投稿にも効く
設定なので残す（消すと、本人が止めた Bluesky の投稿がまた動画の候補に入る）。

## 本番 DB への適用

新しい表は `drizzle:push` の追加だけ（#350 のベースラインには後から吸収する）。手で入れる場合:

```sql
CREATE TABLE affirmative_bot.feature_opt_outs (
    did text NOT NULL,
    feature text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT feature_opt_outs_did_feature_pk PRIMARY KEY (did, feature)
);
```

表が空のあいだは全員 ON（今と同じ）。bot-tan-youtuber は表が無ければ除外を飛ばす（誰も止めていないのと同じ）。
