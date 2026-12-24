/**
 * 画像付き投稿が「創作物」かどうかの見分け方の評価（#423 の追加評価）。純粋なロジックだけ。
 *
 * オーナーの考え（2026-12-24）: イラスト投稿や創作物なら要約の別枠に必須、毎日の空の写真などは要らない。
 * そこで「画像付き」を一律に別枠にせず、創作物だけを別枠にするための判定を比べる。
 *
 * 判定（ラベルを見る前にここで固定した。ラベルを見てから語を足さないこと）:
 *   R1 本文・タグの語        R2 alt の語        R3 画像の種類（mime・寸法・EXIF）
 *   V  画像モデル（画像だけ）  M  画像モデル（画像＋本文＋alt）
 */

export type ImageRef = { cid: string; mime: string; alt: string; width?: number; height?: number; size?: number };
export type ImagePost = {
  id: number;
  uri: string;
  did: string;
  own: boolean;
  text: string;
  tags: string[];
  createdAt: string;
  replyToOther: boolean;
  images: ImageRef[];
};
export type BlobMeta = { cid: string; ok: boolean; bytes?: number; sniffed?: string; exif?: boolean; camera?: boolean; error?: string };
export type CreativeLabel = "creative" | "daily" | "unsure";
export type CreativeLabelFile = { source: "claude" | "owner"; createdAt: string; rulesSha: string; labels: Record<string, CreativeLabel> };

export const STAGES = ["extracted", "labeled", "ran", "reported"] as const;
export type CreativeStage = (typeof STAGES)[number];

export function assertCreativeStage(current: CreativeStage | undefined, action: "label" | "run" | "report") {
  const at = current ? STAGES.indexOf(current) : -1;
  if (at < 0) throw new Error("extract がまだです。");
  if (action === "label" && at > STAGES.indexOf("labeled"))
    throw new Error("判定を回した後はラベルを付け直せません（判定を見てからラベルを変えないため）。extract --force からやり直してください。");
  if (action === "run" && at < STAGES.indexOf("labeled")) throw new Error("ラベルを先に付けてください。");
  if (action === "report" && at < STAGES.indexOf("ran")) throw new Error("run を先に回してください。");
}

// ---------------------------------------------------------------------------
// R1 / R2: 語の規則
// ---------------------------------------------------------------------------

/** それだけで創作物と読める語。絵文字・絵本は除く。 */
export const STRONG_CREATIVE =
  /描い|描き|かいた|イラスト|らくがき|落書き|ラクガキ|ドット絵|漫画|マンガ|まんが|模写|ファンアート|線画|厚塗り|塗っ|色塗り|絵(?!文字|本|柄|面)|お絵かき|お絵描き|ペイント|デザインし|pixel ?art|illustration|illust|fan ?art|drawing|sketch|doodle|\bart\b|\bwip\b|#?落書き/i;
/** 作ったことは言うが、料理や買い物でも使う語。食べ物・空の語があれば打ち消す。 */
export const WEAK_CREATIVE =
  /作った|作りました|作ってみ|つくった|作成し|制作|作品|新作|完成|できた|出来た|仕上が|プラモ|ガンプラ|模型|塗装|ジオラマ|フィギュア|編み|編ん|刺繍|手作り|ハンドメイド|粘土|レジン|工作|自作|3D ?モデル|モデリング|blender|craft/i;
/** 日常の写真の語。弱い語を打ち消すだけで、強い語は打ち消さない。 */
export const DAILY_CUES =
  /空の|空が|空を|そら|イマソラ|青空|夕焼け|朝焼け|夕日|朝日|夕暮れ|雲|飯テロ|ごはん|ご飯|ランチ|朝食|昼食|夕食|晩ご?はん|晩飯|料理|弁当|ケーキ|焼いた|煮|炒め|スクショ|ガチャ|写真部|散歩|食べ/i;

export type TextVerdict = { creative: boolean; cue?: string };

export function ruleVerdict(text: string): TextVerdict {
  const strong = text.match(STRONG_CREATIVE);
  if (strong) return { creative: true, cue: `strong:${strong[0]}` };
  const weak = text.match(WEAK_CREATIVE);
  if (weak && !DAILY_CUES.test(text)) return { creative: true, cue: `weak:${weak[0]}` };
  return { creative: false, cue: weak ? `weak-suppressed:${weak[0]}` : undefined };
}

export const postText = (post: ImagePost) => [post.text, ...post.tags.map((tag) => `#${tag}`)].join(" ");
export const altText = (post: ImagePost) => post.images.map((image) => image.alt).filter(Boolean).join(" / ");

export function r1(post: ImagePost): TextVerdict {
  return ruleVerdict(postText(post));
}
export function r2(post: ImagePost): TextVerdict {
  return ruleVerdict(altText(post));
}

// ---------------------------------------------------------------------------
// R3: 画像の種類
// ---------------------------------------------------------------------------

/** スマホの画面をそのまま撮ったような縦長・横長（スクリーンショットに多い）。 */
export function phoneAspect(image: ImageRef): boolean {
  if (!image.width || !image.height) return false;
  const ratio = Math.max(image.width, image.height) / Math.min(image.width, image.height);
  return ratio >= 1.9;
}

/**
 * PNG（可逆）でスマホ画面の比率でなく、カメラの EXIF も無い。描いた絵は PNG で書き出すことが多い、という仮説。
 * 投稿のどれか1枚が当たれば当たり。
 */
export function r3(post: ImagePost, blobs: Map<string, BlobMeta>): TextVerdict {
  for (const image of post.images) {
    const meta = blobs.get(image.cid);
    const mime = meta?.sniffed ?? image.mime;
    if (mime === "image/png" && !phoneAspect(image) && !meta?.camera) return { creative: true, cue: "png" };
  }
  return { creative: false };
}

/** JPEG の APP1 Exif と、IFD0 の Make（カメラの製造元）の有無。WebP / PNG の EXIF チャンクも見る。 */
export function inspectExif(buffer: Buffer): { sniffed?: string; exif: boolean; camera: boolean } {
  const sniffed =
    buffer[0] === 0xff && buffer[1] === 0xd8
      ? "image/jpeg"
      : buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
        ? "image/png"
        : buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP"
          ? "image/webp"
          : buffer.subarray(4, 12).toString("latin1").startsWith("ftyp")
            ? "image/heif-or-avif"
            : buffer.subarray(0, 3).toString("latin1") === "GIF"
              ? "image/gif"
              : undefined;
  let tiff: Buffer | undefined;
  if (sniffed === "image/jpeg") {
    let offset = 2;
    while (offset + 4 <= buffer.length && buffer[offset] === 0xff) {
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      if (marker === 0xe1 && buffer.subarray(offset + 4, offset + 10).toString("latin1") === "Exif\0\0") {
        tiff = buffer.subarray(offset + 10, offset + 2 + length);
        break;
      }
      if (marker === 0xda) break;
      offset += 2 + length;
    }
  } else if (sniffed === "image/webp") {
    const at = buffer.indexOf("EXIF", 12, "latin1");
    if (at > 0) {
      const size = buffer.readUInt32LE(at + 4);
      tiff = buffer.subarray(at + 8, at + 8 + size);
      if (tiff.subarray(0, 6).toString("latin1") === "Exif\0\0") tiff = tiff.subarray(6);
    }
  } else if (sniffed === "image/png") {
    const at = buffer.indexOf("eXIf", 8, "latin1");
    if (at > 0) tiff = buffer.subarray(at + 4, at + 4 + buffer.readUInt32BE(at - 4));
  }
  if (!tiff || tiff.length < 8) return { sniffed, exif: false, camera: false };
  return { sniffed, exif: true, camera: tiffHasMake(tiff) };
}

function tiffHasMake(tiff: Buffer): boolean {
  try {
    const little = tiff.subarray(0, 2).toString("latin1") === "II";
    const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
    const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
    const ifd = u32(4);
    const count = u16(ifd);
    for (let index = 0; index < count; index++) {
      const tag = u16(ifd + 2 + index * 12);
      if (tag === 0x010f || tag === 0x0110) return true;
    }
  } catch {
    return false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// V / M: 画像モデル
// ---------------------------------------------------------------------------

export const CATEGORIES = [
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
export type Category = (typeof CATEGORIES)[number];
export const CREATIVE_CATEGORIES: readonly Category[] = ["illustration", "manga", "pixel_art", "craft_or_model", "render_3d"];

const CATEGORY_GUIDE = `- illustration: 手描き・デジタルの絵（アニメ調・らくがき・線画を含む）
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

export const VISION_SCHEMA = {
  type: "object",
  properties: { category: { type: "string", enum: [...CATEGORIES] } },
  required: ["category"],
};
export const MULTI_SCHEMA = {
  type: "object",
  properties: {
    category: { type: "string", enum: [...CATEGORIES] },
    ownCreativeWork: { type: "boolean" },
  },
  required: ["category", "ownCreativeWork"],
};

export function visionPrompt(): string {
  return `画像の種類を1つ選んで JSON で答えてください。画像が複数あるときは1枚目で選びます。\n\n${CATEGORY_GUIDE}`;
}

/** 指示を先に、投稿（本文と alt）を後ろに置く（AGENTS.md「プロンプトの並び順」）。画像はその後ろ。 */
export function multimodalPrompt(post: ImagePost, maxChars = 300): { instruction: string; post: string } {
  const instruction = `SNS の画像付き投稿が「投稿者自身の創作物を見せる投稿」かを判定し、JSON で答えてください。

創作物: 投稿者が自分で描いた・作った絵、漫画、ドット絵、模型、手芸、工作、3DCG など。制作途中も含む。
創作物ではない: 空や風景・食べ物・料理の写真、日常のスナップ、ゲームやアプリの画面、公式のイラストやグッズの写真、
他人の作品の紹介、文字の画像。

category は画像の種類（画像が複数あるときは1枚目）:
${CATEGORY_GUIDE}

ownCreativeWork は、本文・画像の説明（alt）・画像から、投稿者自身の創作物を見せていると読めるときだけ true。
迷ったら false。`;
  const text = post.text.length > maxChars ? `${post.text.slice(0, maxChars)}…` : post.text;
  const alt = altText(post);
  const body = [
    `本文: ${text || "（なし）"}`,
    post.tags.length ? `タグ: ${post.tags.map((tag) => `#${tag}`).join(" ")}` : "",
    `画像の説明（alt）: ${alt ? (alt.length > maxChars ? `${alt.slice(0, maxChars)}…` : alt) : "（なし）"}`,
  ]
    .filter(Boolean)
    .join("\n");
  return { instruction, post: body };
}

/** Ollama ネイティブ /api/chat の本体。num_ctx は送らない。num_predict と temperature は必ず送る。 */
export function buildVisionRequestBody(
  model: string,
  messages: { role: "system" | "user"; content: string; images?: string[] }[],
  schema: object,
  numPredict = 64,
  temperature = 0.2,
) {
  return { model, messages, stream: false, think: false, format: schema, options: { num_predict: numPredict, temperature } };
}

export function parseCategory(content: string): { category: Category; ownCreativeWork?: boolean } | undefined {
  try {
    const parsed = JSON.parse(content);
    if (!CATEGORIES.includes(parsed?.category)) return undefined;
    return {
      category: parsed.category,
      ...(typeof parsed.ownCreativeWork === "boolean" ? { ownCreativeWork: parsed.ownCreativeWork } : {}),
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 集計
// ---------------------------------------------------------------------------

export type Confusion = { tp: number; fp: number; fn: number; tn: number; precision: number; recall: number; f1: number };

/** creative を陽性として数える。unsure は外す。 */
export function confusion(labels: Record<string, CreativeLabel>, predicted: Record<string, boolean>): Confusion {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const [id, label] of Object.entries(labels)) {
    if (label === "unsure" || !(id in predicted)) continue;
    const positive = label === "creative";
    if (predicted[id] && positive) tp++;
    else if (predicted[id]) fp++;
    else if (positive) fn++;
    else tn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn ? tp / (tp + fn) : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { tp, fp, fn, tn, precision, recall, f1 };
}
