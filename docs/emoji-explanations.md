# カスタム絵文字の解説（botたんのひとこと）

nagi_client issue #480・#481。カスタム絵文字に、botたんが書いた短い解説を日本語と英語で付ける。
クライアントはリアクションバーと投稿本文の絵文字にホバー（タッチは長押し）したときに出し、
えもじずかんでは一覧に添える。仕様の正本は nagi_client の OpenSpec（EMOJI-09・EMOJI-11・API-32・API-33）。

## 何をどこに持つか

| 置き場所 | 中身 |
| --- | --- |
| `nagi.emojis.explanation_ja` / `explanation_en` | 解説。ja は40字前後、en は読み（ローマ字）と意味を含む120文字前後 |
| `nagi.emojis.explanation_cid` | 解説を書いたときの cid。今の cid と違えば返さず、書き直す |
| `com.suibari.nagi.getEmojiExplanations` | URI（最大50件）を渡すと、解説のある絵文字の分だけ返す。認証不要、公開キャッシュ5分 |
| `com.suibari.nagi.getEmojiGuide` | 判定 allow の絵文字を無作為に返す（解説ありを先、既定30・上限60）。回数・順位は返さない。認証不要、公開キャッシュ60秒 |

解説を書くのも返すのも、判定が allow の絵文字だけ（`suggestableEmoji`。判定待ち・label・reject・成人向け・
全体非表示・作者単位の全体非表示を除く）。判定は後から変わりうるので、返すときにも毎回確かめる。
ミュートは本人の設定なので AppView では除かず、クライアントが除く。

## 生成（EmojiExplainWorker）

`apps/nagi_appview/src/ingest/emojiExplainWorker.ts`。indexer で回る。

- 拾う条件：allow、`search_text_cid = cid`（EmojiCaptionWorker の読み取りが今の画像で済んでいる）、
  `explanation_cid IS DISTINCT FROM cid`。新しい順。ジョブ表は持たない。
- 材料：名前・alt・search_text（画像の文字・絵柄・連想語）・画像。生成は `explainEmoji`
  （`packages/bot_brain/src/ai/explainEmoji.ts`、ルート `NAGI_EMOJI_EXPLAIN`、ローカル Ollama 固定）。
- 1 tick で2件、15秒間隔、直列。共有の Ollama なので並列にしない（AGENTS.md「定期ワーカーの回し方」）。
- 出力の検証：長さ、日本語・英語の混入、別の文字体系（Gemma の量子化モデルで起きる）、URL・@・#、
  絵文字記号、敬語、英語で読みを意味の代わりに繰り返すもの。崩れたら3回まで書き直させ、それでも
  だめなら保存せずにバックオフで後回し。崩れた解説を見せるより、解説なし（`:名前:` だけ）のほうがよい。
- 元ネタが確かでないときは触れないようにプロンプトで指示している。間違いがあっても第1版は直す導線を
  作らない（オーナー決定、2026-12-20）。

### バックフィルの見積もり

ローカルの gemma-4-12B で1件あたり実測 約1.5〜2秒（2026-12-20、読み取り込みの試行で約3.5秒）。
本番の allow 絵文字が千件強なら、15秒に2件で 約2時間。返信生成と同じ Ollama に順番待ちで入る。

## デプロイ

main へのマージで deploy.sh が `drizzle:push`（列の追加）と Lexicon の公開を行う。手動なら
`packages/database/drizzle/0123_nagi_emoji_explanations.sql`。列を足す前に新しい AppView が起動すると
解説のワーカーと API が失敗するので、DB → AppView の順にする（deploy.sh はこの順）。

クライアントは AppView より先に出しても壊れない。解説の照会が失敗したら解説なし（`:名前:` だけ）として
扱い、えもじずかんは取得できなかった案内を出す。

## 試すとき

本物の Ollama で数件だけ書いて確かめる（DB には書かない）。

```sh
cd apps/nagi_appview
npx tsx --env-file=../../.env scripts/sampleEmojiExplanations.ts \
  --appview https://nagi-api.suibari.com --out /tmp/emoji-explain.json sugomi owata konbanwa
```

公開の `searchEmojis` から名前で引き、ワーカーと同じ順に読み取り → 解説を回す。呼び出しの間は
`--gap-ms`（既定4秒）空ける。
