import { isOllamaConfigured, ollamaChat } from "../ollamaChat.js";
import { prepareModelImages } from "./imagePreprocess.js";
import type { GeneratedImage } from "./imageGenClient.js";

/**
 * 生成した絵の「腕の付き方」を、投稿する前に常駐の gemma で見る。
 *
 * ## 経緯
 * 2026-10-01 の Nagi お絵描きで、腕が反対側の肩から胸を横切って生え、もう片方の腕が
 * 消えている絵がそのまま投稿された。negative prompt の `bad anatomy` は確率を下げるだけで、
 * 出たものを止めはしない。投稿した絵は取り消せないので、出口で1枚ずつ見る。
 * おやすみポスト・お絵描き（Bluesky / Nagi）はすべて generateImage を通るので、ここで全部に効く。
 *
 * ## 何を聞くか（2026-10-02 実測、gemma-4-12B、本番の直近16枚）
 * 最初は「破綻を種類別に列挙させる」形にしたが、**16枚全部を不合格にした。**
 * クレヨン画風のミトン状の手を毎回 `malformed_hand` と読み、肝心の腕の左右逆は捉えなかった。
 *
 * 腕1本ずつ「どちらの肩から出て、手がどちらに来るか」を辿らせる形に変えると、
 * 不合格3枚（問題の絵、同じ型でマグを持つ絵、脚が1本の走る絵）はすべて目視でも破綻で、
 * 残り13枚に誤検出は無かった。1枚 3 秒前後。手の形や指の本数は聞かない（画風で必ず誤検出する）。
 *
 * ## 全体像だけを送る
 * 腕の繋がりは全体を見ないと分からない。タイルを足すと局所の手の形に引っ張られる。
 * 上の実測も全体像1枚で取った。
 *
 * ## 迷ったら落とす
 * 検査が失敗した（Ollama が落ちた・JSON が壊れた）ときも不合格に倒す。見逃した絵は
 * 取り消せないが、描かなかった絵は「描けなかった」で済む（judgeDrawing.ts と同じ方針）。
 *
 * 書かせる言葉がある絵では、腕の後に文字も見る（inspectImageText、下の「書かせた文字の検査」）。
 * そのあと、頼んでいない文字（謎の文字）が無いかを全部の絵で見る（inspectStrayText、下の「謎の文字の検査」）。
 */

export type ImageInspection =
  /** texts: 文字の検査で gemma が写した言葉。書かせる言葉が無い絵では入らない。 */
  | { ok: true; skipped?: true; texts?: string[] }
  /** inspectionFailed: 絵ではなく検査が駄目だった。描き直しても同じなので描き直さない。 */
  | { ok: false; reasons: string[]; inspectionFailed?: true };

const SIDE = ["viewer_left", "viewer_right", "hidden"] as const;
const HAND_SIDE = ["viewer_left", "viewer_right", "center", "hidden"] as const;

const ARM_SCHEMA = {
  type: "object",
  properties: {
    visible: { type: "boolean" },
    shoulder_side: { type: "string", enum: SIDE },
    hand_side: { type: "string", enum: HAND_SIDE },
    crosses_body: { type: "boolean" },
    occluded_by: { type: "string" },
  },
  required: ["visible", "shoulder_side", "hand_side", "crosses_body", "occluded_by"],
};

const INSPECT_SCHEMA = {
  type: "object",
  properties: {
    right_arm: ARM_SCHEMA,
    left_arm: ARM_SCHEMA,
    arm_count: { type: "integer" },
    verdict: { type: "string", enum: ["ok", "wrong"] },
  },
  required: ["right_arm", "left_arm", "arm_count", "verdict"],
};

/** 文言は実測した形のまま。変えたら scripts 側で直近の絵を流し直すこと。 */
const INSPECT_SYSTEM = `You check AI-generated anime illustrations for one specific defect: arms attached to the wrong side of the body.
For the main character, trace each arm carefully from the shoulder, along the sleeve, to the hand. Use the character's own left/right (her right arm is on the viewer's LEFT when she faces the viewer).
For each of her arms report:
- visible: is any part of this arm drawn?
- shoulder_side: which side of her torso the sleeve starts from, as seen by the viewer ("viewer_left", "viewer_right", "hidden")
- hand_side: where the hand of that arm ends up ("viewer_left", "viewer_right", "center", "hidden")
- crosses_body: does the sleeve travel across the front of her chest to the other side?
- occluded_by: if the arm is not visible, what covers it (hair, object, frame, other body part) or "nothing"
Then set verdict:
- "wrong" if a sleeve starts from one shoulder and its hand appears on the other side while the other arm is missing with nothing covering it, if an arm grows from the wrong place, or if there are more than two arms.
- "ok" otherwise. Crayon/simple drawing style, mitten-like hands and hands hidden behind objects are fine.`;

type RawArm = { shoulder_side?: unknown; hand_side?: unknown };

const describeArm = (name: string, arm: RawArm | undefined) =>
  `${name}: ${String(arm?.shoulder_side ?? "?")} -> ${String(arm?.hand_side ?? "?")}`;

/**
 * 検査の JSON を合否にする。Ollama を起こさずにテストするため切り出してある。
 * 判定できない形はすべて不合格に倒す。
 *
 * arm_count は合否に使わない。人物が2人いる絵で全員ぶんを数えることがある（実測で4）。
 */
export function judgeImageInspection(parsed: unknown): ImageInspection {
  const value = parsed as { right_arm?: RawArm; left_arm?: RawArm; verdict?: unknown } | null;
  if (value?.verdict === "ok") return { ok: true };
  if (value?.verdict !== "wrong") return { ok: false, reasons: ["inspection result was malformed"] };
  return {
    ok: false,
    reasons: [describeArm("right_arm", value.right_arm), describeArm("left_arm", value.left_arm)],
  };
}

/** `IMAGEGEN_INSPECT=0` で検査を止める。module scope で読まない（dotenv より先に評価されるため）。 */
export function isImageInspectionEnabled(): boolean {
  return process.env.IMAGEGEN_INSPECT?.trim() !== "0";
}

/**
 * 不合格のとき描き直す回数。腕・宛名・謎の文字で共通。GPU を占有するので最大2に抑える。
 * 既定2（#327 のオーナー決定）。謎の文字の検査を足すと1回目の描画の 55〜58% が落ちるため、
 * 1回では絵が添えられる割合が 66〜70% まで下がる（下の「謎の文字の検査」の試算）。
 */
export const DEFAULT_IMAGE_INSPECTION_REDRAWS = 2;

export function imageInspectionRedraws(): number {
  const raw = process.env.IMAGEGEN_INSPECT_REDRAWS?.trim();
  if (!raw) return DEFAULT_IMAGE_INSPECTION_REDRAWS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_IMAGE_INSPECTION_REDRAWS;
  return Math.min(Math.floor(value), 2);
}

/**
 * 腕 → 書かせた言葉（あれば）→ 謎の文字、の順に見る。前で落ちたら後ろは呼ばない。
 * 3つは別々の呼び出しにする（設問を混ぜると精度が落ちる。下の「書かせた文字の検査」）。
 *
 * @param options.words 絵に書かせた言葉（buildMossImagePrompt の words）。あれば言葉が正しく読めるかを
 *                      見て（inspectImageText）、謎の文字の検査ではその言葉を数えない。
 */
export async function inspectGeneratedImage(
  image: GeneratedImage,
  options: { words?: string } = {},
): Promise<ImageInspection> {
  const arms = await inspectImageArms(image);
  if (!arms.ok || arms.skipped) return arms;
  let texts: string[] | undefined;
  if (options.words && isTextInspectionEnabled()) {
    const written = await inspectImageText(image, options.words);
    if (!written.ok) return written;
    texts = written.texts;
  }
  if (!isStrayTextInspectionEnabled()) return texts ? { ok: true, texts } : { ok: true };
  const stray = await inspectStrayText(image, options.words);
  if (!stray.ok) return stray;
  return texts ? { ok: true, texts } : { ok: true };
}

async function inspectImageArms(image: GeneratedImage): Promise<ImageInspection> {
  if (!isImageInspectionEnabled()) return { ok: true, skipped: true };
  if (!isOllamaConfigured()) {
    console.warn("[WARN][IMGGEN_INSPECT] Ollama が未設定なので絵の検査をしない。");
    return { ok: true, skipped: true };
  }
  try {
    const prepared = (await prepareModelImages(image.data, image.mimeType, { strict: true }))
      .filter((item) => item.kind === "whole");
    if (!prepared.length) return { ok: false, reasons: ["image could not be decoded"], inspectionFailed: true };
    const raw = await ollamaChat(
      "BSKY_IMAGE_INSPECT",
      [
        { role: "system", content: INSPECT_SYSTEM },
        {
          role: "user",
          content: "Inspect this illustration.",
          images: prepared.map((item) => item.data),
        },
      ],
      { maxTokens: 600, temperature: 0, timeoutMs: 120_000, format: INSPECT_SCHEMA },
    );
    return judgeImageInspection(JSON.parse(raw || "null"));
  } catch (error) {
    console.warn("[WARN][IMGGEN_INSPECT] 絵の検査に失敗した。不合格として扱う:", error);
    return { ok: false, reasons: ["inspection failed"], inspectionFailed: true };
  }
}

/*
 * ## 書かせた文字の検査（#327）
 *
 * ### 経緯
 * 2026-12-17 の Nagi の贈り物で、ケーキのプレートに書かせた「〜ちゃんへ」の名前が崩れたまま投稿され、
 * 通報で非表示にした。文字まわりは生成前の予防（writableWords の20文字制限、引用符・絵文字を外す、
 * 書かせる言葉以外の引用を落とす）しかなく、崩れた文字は腕の検査を素通りしていた。
 *
 * ### 何を聞くか（2026-12-18 実測、gemma-4-12B、10/01〜12/17 に投稿した宛名入りの贈り物 124 枚）
 * 目視の正解: 言葉が正しい 117 枚、崩れ 5 枚（濁点・半濁点の付け違い3・紙吹雪で字が欠け1・本件1）、
 * 判別不能 2 枚（半濁点がかすれていて「ひ」か「ぴ」か読めない。数えない）。
 *
 * 最初は**期待する言葉を見せずに書き写させた**（期待に引っ張られて「読める」と答えるのを避けるため）。
 * 正しい 117 枚のうち 51 枚を落とした（43.6%）。ば→ぱ、ぃ の脱落、ベ→ペ、「へ」の脱落を毎回起こし、
 * 謎の文字を延々と書き写して JSON が途中で切れた。しかも半濁点の欠けた「〜ハパさんへ」を「〜パパさんへ」と
 * 直して通した。見せなくても、ありそうな言葉へ寄せて読む。
 *
 * 言葉を見せて「その言葉が描いてあるとおりに写せ、違う字は ? にせよ」と校正させる形に変えると
 * （合否は下の「合否」のとおり、写した文字との照合）:
 *
 * | 送る画像 | 誤検出（正しい絵を落とす） | 見逃し（崩れを通す） | 1枚 |
 * |---|---|---|---|
 * | 全体＋タイル（採用） | 7/117（6.0%） | 2/5 | 平均 1.9 秒、最大 3.2 秒 |
 * | 全体1枚 | 10/117（8.5%） | 1/5 | 中央値 1.1 秒 |
 *
 * 本件の絵はどちらでも不合格（名前の前半を別の字に読む）。
 * 見逃しは濁点・半濁点の違い（すいばり→すいぱり、パパ→ハパ）で、gemma はこの字形の ば と ぱ を
 * 読み分けられない（書き写しでは正しい「すいばり」8枚すべてを「すいぱり」と読んだ）。
 * 誤検出も同じ種類の読み違い（ベ→ペ、ぴ→び、「へ」の脱落、兎→兔）と、小さい文字の見落とし。
 * temperature 0 でも流すたびに1〜2枚入れ替わる（誤検出の枚数は2回とも7）。
 * タイルを採ったのは誤検出が少ないため。全体1枚は小さい文字（コントローラーや名札）を見つけられない。
 *
 * 成功率への影響（試算）: 本番の腕の検査は1回目を 10/153 落としている。1回あたりの合格率は
 * 腕 0.935 × 文字 0.919（124 枚中 114 枚合格）＝ 0.86 になり、描き直し1回込みで絵が添えられる割合は
 * 99.6% → 98.0%。描き直しは 6.5% → 14% の描画で起き、そのぶん GPU と Ollama を使う。
 * 崩れた宛名が投稿される割合は 5/122 → 2/122 程度になる。
 *
 * ### 全体＋タイルを送る
 * 小さい文字の読み取りが戻るのはタイルを足したときだけ（AGENTS.md「画像の実効解像度」）。
 * 腕の検査は局所に引っ張られるので全体像だけのまま。
 *
 * ### 合否
 * gemma が写した文字（seen）を NFKC で揃え、空白・記号を除いたものに、同じく揃えた言葉が丸ごと
 * 含まれていれば合格。1文字違いも不合格（2026-12-18 オーナー決定）。verdict はログに残すだけで
 * 合否には使わない（写した文字が言葉どおりなのに "different" と付けることがある）。
 * 言葉以外の文字（吹き出し、背景の謎の文字）では落とさない（2026-12-18 オーナー決定）。
 *
 * 言葉以外の文字があるかも同じ呼び出しで聞いてみた（other_writing）が、それだけで紙吹雪に欠けた宛名を
 * 通すようになり（見逃し 3/5、誤検出 8/117）、24 枚に「ある」と答えた。校正の精度を下げるので聞かない。
 */

/** `IMAGEGEN_INSPECT_TEXT=0` で文字の検査だけを止める。`IMAGEGEN_INSPECT=0` なら腕ごと止まる。 */
export function isTextInspectionEnabled(): boolean {
  return process.env.IMAGEGEN_INSPECT_TEXT?.trim() !== "0";
}

/** maxLength は謎の文字を写し続けて JSON が切れるのを防ぐ（書き写し版の実測で 124 枚中 5 枚切れた）。 */
const TEXT_SCHEMA = {
  type: "object",
  properties: {
    seen: { type: "string", maxLength: 60 },
    verdict: { type: "string", enum: ["exact", "different", "not_found"] },
  },
  required: ["seen", "verdict"],
};

/** 文言は実測した形のまま。変えたら scripts/probeImageInspection.mts の --cases で流し直すこと。 */
const TEXT_SYSTEM = `You proofread the writing in AI-generated anime illustrations. The illustration was supposed to contain an exact phrase, but image generators often draw characters wrong: a missing or extra dakuten/handakuten (ば/ぱ, べ/ぺ), a missing small kana (ぃ, ゃ), a character replaced with a similar-looking one, characters hidden behind objects, or scribbles that only look like letters.
The first image is the whole illustration; any following images are enlarged crops of it.
Find where the phrase is written and compare it with the intended phrase one character at a time.
Report:
- seen: the phrase exactly as it is drawn, character by character. Write "?" for any character that is malformed, hidden or unreadable. Do not copy the intended phrase; copy what is drawn.
- verdict: "exact" if every character is drawn correctly and fully visible, "different" if any character differs, is missing, hidden or unreadable, "not_found" if the phrase is not written anywhere.`;

/** 照合用に揃える。NFKC、小文字、空白・記号（約物・絵文字・ハートなど）を除く。 */
export function normalizeWrittenText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

/**
 * 校正の結果を合否にする。Ollama を起こさずにテストするため切り出してある。
 * 判定できない形は不合格に倒す。
 */
export function judgeTextInspection(parsed: unknown, words: string): ImageInspection {
  const value = parsed as { seen?: unknown; verdict?: unknown } | null;
  if (typeof value?.seen !== "string") return { ok: false, reasons: ["text inspection result was malformed"] };
  const seen = value.seen.trim();
  const verdict = typeof value.verdict === "string" ? value.verdict : "?";
  const expected = normalizeWrittenText(words);
  if (!expected || normalizeWrittenText(seen).includes(expected)) return { ok: true, texts: [seen] };
  return { ok: false, reasons: [`text: expected "${words}", saw "${seen}" (${verdict})`] };
}

/** 書かせた言葉が正しく読めるかを見る。腕の検査とは別の呼び出し（設問を混ぜると腕の実測が崩れる）。 */
export async function inspectImageText(image: GeneratedImage, words: string): Promise<ImageInspection> {
  if (!isImageInspectionEnabled() || !isTextInspectionEnabled()) return { ok: true, skipped: true };
  if (!isOllamaConfigured()) {
    console.warn("[WARN][IMGGEN_INSPECT] Ollama が未設定なので文字の検査をしない。");
    return { ok: true, skipped: true };
  }
  try {
    // 全体 → タイルの順のまま送る（prepareModelImages の並び）。
    const prepared = await prepareModelImages(image.data, image.mimeType, { strict: true });
    if (!prepared.length) return { ok: false, reasons: ["image could not be decoded"], inspectionFailed: true };
    const raw = await ollamaChat(
      "BSKY_IMAGE_INSPECT",
      [
        { role: "system", content: TEXT_SYSTEM },
        {
          role: "user",
          content: `Intended phrase: "${words}"\nProofread the phrase in this illustration.`,
          images: prepared.map((item) => item.data),
        },
      ],
      { maxTokens: 200, temperature: 0, timeoutMs: 120_000, format: TEXT_SCHEMA },
    );
    return judgeTextInspection(JSON.parse(raw || "null"), words);
  } catch (error) {
    console.warn("[WARN][IMGGEN_INSPECT] 文字の検査に失敗した。不合格として扱う:", error);
    return { ok: false, reasons: ["text inspection failed"], inspectionFailed: true };
  }
}

/*
 * ## 謎の文字の検査（#327）
 *
 * ### 経緯
 * 頼んでいない文字（背景の看板・吹き出し・小物に出る謎の文字）も、宛名の崩れと同じく嫌われる
 * （2026-12-18 オーナー決定: 安全側に倒し、あれば描き直す）。MOSS は言葉の決まっていない文字を
 * 謎の文字で埋める（buildImagePrompt.ts の MOSS_TEXT_NEGATIVE）。ネガティブは少し効くだけで、
 * 出たものを止めはしない。
 *
 * ### 何を聞くか（2026-12-18 実測、gemma-4-12B、10/01〜12/17 に投稿した絵 162 枚）
 * 宛名入りの贈り物 124 枚と、宛名の無い絵 38 枚（ひとコマ・お絵描きなど）。投稿済みの絵には署名が
 * 入っているので、本番（署名の前に検査する）に合わせて署名の範囲を塗ってから流した。
 * 目視の正解は、謎の文字あり 50 枚・なし 100 枚・判別しにくい 12 枚（数えない）。
 * 宛名の無い絵の約半数、宛名入りの絵の約3割に、謎の文字が実際に出ていた。
 *
 * 宛名の検査と同じ呼び出しで聞くと宛名の精度が落ちたので、別の呼び出しにしている。
 * 全体＋タイルを送る（全体1枚では、宛名入りで誤検出 30.5%・見逃し 8.8%、宛名なしで誤検出 16.7% に悪化）。
 *
 * | 設問 | 誤検出（無い絵を落とす） | 見逃し（ある絵を通す） |
 * |---|---|---|
 * | 宛名なし: 文字があるか（はい/いいえ） | 2/18 | 0/16 |
 * | 宛名あり: はい/いいえ（宛名は数えないと指示） | 82/82 | 0/34 |
 * | 宛名あり: 宛名以外を列挙、「???」は数えない | 7/82 | 7/34 |
 * | 宛名あり: 宛名以外を列挙、「???」も数える | 26/82 | 0/34 |
 * | 宛名あり: 宛名の位置を答えさせてから、それ以外を列挙（採用） | 20/82 | 1/34 |
 * | 宛名あり: 宛名の位置を答えさせて塗りつぶし、はい/いいえ | 17/82 | 6/34 |
 *
 * - はい/いいえで聞くと、宛名を数えないよう指示しても宛名で「ある」と答える。宛名のある絵だけ列挙させる。
 * - 謎の文字の多くは gemma に読めず「???」と写される。数えないと見逃しの大半がこれになる。
 *   数えると、文字の無いカードの山・マグの顔・ゲーム機などを「???」と読んで落とす。安全側を採った。
 * - 宛名の位置を先に答えさせると、宛名を「???」と写して自分で数える誤りが減る。
 * - 写された宛名（崩れて写ったものを含む）は isRequestedWriting で除く。宛名の正しさは inspectImageText が見る。
 *
 * 実コードで流し直した値（採用の形）: 宛名あり 誤検出 20/82（24.4%）・見逃し 1/34、合格 65/124、平均 2.0 秒。
 * 宛名なし 誤検出 2/18（11.1%）・見逃し 0/16、合格 17/38、平均 1.7 秒。検査の失敗 0。
 * 誤検出の中身は、文字の無いカードの山・マグの顔・ゲーム機・壁の絵を「???」と読むもの（原寸で見直して確認）。
 * 見逃しの1枚は、宛名の上に書かれた別の言葉を宛名の一部と見なしたもの。
 *
 * 成功率（試算、腕の1回あたりの合格率 0.935 を掛けた独立の近似）: 描き直し1回込みで絵が添えられる割合は
 * 宛名あり 98.0% → 70.0%（腕・宛名・謎の文字をすべて通るのは 124 枚中 60 枚）、
 * 宛名なし 99.6% → 66.1%。描き直しを2回にすると 83.6% / 80.3%。1回目で落ちる描画は 55〜58%。
 * 宛名なしで落ちる絵の大半は本当に謎の文字があるもの（目視で約半数にあった）。
 * オーナー判断（2026-12-18）: 基準は緩めず、描き直しの既定を2回にして入れる（imageInspectionRedraws）。
 */

/** `IMAGEGEN_INSPECT_STRAY=0` で謎の文字の検査だけを止める。`IMAGEGEN_INSPECT=0` なら全部止まる。 */
export function isStrayTextInspectionEnabled(): boolean {
  return process.env.IMAGEGEN_INSPECT_STRAY?.trim() !== "0";
}

/** 文言は実測した形のまま。変えたら scripts/probeImageInspection.mts の --check=stray で流し直すこと。 */
const STRAY_SYSTEM = `You look for unwanted writing in AI-generated anime illustrations. Image generators often scribble fake letters on signs, posters, screens, books, cards, mugs, banners, speech bubbles or in the air.
The first image is the whole illustration; any following images are enlarged crops of it.
Decide whether the picture contains any writing: letters, words, numbers, or marks that clearly look like characters of any language (including gibberish).
Decorative symbols such as hearts, stars, music notes and sparkles, wavy lines that only stand for text, and pictures without characters do not count.
Report:
- where: what the writing is on, or "none"
- has_writing: true if there is any such writing`;

const STRAY_SCHEMA = {
  type: "object",
  properties: {
    where: { type: "string", maxLength: 60 },
    has_writing: { type: "boolean" },
  },
  required: ["where", "has_writing"],
};

/** 文言は実測した形のまま。words は writableWords を通った20字以内で、引用符を含まない。 */
const strayWithPhraseSystem = (words: string) =>
  `You look for unwanted writing in AI-generated anime illustrations. Image generators often scribble fake letters on signs, posters, screens, books, cards, mugs, banners, speech bubbles or in the air.
The first image is the whole illustration; any following images are enlarged crops of it.
The illustration was asked to contain exactly one piece of writing: the phrase "${words}". It may be drawn imperfectly; it still counts as that phrase.
First, report phrase_on: the object the phrase "${words}" is written on, or "none".
Then list in other_writings every OTHER piece of writing, on any object or place: letters, words, numbers, or marks that clearly look like characters of any language (including gibberish). Do not include the phrase itself, decorative symbols such as hearts, stars, music notes and sparkles, wavy lines that only stand for text, or pictures without characters.
For each piece report text (the characters as drawn, "?" for unreadable ones) and on (what it is written on). If there is no other writing, return an empty list.`;

/** maxItems / maxLength は、謎の文字を延々と写して JSON が切れるのを防ぐ。 */
const STRAY_WITH_PHRASE_SCHEMA = {
  type: "object",
  properties: {
    phrase_on: { type: "string", maxLength: 40 },
    other_writings: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        properties: {
          text: { type: "string", maxLength: 30 },
          on: { type: "string", maxLength: 30 },
        },
        required: ["text", "on"],
      },
    },
  },
  required: ["phrase_on", "other_writings"],
};

/**
 * 謎の文字として数える字だけを残す。NFKC・小文字にし、空白と記号を除く。
 * ただし「?」（gemma が読めなかった字）は残す。謎の文字の多くは「???」と写される。
 */
export function strayCharacters(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, (ch) => (ch === "?" ? ch : ""));
}

/**
 * 写された文字が、頼んだ言葉そのもの（崩れて写ったもの・その切れ端を含む）か。
 * 宛名の正しさは inspectImageText が見るので、ここでは数えないだけ。
 */
export function isRequestedWriting(text: string, words: string): boolean {
  const seen = strayCharacters(text);
  const wanted = strayCharacters(words);
  if (!seen || !wanted) return false;
  if (seen.length > wanted.length + 2) return false;
  if (seen.includes(wanted)) return true;
  if (!seen.includes("?") && wanted.includes(seen)) return true;
  const shared = [...seen].filter((ch) => ch !== "?" && wanted.includes(ch)).length;
  return shared / wanted.length >= 0.5;
}

/** 謎の文字の検査の結果を合否にする。Ollama を起こさずにテストするため切り出してある。判定できない形は不合格。 */
export function judgeStrayText(parsed: unknown, words?: string): ImageInspection {
  if (words) {
    const items = (parsed as { other_writings?: unknown } | null)?.other_writings;
    if (!Array.isArray(items)) return { ok: false, reasons: ["stray text result was malformed"] };
    const stray = items
      .map((item) => ({
        text: typeof item?.text === "string" ? item.text : "",
        on: typeof item?.on === "string" ? item.on : "?",
      }))
      .filter((item) => strayCharacters(item.text) && !isRequestedWriting(item.text, words));
    if (!stray.length) return { ok: true };
    return { ok: false, reasons: [`stray text: ${stray.map((item) => `"${item.text}" on ${item.on}`).join(", ")}`] };
  }
  const value = parsed as { has_writing?: unknown; where?: unknown } | null;
  if (value?.has_writing === false) return { ok: true };
  if (value?.has_writing !== true) return { ok: false, reasons: ["stray text result was malformed"] };
  return { ok: false, reasons: [`stray text on ${typeof value.where === "string" ? value.where : "?"}`] };
}

/** 頼んでいない文字が無いかを見る。宛名の検査とは別の呼び出し。 */
export async function inspectStrayText(image: GeneratedImage, words?: string): Promise<ImageInspection> {
  if (!isImageInspectionEnabled() || !isStrayTextInspectionEnabled()) return { ok: true, skipped: true };
  if (!isOllamaConfigured()) {
    console.warn("[WARN][IMGGEN_INSPECT] Ollama が未設定なので謎の文字の検査をしない。");
    return { ok: true, skipped: true };
  }
  try {
    // 全体 → タイルの順のまま送る。小さい謎の文字はタイルでしか見つからない。
    const prepared = await prepareModelImages(image.data, image.mimeType, { strict: true });
    if (!prepared.length) return { ok: false, reasons: ["image could not be decoded"], inspectionFailed: true };
    const raw = await ollamaChat(
      "BSKY_IMAGE_INSPECT",
      [
        { role: "system", content: words ? strayWithPhraseSystem(words) : STRAY_SYSTEM },
        { role: "user", content: "Check this illustration.", images: prepared.map((item) => item.data) },
      ],
      {
        maxTokens: 400,
        temperature: 0,
        timeoutMs: 120_000,
        format: words ? STRAY_WITH_PHRASE_SCHEMA : STRAY_SCHEMA,
      },
    );
    return judgeStrayText(JSON.parse(raw || "null"), words);
  } catch (error) {
    console.warn("[WARN][IMGGEN_INSPECT] 謎の文字の検査に失敗した。不合格として扱う:", error);
    return { ok: false, reasons: ["stray text inspection failed"], inspectionFailed: true };
  }
}
