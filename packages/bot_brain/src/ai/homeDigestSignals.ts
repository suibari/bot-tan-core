import { resolveAiRoute } from "@bsky-affirmative-bot/shared-configs";
import { ollamaChat, type OllamaMessage } from "../ollamaChat.js";
import { isPainfulText } from "./careGuard.js";
import { prepareModelImages } from "./imagePreprocess.js";
import { containsHealthInfo } from "./validateTitle.js";

/**
 * 重い開示（病気・死別・希死念慮・体調など）を含むか。おるすばんbotたん（#423）では、当たった投稿の
 * グループは本文を出さずリンクだけにする。
 *
 * 2026-12-24 の評価では、発熱と服薬の話を取りこぼし、作品の感想（作中の暴力）と軽い通院の話に誤検知した。
 * 要約の経路向けに判定を決め直すまでは、評価と同じ組み合わせ（isPainfulText と containsHealthInfo）を使う。
 * isPainfulMaterial は AGENTS.md で2つの経路に限られているので使わない。
 */
export function isHeavyDisclosure(text: string): boolean {
  return isPainfulText(text) || containsHealthInfo(text);
}

/*
 * 画像付きの投稿が「創作物」（本人が描いた・作ったもの）かどうか。おるすばんbotたん（#423）の別枠に使う。
 *
 * 2026-12-24 の評価（docs/evaluations/home-digest/summary.md 3-2、画像付き534件）:
 * - 本文の語だけ: 適合率 0.51・再現率 0.79。「作った・完成」はゲームの装備や料理に当たる。
 * - alt・画像の形式は使えない（創作物にはほぼ alt が無い。Nagi に届く画像は WebP 変換済みで EXIF も無い）。
 * - 画像モデルだけ: 再現率は高いが、ゲームの画面や公式の絵を「絵」と答える（適合率 0.21）。
 * - **両方がそろったときだけ創作物とする**: 適合率 0.82・再現率 0.74。これを使う。
 *
 * そのため、まず本文の語（creativeTextCue）で絞り、当たった投稿の画像だけをモデルに見せる。
 * モデルへの問い合わせは、評価では画像付きの1割強にしか走らなかった。
 *
 * 語の一覧は評価のときに固定したものと同じ。語を足すときは、評価をやり直してから足すこと
 * （ラベルを見てから足すと、見かけの精度だけが上がる）。
 */

/** それだけで創作物と読める語。絵文字・絵本・絵柄・絵面は除く。 */
const STRONG_CREATIVE =
  /描い|描き|かいた|イラスト|らくがき|落書き|ラクガキ|ドット絵|漫画|マンガ|まんが|模写|ファンアート|線画|厚塗り|塗っ|色塗り|絵(?!文字|本|柄|面)|お絵かき|お絵描き|ペイント|デザインし|pixel ?art|illustration|illust|fan ?art|drawing|sketch|doodle|\bart\b|\bwip\b/i;
/** 作ったことは言うが、料理や買い物でも使う語。食べ物・空の語があれば打ち消す。 */
const WEAK_CREATIVE =
  /作った|作りました|作ってみ|つくった|作成し|制作|作品|新作|完成|できた|出来た|仕上が|プラモ|ガンプラ|模型|塗装|ジオラマ|フィギュア|編み|編ん|刺繍|手作り|ハンドメイド|粘土|レジン|工作|自作|3D ?モデル|モデリング|blender|craft/i;
/** 日常の写真の語。弱い語を打ち消すだけで、強い語は打ち消さない。 */
const DAILY_CUES =
  /空の|空が|空を|そら|イマソラ|青空|夕焼け|朝焼け|夕日|朝日|夕暮れ|雲|飯テロ|ごはん|ご飯|ランチ|朝食|昼食|夕食|晩ご?はん|晩飯|料理|弁当|ケーキ|焼いた|煮|炒め|スクショ|ガチャ|写真部|散歩|食べ/i;

/** 本文・タグ・alt に、創作物の手がかりがあるか。 */
export function creativeTextCue(text: string): boolean {
  if (STRONG_CREATIVE.test(text)) return true;
  return WEAK_CREATIVE.test(text) && !DAILY_CUES.test(text);
}

export const IMAGE_CATEGORIES = [
  "illustration",
  "manga",
  "pixel_art",
  "craft_or_model",
  "render_3d",
  "photo_sky_landscape",
  "photo_food",
  "photo_other",
  "screenshot_game",
  "screenshot_other",
  "text_or_meme",
  "other",
] as const;
export type ImageCategory = (typeof IMAGE_CATEGORIES)[number];
const CREATIVE_CATEGORIES: readonly ImageCategory[] = ["illustration", "manga", "pixel_art", "craft_or_model", "render_3d"];

export const isCreativeCategory = (category: ImageCategory) => CREATIVE_CATEGORIES.includes(category);

const INSTRUCTIONS = `画像の種類を1つ選んで JSON で答えてください。画像が複数あるときは1枚目で選びます。

- illustration: 手描き・デジタルの絵（アニメ調・らくがき・線画を含む）
- manga: 漫画（コマ割りのあるもの）
- pixel_art: ドット絵
- craft_or_model: 手芸・模型・工作・粘土などの立体の作品
- render_3d: 3DCG の作品
- photo_sky_landscape: 空・風景の写真
- photo_food: 食べ物・飲み物・料理の写真
- photo_other: そのほかの写真（人・動物・物・街・グッズ）
- screenshot_game: ゲームの画面
- screenshot_other: アプリ・Web・SNS などの画面
- text_or_meme: 文字が主の画像・ミーム
- other: どれでもない`;

/** 種類を1つ選ぶだけ。揺れても答えはほぼ変わらないが、0 にはしない（AGENTS.md「Ollama の num_ctx」）。 */
const TEMPERATURE = 0.2;
const MAX_OUTPUT_TOKENS = 32;

/** 他人の投稿の画像なので、ローカル以外へは送らない。 */
export function isHomeDigestImageRouteLocal(): boolean {
  return resolveAiRoute("NAGI_HOME_DIGEST_IMAGE").provider === "ollama";
}

/**
 * 画像を開けないときは null（モデルへ原本を送らない）。prepareModelImages を strict で通すので、
 * 壊れた画像・落ちる画像は decodeImageSafely の手前で弾かれる。種類の判定に細部は要らないので、
 * 全体像だけを送る（タイルは送らない）。
 */
export async function buildCreativeImageMessages(image: {
  buffer: Buffer;
  mimeType: string;
}): Promise<OllamaMessage[] | null> {
  const prepared = await prepareModelImages(image.buffer, image.mimeType, { strict: true }).catch(() => []);
  const whole = prepared.find((item) => item.kind === "whole");
  if (!whole) return null;
  return [{ role: "user", content: INSTRUCTIONS, images: [whole.data] }];
}

export function parseImageCategory(raw: string): ImageCategory | null {
  try {
    const category = JSON.parse(raw)?.category;
    return (IMAGE_CATEGORIES as readonly string[]).includes(category) ? (category as ImageCategory) : null;
  } catch {
    return null;
  }
}

/**
 * 画像の種類。開けない画像は null。Ollama の不通・壊れた出力は例外（呼び出し側は創作物でないとみなす）。
 */
export async function classifyImageCategory(image: { buffer: Buffer; mimeType: string }): Promise<ImageCategory | null> {
  if (!isHomeDigestImageRouteLocal()) throw new Error("NAGI_HOME_DIGEST_IMAGE must be routed to local Ollama");
  const messages = await buildCreativeImageMessages(image);
  if (!messages) return null;
  const raw = await ollamaChat("NAGI_HOME_DIGEST_IMAGE", messages, {
    maxTokens: MAX_OUTPUT_TOKENS,
    temperature: TEMPERATURE,
    format: { type: "object", properties: { category: { type: "string", enum: [...IMAGE_CATEGORIES] } }, required: ["category"] },
  });
  const category = parseImageCategory(raw);
  if (!category) throw new Error("home digest image: unparsable output");
  return category;
}
