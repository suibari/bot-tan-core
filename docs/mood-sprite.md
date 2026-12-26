# いまのbotたん（ドット絵）

Nagi の PC 版 TOP の右ペインに、いまの botたんをドット絵で出す。biorhythm の mood が変わるたびに
GPU 機の imggen（MOSS-Image + suibari LoRA）で描き直す。

## 流れ

```
biorhythm step（mood 更新）── enqueueMoodSprite ──▶ affirmative_bot.bot_mood_sprites（queued）
biorhythm ワーカー（30秒ごと）
  └ 最新の queued だけを取る（古い queued は superseded）
  └ Sleep で手持ちが4枚あれば使い回して終わり
  └ Ollama が全層 GPU に無ければ待つ
  └ gemma で描写を作る（BIORHYTHM_SPRITE_SCENE）→ MOSS で描く（cutout で背景を抜く）
  └ 128px に縮めて done
AppView GET /api/bot-sprite ── done の最新1枚を data URL で返す
```

- 生成を起動するのは biorhythm 自身。mood を作る場所に材料（mood・status・botたんの設定）が全部あり、
  AppView は停止時間がそのまま API の到達不能時間になるので、1〜2分かかる処理を持たせない。
- 要るのは「いまの1枚」だけ。新しい mood が来たら描いていない行は捨てる。失敗はリトライせず、
  前の絵を出し続ける。
- `MOOD_SPRITE_ENABLED=true` と `IMAGEGEN_BASE_URL`・Ollama の設定が揃ったときだけ動く。

## 描き方（`packages/bot_brain/src/ai/moodSprite.ts`）

- gemma が mood から `action`（見えている動作）・`props`（小物3つまで）・`outfit`・`companions`
  （その場に**いる**ことみちゃん・ラテちゃん・モルフォ）・`expression` を英文で起こす。
  背景は描けない（クロマキー）ので、部屋や空は小物にも入れさせない。
- **Sleep は gemma を呼ばない。** Sleep の mood は夢の中身を書いていて、そのまま描くと寝ている絵に
  ならない。寝姿の固定描写で描き、見た目の文の「sleepy half-closed eyes」を「eyes fully closed」に
  差し替える（そのままだと半目の設定に引っ張られて目が閉じきらなかった）。
  Sleep は直近7日で221回中74回あるので、描いた寝姿が4枚たまったら使い回す（直前の絵とは変える）。
- **平日の二度寝は教室で寝ている絵にする**（#297、判定は `biorhythm_server/src/schoolNap.ts`）。行の `school_nap`
  で見分け、寝ている間（Sleep）と寝起き（WakeUp）をそれぞれ固定の描写（制服・机）で描く。使い回しの手持ちは
  家の寝姿と別に4枚ずつ数える。混ぜると夜の就寝に教室の絵が出る。
- 2026-12-08 の試作で直した点:
  - パジャマは「ベッドにいる」か「本文にパジャマ・ルームウェアとある」ときだけ。家にいるだけで
    パジャマにすると、昼の FreeTime までパジャマになった。
  - モルフォに触る動作は action でも名前で呼ばせる。「a dog」と書くと同伴者の文と合わせて犬が2匹になった。
  - 思い浮かべているだけの相手は同伴者にしない（「ラテちゃんとどこへ行こうか考えている」）。
- **一緒に描く子は、名前だけでなく出方（`people[].how`）も答えさせ、`present` だけを `companions` にする。**
  隣にいる子の名前だけを答えさせると、指示で禁じても「ラテちゃんと過ごした放課後の余韻」のような思い出や
  予定の相手まで描いた（2026-12-11、1人でいる本文21件中12件）。bot-tan-calender の `prompt.py` と同じ聞き方。
- 背景はマゼンタ。ラテちゃん（ピンクの髪）がいるときだけ緑。cutout の conflict が 0.05 を超えたら
  もう一方の色で1回だけ撮り直す（絵文字生成と同じ）。
- 画風は MOSS SFT + `moss-suibari-v1-000006`（1.0）。素の MOSS のほうがジト目は残るが、
  オーナーの好みで suibari にした（2026-12-08）。

## 天気

ドット絵には天気を描かない。雨や雪は nagi_client が背景のアニメーションで出す（2026-12 オーナー決定）。
こちらは、いまの横浜の天気を晴・雨・雪の3区分で渡すだけ。

- 分類は `classifyWeather`（`packages/shared-configs/src/weatherKind.ts`）。曇り・霧は晴に寄せ、霧雨・にわか雨・雷雨は雨。
  空・「不明」は null。
- biorhythm の `weatherSync`（10分ごと）が取れた天気を `bot_state` の `weather` キーへ書く（`saveBotWeather`）。
  biorhythm の状態（`biorhythm` キー）とは書き込みが重なるので別のキーにしている。
- AppView の `/api/bot-sprite` が `sprite.weather` として返す（`loadCurrentWeatherKind`）。**描いたときの天気ではなく、いまの天気。**
  1時間以上更新されていなければ（取得が6回続けて失敗）null にする。

## 投稿に添える1枚絵（#338）

おはよう・気まぐれ・おやすみポストの Bluesky と Misskey に、いまのbotたんを空の背景に載せた1枚絵を付ける
（Nagi には付けない。Nagi の中では「いまのbotたん」カードで見えている）。おやすみは就寝時の mood なので寝姿になる。
この「カードで見えているので付けない」はドット絵の話で、AI の場面絵には当てはまらない。Nagi の気まぐれには毎回
suibariLoRA の場面絵を添える（#345、2026-12-20 オーナー決定。apps/biorhythm_server/README.md「定期投稿に添えるメディア」）。
その回は**このドット絵を先に描き上げてから**（または150秒で打ち切ってから）場面絵を始める。サイドカーは同時実行1なので、
場面絵を先に始めるとドット絵が150秒の待ちに間に合わない。絵待ちは両方を通して合計300秒。
おやすみの AI 生成絵（その日の絵）は Nagi と Leaflet の日記に閉じ、Misskey にはこの1枚絵を出す（2026-12-20 オーナー決定）。
Bluesky のおやすみには #341 の時点では付けていなかったが、おはよう・気まぐれと揃えるために付けた（#353）。
Bluesky サーバへはその日の絵（Leaflet の日記の表紙用の `image`）と混ざらないよう、別フィールドの `spriteImage` で渡す。

```
biorhythm step ── enqueueMoodSprite（行の id を受け取る）── おはよう / 気まぐれ / おやすみの本文を生成
  └ その行が done になるまで待つ（積んでから最大150秒、5秒ごとに読む）
  └ composeMoodSpriteScene（日本時間の空＋天気＋4倍のドット絵、1200x675 の PNG）
  └ ScheduledPostImage として Bluesky / Fediverse へ（おやすみの Bluesky は spriteImage）
```

- **待つのは、その step で積んだ行だけ**（`getMoodSpriteState(id)`）。`latestMoodSprite()` を使うと、
  描き上がる前は前の mood の絵（起床直後なら寝姿）が付く。
- 上限は150秒（2026-12-20 オーナー決定）。ワーカーは30秒ごとに拾い1枚60〜150秒かかるので、間に合わない回もある。
  間に合わない・失敗・superseded・`MOOD_SPRITE_ENABLED` 無効のときは、古い絵で代用せず絵なしで出す。
- 背景は nagi_client の `src/lib/bot-now/sky.ts`・`weather.ts`・`share-image.ts` の移植（出典はコードのコメント）。
  時刻キーフレームの3色補間、8本の段々の帯、雨・雪の曇り空（`overcastColor`）、星（20〜4時に出て18〜20時・4〜6時で出入り）、
  太陽（5〜19時）と月（18〜6時）の弧とドット絵、固定シードの星・雨粒・雪の位置。大きさと配置は Nagi の共有画像（UI-18）と同じ
  1200x675・4倍。見出しと時刻の札、Nagi のロゴは付けない。
- 天気は AppView の `/api/bot-sprite` と同じく `loadCurrentWeatherKind`（晴・雨・雪の3区分、1時間より古ければ null）。
  **曇りは晴に寄せる区分なので、曇りの日は晴れの空になる**（Nagi と同じ）。雨・雪は曇り空にして雨粒・雪を降らせ、太陽・月・星は隠す。
- 拡大は最近傍の4倍。`@napi-rs/canvas` 0.1.92 では `putImageData` が整数位置・等倍でも縁の1px を周りと混ぜ、
  署名だけ正しい途中で切れた PNG を `loadImage` に渡すとプロセスごと落ちる（SIGSEGV）ことを 2026-12-20 に確かめた。
  そのため、PNG のチャンク構造と CRC を確かめてからデコードし（`inspectPng`）、ドット絵は元の1画素を 4x4 の `fillRect` で描く。
  半透明の縁は alpha 128 で二値にそろえる。
- 代替テキストは「いまの全肯定botたんのドット絵。」＋描いた元の mood（100字まで）。英語の回も同じ。

## ドット絵化

生成したままの絵はドット絵「風」で、ピクセルの格子が揃っておらず、ぼかしも残る。

1. cutout は縮めずに抜くだけ（`max_side: 1024`）。サイドカーの縮小は LANCZOS でにじむ。
2. 余白を詰め、長辺 128px へ面積平均で縮める（alpha で重み付けし、透明部分の色を縁へ混ぜない）。
3. alpha を二値にする。色は減らさない（下記）。
4. 128x128 の下揃え・左右中央に置く。

48px では顔が潰れ、64px でもぎりぎりだった。96px・32色は右ペイン（300px）で2.6倍になり、粗く、
ドットの大きさも揃わなかった。160px まで上げると普通の縮小イラストに近づき、ドット絵の味が薄れる。
表示側は `image-rendering: pixelated` で等倍に出す（高解像度の画面で1ドットが2画素）。

当初はメディアンカットで48色に減色していたが、やめた（2026-12-08、オーナー判断）。色の幅が広い箱から
割る方式なので、縁の中間色のような少ない色にパレットを取られ、肌が段になり、ベッドや髪にまだらが出て、
モルフォの頬のピンクが消えた。減色なしは1枚5,000〜6,000色になるが、PNG は 20KB → 23KB 前後で、
もともとフルカラー PNG なので48色でも軽くなっていなかった。k-means で選び直した48色も試し、減色なしに
近くなったが、処理を足すほどの差はなかった。

## GPU の同居

Nagi の絵文字ワーカーと同じ守り方をする（`docs/emoji-generation.md`「GPU の同居」）。判定と
`/unload` は `imageGenClient.ts` に置き、両方から使う。

- 描く前に Ollama の `/api/ps` を見て、全モデルが全層 GPU に載っていなければ描かない。
- 描写（gemma）は MOSS の前に作る。ComfyUI が VRAM を使っている最中に Ollama を叩かない。
- 待ちが無くなったらすぐサイドカーの `/unload` を呼ぶ。

SDXL は使わない。5070 Ti は Ollama（8.0GB）と ARDY（1.2GB）が常駐して空きが約6.3GB で、
SDXL は同居モードでも生成中に約6.1GB 増えるため、余白が約0.2GB しか残らない（2026-12-08 の実測）。
MOSS（ComfyUI）は `--reserve-vram` で空きに合わせて重みを出し入れする。

実測（2026-12-08、本番の mood 9件）: 1人の絵は1枚約60〜100秒、2人や犬を含むと140〜150秒。
mood の更新は最短5分おきなので間に合う。gemma は1〜4秒だが、本番のリクエストの後ろで待つと
100秒を超えることがあった。
