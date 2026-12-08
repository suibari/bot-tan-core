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
  └ 128px・48色に落として done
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
- 2026-12-08 の試作で直した点:
  - パジャマは「ベッドにいる」か「本文にパジャマ・ルームウェアとある」ときだけ。家にいるだけで
    パジャマにすると、昼の FreeTime までパジャマになった。
  - モルフォに触る動作は action でも名前で呼ばせる。「a dog」と書くと同伴者の文と合わせて犬が2匹になった。
  - 思い浮かべているだけの相手は同伴者にしない（「ラテちゃんとどこへ行こうか考えている」）。
- 背景はマゼンタ。ラテちゃん（ピンクの髪）がいるときだけ緑。cutout の conflict が 0.05 を超えたら
  もう一方の色で1回だけ撮り直す（絵文字生成と同じ）。
- 画風は MOSS SFT + `moss-suibari-v1-000006`（1.0）。素の MOSS のほうがジト目は残るが、
  オーナーの好みで suibari にした（2026-12-08）。

## ドット絵化

生成したままの絵はドット絵「風」で、ピクセルの格子が揃っておらず、ぼかしも残る。

1. cutout は縮めずに抜くだけ（`max_side: 1024`）。サイドカーの縮小は LANCZOS でにじむ。
2. 余白を詰め、長辺 128px へ面積平均で縮める（alpha で重み付けし、透明部分の色を縁へ混ぜない）。
3. alpha を二値にし、メディアンカットで48色へ減色する。
4. 128x128 の下揃え・左右中央に置く。

48px では顔が潰れ、64px でもぎりぎりだった。96px・32色は右ペイン（300px）で2.6倍になり、粗く、
ドットの大きさも揃わなかった。128px なら2倍（256px）の整数倍で収まる。160px まで上げると普通の縮小
イラストに近づき、ドット絵の味が薄れる。表示側は `image-rendering: pixelated` で2倍に拡大する。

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
