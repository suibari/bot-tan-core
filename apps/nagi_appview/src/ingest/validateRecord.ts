import {
  BLUEMOJI_ITEM,
  BLUEMOJI_NAME_RE,
  EMOJI_COMMENT_MAX_BYTES,
  NAGI,
  TRILINES,
  TRILINES_LINE_MAX_GRAPHEMES,
  nagiPostFromTrilinesDiary,
  type BluemojiItem,
  type BluemojiFormats,
  type BluemojiMediaType,
  type NagiChannel,
  type NagiDiary,
  type NagiNews,
  type NagiPost,
  type NagiProfile,
  type NagiReaction,
  type NagiZenkatsu,
  type NagiCardGet,
  type NagiRadio,
  type NagiOmikuji,
  type NagiEmojiExplanationComment,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { isValidZenkatsuSelection } from "@bsky-affirmative-bot/shared-configs";
import { STANDARD_DOCUMENT, standardDocumentPost } from "./standardDocument.js";
/** "YYYY-MM-DD"。実在する日付かどうかまでは見ない（範囲の照合は取り込み側で行う）。 */
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
/** えもじずかんのコメントの subject。絵文字（Bluemoji）の URI だけを受け付ける。 */
const BLUEMOJI_URI = /^at:\/\/did:[a-z0-9]+:[A-Za-z0-9._:%-]+\/blue\.moji\.collection\.item\/[A-Za-z0-9._:~-]{1,512}$/;
const graphemes = (value: string) =>
  [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)]
    .length;
const date = (value: unknown) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));
const did = (value: unknown) =>
  typeof value === "string" && /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/.test(value);
const ref = (value: any) =>
  typeof value?.uri === "string" &&
  value.uri.startsWith("at://") &&
  typeof value?.cid === "string";
const image = (value: any) =>
  typeof value?.image?.ref?.$link === "string" &&
  ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(
    value.image.mimeType,
  ) &&
  Number.isInteger(value.image.size) &&
  value.image.size >= 0 &&
  value.image.size <= 2_000_000 &&
  typeof value.alt === "string" &&
  graphemes(value.alt) <= 1000 &&
  Buffer.byteLength(value.alt) <= 10_000 &&
  (value.contentWarning === undefined ||
    typeof value.contentWarning === "boolean") &&
  (!value.aspectRatio ||
    (Number.isInteger(value.aspectRatio.width) &&
      value.aspectRatio.width > 0 &&
      Number.isInteger(value.aspectRatio.height) &&
      value.aspectRatio.height > 0));
const aspectRatio = (value: any) =>
  !value ||
  (Number.isInteger(value.width) &&
    value.width > 0 &&
    Number.isInteger(value.height) &&
    value.height > 0);
/** video.bsky.app が PDS へ保存した mp4。上限は app.bsky.embed.video と揃える。 */
const video = (value: any) =>
  typeof value?.video?.ref?.$link === "string" &&
  value.video.mimeType === "video/mp4" &&
  Number.isInteger(value.video.size) &&
  value.video.size >= 0 &&
  value.video.size <= 300_000_000 &&
  (value.alt === undefined ||
    (typeof value.alt === "string" &&
      graphemes(value.alt) <= 1000 &&
      Buffer.byteLength(value.alt) <= 10_000)) &&
  (value.contentWarning === undefined ||
    typeof value.contentWarning === "boolean") &&
  aspectRatio(value.aspectRatio);
/**
 * 画像の配列。通常の投稿は4枚まで。記事（standard.site の document）は本文に画像を
 * 置けて、lexicon にも上限が無いので枚数を絞らない（レコードサイズの上限が実質の制約）。
 */
const images = (value: unknown, unlimited = false) =>
  Array.isArray(value) &&
  value.length >= 1 &&
  (unlimited || value.length <= 4) &&
  value.every(image);
/** #gallery の items。種類ごとの上限は #images（4枚）と #video（1本）に揃える。 */
const galleryItems = (value: unknown) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) return false;
  let imageCount = 0;
  let videoCount = 0;
  for (const item of value) {
    if (item?.$type === `${NAGI.post}#image`) {
      if (!image(item)) return false;
      imageCount++;
    } else if (item?.$type === `${NAGI.post}#video`) {
      if (!video(item)) return false;
      videoCount++;
    } else return false;
  }
  return imageCount <= 4 && videoCount <= 1;
};
const facets = (value: unknown, text: string) => {
  if (!Array.isArray(value)) return false;
  const boundaries = new Set<number>([0]);
  let offset = 0;
  for (const character of text) {
    offset += Buffer.byteLength(character);
    boundaries.add(offset);
  }
  return value.every((facet: any) => {
    const start = facet?.index?.byteStart;
    const end = facet?.index?.byteEnd;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      !boundaries.has(start) ||
      !boundaries.has(end) ||
      !Array.isArray(facet.features)
    )
      return false;
    const label = Buffer.from(text).subarray(start, end).toString("utf8");
    return facet.features.every((feature: any) => {
      if (feature?.$type === "app.bsky.richtext.facet#mention")
        return did(feature.did);
      if (feature?.$type === "blue.moji.richtext.facet")
        return (
          did(feature.did) &&
          feature.name === label &&
          BLUEMOJI_NAME_RE.test(feature.name) &&
          feature.adultOnly !== true &&
          feature.formats?.$type === "blue.moji.richtext.facet#formats_v0"
        );
      if (feature?.$type === "com.suibari.nagi.richtext#bluemoji")
        return (
          ref(feature.ref) &&
          feature.ref.uri.split("/")[3] === BLUEMOJI_ITEM &&
          feature.ref.uri.split("/")[2] === feature.did &&
          feature.name === label &&
          BLUEMOJI_NAME_RE.test(feature.name) &&
          typeof feature.mediaType === "string" &&
          (feature.mediaType.startsWith("image/") ||
            feature.mediaType === "application/lottie+zip") &&
          (feature.alt === undefined || typeof feature.alt === "string")
        );
      return true;
    });
  });
};
const linkCard = (value: any) => {
  let uri: URL;
  try {
    uri = new URL(value?.uri);
  } catch {
    return false;
  }
  return (
    ["http:", "https:"].includes(uri.protocol) &&
    value.uri.length <= 2048 &&
    typeof value.title === "string" &&
    graphemes(value.title) <= 300 &&
    Buffer.byteLength(value.title) <= 3000 &&
    (value.description === undefined ||
      (typeof value.description === "string" &&
        graphemes(value.description) <= 1000 &&
        Buffer.byteLength(value.description) <= 10000)) &&
    (value.thumb === undefined ||
      (typeof value.thumb?.ref?.$link === "string" &&
        ["image/jpeg", "image/png", "image/webp"].includes(
          value.thumb.mimeType,
        ) &&
        Number.isInteger(value.thumb.size) &&
        value.thumb.size >= 0 &&
        value.thumb.size <= 1_000_000))
  );
};
const FORMATS_V0 = `${BLUEMOJI_ITEM}#formats_v0`;
const FORMATS_V1 = `${BLUEMOJI_ITEM}#formats_v1`;
export const BLUEMOJI_ORIGINAL_MAX_BYTES = 1_000_000;
const CID = /^[a-zA-Z0-9]+$/;
const blobAsset = (
  value: any,
  maxSize: number,
  accepts: (mimeType: string) => boolean,
) =>
  typeof value?.ref?.$link === "string" &&
  CID.test(value.ref.$link) &&
  typeof value.mimeType === "string" &&
  accepts(value.mimeType) &&
  Number.isInteger(value.size) &&
  value.size >= 0 &&
  value.size <= maxSize;
const inlineBytes = (value: any) => {
  if (
    typeof value?.$bytes !== "string" ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value.$bytes)
  )
    return false;
  try {
    const decoded = Buffer.from(value.$bytes, "base64");
    return (
      decoded.byteLength <= 65_536 &&
      decoded.toString("base64").replace(/=+$/, "") ===
        value.$bytes.replace(/=+$/, "")
    );
  } catch {
    return false;
  }
};
const selfLabels = (value: any) =>
  value?.$type === "com.atproto.label.defs#selfLabels" &&
  Array.isArray(value.values) &&
  value.values.length <= 20 &&
  value.values.every(
    (label: any) =>
      typeof label?.val === "string" &&
      label.val.length > 0 &&
      label.val.length <= 128,
  );
const NAGI_POST_SELF_LABELS = new Set([
  "ai-generated",
  "porn",
  "sexual",
  "nudity",
  "graphic-media",
]);
const postSelfLabels = (value: any) =>
  selfLabels(value) &&
  value.values.every((label: any) => NAGI_POST_SELF_LABELS.has(label.val));
const atUri = (value: unknown) =>
  typeof value === "string" && /^at:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(value);
const normalizedBlob = (
  value: any,
  mediaType: BluemojiMediaType,
  maxBytes: number,
): BluemojiFormats => ({
  version: 1,
  asset: { kind: "blob", mediaType, value: value.ref.$link, maxBytes },
});
const normalizedBytes = (
  value: any,
  mediaType: BluemojiMediaType,
): BluemojiFormats => ({
  version: 1,
  asset: { kind: "bytes", mediaType, value: value.$bytes },
});

/** Bluemoji のレコードから、Nagi が描画する最優先の資産を選ぶ。 */
export function normalizeBluemojiFormats(formats: any): BluemojiFormats | null {
  if (!formats || typeof formats !== "object") return null;
  const legacy = formats.$type === FORMATS_V0;
  if (!legacy && formats.$type !== FORMATS_V1) return null;
  if (legacy && inlineBytes(formats.lottie))
    return normalizedBytes(formats.lottie, "application/lottie+zip");
  if (legacy && inlineBytes(formats.apng_128))
    return normalizedBytes(formats.apng_128, "image/apng");
  const blobLimit = legacy ? 262_144 : 128_000;
  const slots = [
    ["lottie", "application/lottie+zip"],
    ["apng_128", "image/apng"],
    ["gif_128", "image/gif"],
    ["webp_128", "image/webp"],
    ["png_128", "image/png"],
  ] as const;
  for (const [slot, mediaType] of legacy ? slots.slice(2) : slots) {
    if (
      (legacy || formats[slot]?.$type === "blob") &&
      blobAsset(formats[slot], blobLimit, (type) => type.length > 0)
    )
      return normalizedBlob(formats[slot], mediaType, blobLimit);
  }
  if (
    (legacy || formats.original?.$type === "blob") &&
    blobAsset(
      formats.original,
      BLUEMOJI_ORIGINAL_MAX_BYTES,
      (type) => type.startsWith("image/") || type === "application/lottie+zip",
    )
  )
    return normalizedBlob(
      formats.original,
      formats.original.mimeType,
      BLUEMOJI_ORIGINAL_MAX_BYTES,
    );
  return null;
}

export const isNormalizedBluemojiFormats = (
  value: unknown,
): value is BluemojiFormats => {
  const formats = value as BluemojiFormats;
  return (
    formats?.version === 1 &&
    (formats.asset?.kind === "blob" || formats.asset?.kind === "bytes") &&
    typeof formats.asset.value === "string" &&
    formats.asset.value.length > 0 &&
    (formats.asset.mediaType?.startsWith("image/") ||
      formats.asset.mediaType === "application/lottie+zip")
  );
};

const bluemojiRef = (value: any) =>
  typeof value?.uri === "string" &&
  value.uri.startsWith("at://") &&
  value.uri.split("/")[3] === BLUEMOJI_ITEM &&
  value.uri.length <= 512 &&
  typeof value?.cid === "string" &&
  /^[a-zA-Z0-9]+$/.test(value.cid) &&
  typeof value?.name === "string" &&
  BLUEMOJI_NAME_RE.test(value.name) &&
  (value.alt === undefined ||
    (typeof value.alt === "string" && graphemes(value.alt) <= 100));

/** 日記の日付は "YYYY-MM-DD"（ユーザーのローカル日付）。 */
const DIARY_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** チャンネルバナー（image blob、最大1MB）。 */
const bannerBlob = (value: any) =>
  typeof value?.ref?.$link === "string" &&
  ["image/jpeg", "image/png", "image/webp"].includes(value.mimeType) &&
  Number.isInteger(value.size) &&
  value.size >= 0 &&
  value.size <= 1_000_000;

/** 解説の日英。空でなく、書記素の上限（lexicon の maxGraphemes）までのもの。 */
const explanationText = (value: any, ja: number, en: number) =>
  typeof value?.ja === "string" &&
  typeof value?.en === "string" &&
  value.ja.trim() !== "" &&
  value.en.trim() !== "" &&
  graphemes(value.ja) <= ja &&
  graphemes(value.en) <= en;

export function validateRecord(
  collection: string,
  value: any,
  longArticle = false,
): value is
  | NagiPost
  | NagiReaction
  | NagiProfile
  | BluemojiItem
  | NagiDiary
  | NagiNews
  | NagiChannel
  | NagiZenkatsu
  | NagiCardGet
  | NagiRadio
  | NagiOmikuji
  | NagiEmojiExplanationComment {
  if (collection === STANDARD_DOCUMENT) {
    const post = standardDocumentPost(value);
    return !!post && validateRecord(NAGI.post, post, true);
  }
  if (collection === TRILINES.diary) {
    const post = nagiPostFromTrilinesDiary(value);
    return (
      !!post &&
      value.lines.every(
        (line: any) =>
          graphemes(line.text) <= TRILINES_LINE_MAX_GRAPHEMES &&
          Buffer.byteLength(line.text) <= 500,
      ) &&
      validateRecord(NAGI.post, post)
    );
  }
  if (!value || value.$type !== collection || !date(value.createdAt))
    return false;
  if (collection === NAGI.post) {
    if (
      typeof value.text !== "string" ||
      (!longArticle && (graphemes(value.text) > 3000 ||
      Buffer.byteLength(value.text) > 30000))
    )
      return false;
    if (value.facets !== undefined && !facets(value.facets, value.text))
      return false;
    if (value.labels !== undefined && !postSelfLabels(value.labels)) return false;
    if (value.kossori !== undefined && typeof value.kossori !== "boolean")
      return false;
    if (value.botSilent !== undefined && typeof value.botSilent !== "boolean")
      return false;
    if (
      value.silentReply !== undefined &&
      typeof value.silentReply !== "boolean"
    )
      return false;
    // knownValues なので未知の文字列は受け入れる（制限としては扱わない。replyGateAllows）。
    if (
      value.replyGate !== undefined &&
      (typeof value.replyGate !== "string" || value.replyGate.length > 64)
    )
      return false;
    if (
      value.cwRestricted !== undefined &&
      typeof value.cwRestricted !== "boolean"
    )
      return false;
    if (value.channel !== undefined && !ref(value.channel)) return false;
    if (value.reply && (!ref(value.reply.root) || !ref(value.reply.parent)))
      return false;
    if (
      value.linkCards &&
      (!Array.isArray(value.linkCards) ||
        // 記事は本文の行ごとにカードを置けるので、画像と同じく枚数を絞らない。
        (!longArticle && value.linkCards.length > 4) ||
        !value.linkCards.every(linkCard))
    )
      return false;
    if (value.embed) {
      if (value.embed.$type === `${NAGI.post}#images`) {
        if (!images(value.embed.images, longArticle)) return false;
      } else if (value.embed.$type === `${NAGI.post}#video`) {
        if (!video(value.embed)) return false;
      } else if (value.embed.$type === `${NAGI.post}#gallery`) {
        if (!galleryItems(value.embed.items)) return false;
      } else if (value.embed.$type === `${NAGI.post}#quote`) {
        if (
          !ref(value.embed.record) ||
          (value.embed.images && !images(value.embed.images)) ||
          (value.embed.video && !video(value.embed.video))
        )
          return false;
      } else return false;
    }
    return true;
  }
  if (collection === NAGI.reaction) {
    if (!ref(value.subject) || typeof value.emoji !== "string") return false;
    if (value.bluemoji !== undefined)
      // カスタム絵文字。emoji はフォールバックテキストなので参照先のエイリアスと一致させる。
      return bluemojiRef(value.bluemoji) && value.emoji === value.bluemoji.name;
    return (
      graphemes(value.emoji.normalize("NFC")) === 1 &&
      Buffer.byteLength(value.emoji) <= 64
    );
  }
  if (collection === BLUEMOJI_ITEM)
    return (
      typeof value.name === "string" &&
      (value.alt === undefined || typeof value.alt === "string") &&
      (value.adultOnly === undefined || typeof value.adultOnly === "boolean") &&
      (value.copyOf === undefined || atUri(value.copyOf)) &&
      (value.labels === undefined || selfLabels(value.labels)) &&
      (value.fallbackText === undefined ||
        (typeof value.fallbackText === "string" &&
          value.fallbackText.length <= 10 &&
          graphemes(value.fallbackText) <= 1)) &&
      normalizeBluemojiFormats(value.formats) !== null
    );
  if (collection === NAGI.diary)
    return (
      did(value.subject) &&
      typeof value.date === "string" &&
      DIARY_DATE.test(value.date) &&
      !Number.isNaN(Date.parse(value.date)) &&
      typeof value.text === "string" &&
      value.text.length > 0 &&
      graphemes(value.text) <= 3000 &&
      Buffer.byteLength(value.text) <= 30000 &&
      (value.titleJa === undefined ||
        (typeof value.titleJa === "string" && graphemes(value.titleJa) <= 64)) &&
      (value.titleEn === undefined ||
        (typeof value.titleEn === "string" && graphemes(value.titleEn) <= 64)) &&
      (value.emoji === undefined ||
        (typeof value.emoji === "string" &&
          // 廃止前の1絵文字・3絵文字レコードを読み込むためだけに互換維持する。
          [1, 3].includes(graphemes(value.emoji)) &&
          Buffer.byteLength(value.emoji) <= 192)) &&
      (value.postCount === undefined ||
        (Number.isInteger(value.postCount) && value.postCount > 0)) &&
      (value.isPrivate === undefined ||
        typeof value.isPrivate === "boolean") &&
      (value.langs === undefined ||
        (Array.isArray(value.langs) &&
          value.langs.length <= 4 &&
          value.langs.every((lang: unknown) => typeof lang === "string")))
    );
  if (collection === NAGI.news) {
    let url: URL;
    try { url = new URL(value.url); } catch { return false; }
    return (
      ["http:", "https:"].includes(url.protocol) &&
      typeof value.articleId === "string" && value.articleId.length > 0 && value.articleId.length <= 512 &&
      typeof value.titleJa === "string" && value.titleJa.length > 0 && graphemes(value.titleJa) <= 300 &&
      Array.isArray(value.langs) && value.langs.includes("ja") &&
      (value.publishedAt === undefined || date(value.publishedAt))
    );
  }
  if (collection === NAGI.profile)
    return (
      typeof value.displayName === "string" &&
      graphemes(value.displayName) <= 64 &&
      (!value.description || graphemes(value.description) <= 256)
    );
  if (collection === NAGI.channel)
    return (
      typeof value.name === "string" &&
      value.name.trim().length > 0 &&
      graphemes(value.name) <= 50 &&
      (value.description === undefined ||
        (typeof value.description === "string" &&
          graphemes(value.description) <= 300)) &&
      (value.banner === undefined || bannerBlob(value.banner)) &&
      (value.pinnedPost === undefined || ref(value.pinnedPost))
    );
  if (collection === NAGI.radio)
    // 形だけ。本人の放送があるか・rkey が slotKey と一致するかは indexRadioShare が見る。
    return (
      typeof value.slotKey === "string" &&
      /^\d{4}-\d{2}-\d{2}-(?:08|14|20)$/.test(value.slotKey) &&
      date(value.createdAt)
    );
  if (collection === NAGI.omikuji)
    // 形だけ。引いたか・結び目が合うかは AppView が omikuji_draws を見て行う。
    // 紙の写し（title / items / comment*、#439）は**わざと見ない**。表示も照合も AppView の値で行い、
    // 写しは読まないので、型が壊れていても困るのは本人の控えだけ。ここで false にすると、
    // 照合（reconcileRepo）がレコードを「無い」ものとして削除に流し、結び目が外れて結び直せなくなる。
    return (
      Number.isInteger(value.year) &&
      value.year >= 2027 &&
      Number.isInteger(value.slot) &&
      value.slot >= 0 &&
      date(value.createdAt)
    );
  if (collection === NAGI.emojiExplanation)
    // botたんの解説（#385）。上限は getEmojiExplanations の lexicon と同じ。subject は絵文字への strongRef。
    // 判定と画像の cid の照合は取り込み側（emojiExplanationIngest.ts）で行う。
    return (
      ref(value.subject) &&
      atUri(value.subject.uri) &&
      value.subject.uri.split("/")[3] === BLUEMOJI_ITEM &&
      explanationText(value.short, 100, 260) &&
      explanationText(value.long, 140, 400) &&
      date(value.createdAt)
    );
  if (collection === NAGI.cardGet)
    // 形だけ。実際に引いたかの照合は AppView が card_draws を見て行う（applyMutation 側）。
    return (
      DATE_KEY.test(value.drawDate) &&
      ["my_nagi", "reaction", "anniversary"].includes(value.source) &&
      !!value.card &&
      Number.isInteger(value.card.volume) &&
      value.card.volume >= 0 &&
      Number.isInteger(value.card.id) &&
      value.card.id >= 1
    );
  if (collection === NAGI.emojiExplanationComment)
    // 形だけ。150書記素を超えた・空白だけの本文は取り込んで表示しない（7.4節）ので、ここでは
    // 落とさない。バイト数は Lexicon の maxLength を超えたら形が違うものとして取り込まない。
    // 絵文字の行が AppView に無くても取り込む（後から絵文字が取り込まれたら出す）。
    return (
      typeof value.subject === "string" &&
      BLUEMOJI_URI.test(value.subject) &&
      typeof value.text === "string" &&
      Buffer.byteLength(value.text) <= EMOJI_COMMENT_MAX_BYTES &&
      (value.langs === undefined ||
        (Array.isArray(value.langs) &&
          value.langs.length <= 3 &&
          value.langs.every((lang: unknown) => typeof lang === "string"))) &&
      date(value.createdAt)
    );
  if (collection === NAGI.zenkatsu)
    // ここで見るのは**形だけ**。所持・クールダウン・当日かの照合は AppView が DB を見て行う
    // （applyMutation 側）。形だけ通しても索引されないので、偽レコードは記録に出ない。
    return (
      DATE_KEY.test(value.themeDate) &&
      isValidZenkatsuSelection(value.cards) &&
      // 作者の意図は任意。上限は lexicon と同じ（300字・3000バイト）。
      (value.note === undefined ||
        (typeof value.note === "string" &&
          graphemes(value.note) <= 300 &&
          Buffer.byteLength(value.note) <= 3000)) &&
      (value.langs === undefined ||
        (Array.isArray(value.langs) &&
          value.langs.length <= 3 &&
          value.langs.every((lang: unknown) => typeof lang === "string")))
    );
  return false;
}
