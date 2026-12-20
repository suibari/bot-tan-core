import type { AppBskyEmbedExternal, BlobRef } from "@atproto/api";
import type {
  ScheduledPostExternal,
  ScheduledPostImage,
  ScheduledPostNightVideo,
  ScheduledPostRequest,
  ScheduledPostResult,
} from "@bsky-affirmative-bot/clients";
import { LeafletDiaryService, MemoryService } from "@bsky-affirmative-bot/clients";
import { shrinkImageToBytes } from "@bsky-affirmative-bot/bot-brain";
import { safeFetch } from "@bsky-affirmative-bot/shared-configs";
import retry from "async-retry";
import { agent } from "./bsky/agent.js";
import { buildNagiLinkedPost } from "./bsky/nagiLinkedPost.js";
import { post } from "./bsky/post.js";
import { postContinuous } from "./bsky/postContinuous.js";
import { repost } from "./bsky/repost.js";

async function publishLeafletDiaries(coverImage?: ScheduledPostImage) {
  if (!process.env.LEAFLET_USERNAME) {
    console.log("[INFO][DIARY] LEAFLET_USERNAME is not set. Skipping diary posting.");
    return;
  }

  let diaryCount = 1;
  try {
    diaryCount = (await MemoryService.getBotState("diary_count") || 0) + 1;
    await MemoryService.setBotState("diary_count", diaryCount);
  } catch (error) {
    console.error("[ERROR][DIARY] Failed to manage diary_count:", error);
  }

  for (const language of ["ja", "en"] as const) {
    try {
      await LeafletDiaryService.generateAndPostDiary(agent, diaryCount, language, coverImage);
    } catch (error) {
      console.error(`[ERROR][DIARY] Failed to publish ${language} diary:`, error);
    }
  }
}

/** 夜の動画をリポストする。失敗してもおやすみ本文は投稿する。 */
async function introduceNightVideo(
  video: ScheduledPostNightVideo,
): Promise<{ uri: string; cid: string } | undefined> {
  try {
    return await repost(video.uri, video.cid);
  } catch (error) {
    console.error("[ERROR][GOOD_NIGHT] Failed to repost night video:", error);
    return undefined;
  }
}

/** app.bsky.embed.external の thumb は 1,000,000 バイトまで。符号化の誤差ぶん少し下げる。 */
const EXTERNAL_THUMB_MAX_BYTES = 950_000;
/** 縮める前に受け取る上限。記事の OGP 画像は数 MB のこともあるが、それ以上は読まない。 */
const EXTERNAL_THUMB_FETCH_LIMIT = 8_000_000;

async function readLimited(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("thumbnail body is empty");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > limit) throw new Error("thumbnail exceeds fetch limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

/**
 * リンクカード（気まぐれポストで紹介する Nagi のニュース）を組み立てる。
 * サムネは記事の画像を取って blob にする。取れなければサムネ無しのカードで出す。
 */
export async function buildScheduledExternal(
  external: ScheduledPostExternal,
  dependencies: {
    fetchImage?: typeof safeFetch;
    upload?: (data: Buffer, mimeType: string) => Promise<BlobRef>;
  } = {},
): Promise<AppBskyEmbedExternal.External> {
  const card: AppBskyEmbedExternal.External = {
    uri: external.uri,
    title: external.title,
    description: external.description,
  };
  if (!external.thumbUrl) return card;
  try {
    const response = await (dependencies.fetchImage ?? safeFetch)(external.thumbUrl);
    if (!response.ok) throw new Error(`thumbnail HTTP ${response.status}`);
    const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const raw = await readLimited(response, EXTERNAL_THUMB_FETCH_LIMIT);
    const image = await shrinkImageToBytes(raw, mimeType, EXTERNAL_THUMB_MAX_BYTES);
    if (!image) throw new Error("thumbnail could not fit the blob limit");
    const upload = dependencies.upload ??
      (async (data: Buffer, encoding: string) => (await agent.uploadBlob(data, { encoding })).data.blob);
    return { ...card, thumb: await upload(image.data, image.mimeType) };
  } catch (error) {
    console.warn(`[WARN][SCHEDULED_POST] Link card thumbnail unavailable: ${external.thumbUrl}`, error);
    return card;
  }
}

/** app.bsky.embed.images の画像は 1,000,000 バイトまで。 */
const IMAGE_BLOB_MAX_BYTES = 1_000_000;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

/** request.image を付けるのはおはよう・気まぐれだけ（おやすみの image は Leaflet の日記にだけ使う）。 */
export function attachesScheduledImage(kind: ScheduledPostRequest["kind"]): boolean {
  return kind === "morning" || kind === "whimsical";
}

/**
 * Bluesky の投稿に付ける絵。おはよう・気まぐれは `image`（いまのbotたん）、おやすみは
 * `spriteImage`（いまのbotたんの寝姿、#353）。おやすみの `image`（その日の絵）は決して返さない。
 */
export function scheduledPostImage(request: ScheduledPostRequest): ScheduledPostImage | undefined {
  if (request.kind === "good-night") return request.spriteImage;
  return attachesScheduledImage(request.kind) ? request.image : undefined;
}

/**
 * 「いまのbotたん」の1枚絵を blob として上げる。上げられなければ絵なしで投稿する
 * （本文のほうが本体。Nagi の uploadScheduledImage と同じ扱い）。
 */
export async function uploadScheduledImage(
  image: ScheduledPostImage,
  upload: (data: Buffer, mimeType: string) => Promise<BlobRef> = async (data, encoding) =>
    (await agent.uploadBlob(data, { encoding })).data.blob,
): Promise<{ blob: BlobRef; alt: string; aspectRatio?: { width: number; height: number } } | undefined> {
  try {
    if (!IMAGE_MIME_TYPES.has(image.mimeType)) throw new Error(`unsupported image type: ${image.mimeType}`);
    const data = Buffer.from(image.dataBase64, "base64");
    if (data.length === 0 || data.length > IMAGE_BLOB_MAX_BYTES) {
      throw new Error(`image size out of range: ${data.length}`);
    }
    return {
      blob: await upload(data, image.mimeType),
      alt: image.alt,
      ...(image.width > 0 && image.height > 0 ? { aspectRatio: { width: image.width, height: image.height } } : {}),
    };
  } catch (error) {
    console.warn("[WARN][SCHEDULED_POST] Bluesky への画像アップロードに失敗した。絵なしで出す:", error);
    return undefined;
  }
}

/** 2本目（カードの返信）の本文。カードの見出しをそのまま使う（新しい文面は作らない）。 */
export function newsCardReplyText(external: AppBskyEmbedExternal.External): string {
  const graphemes = Array.from(new Intl.Segmenter("ja", { granularity: "grapheme" }).segment(external.title), (s) => s.segment);
  return graphemes.length > 300 ? `${graphemes.slice(0, 299).join("")}…` : external.title;
}

type PostFn = typeof post;

const withRetry = (postImpl: PostFn): PostFn => (record, embed, options) =>
  retry(() => postImpl(record, embed, options), {
    retries: 2,
    onRetry: (error, attempt) => {
      console.warn(`[WARN][SCHEDULED_POST] Bluesky retry ${attempt}:`, error);
    },
  });

export async function publishScheduledPost(
  request: ScheduledPostRequest,
  dependencies: { post?: PostFn; uploadImage?: typeof uploadScheduledImage } = {},
): Promise<ScheduledPostResult> {
  const postImpl = withRetry(dependencies.post ?? post);
  let nightVideoRepost: { uri: string; cid: string } | undefined;
  if (request.kind === "good-night") {
    if (request.nightVideo) {
      nightVideoRepost = await introduceNightVideo(request.nightVideo);
    }
    await publishLeafletDiaries(request.image);
  }

  // ★ おやすみの request.image を投稿に付けてはいけない。
  //
  // おやすみの絵（botたんが1日1枚描く絵）は、**Nagi と Leaflet には出すが Bluesky には出さない**
  // という決めになっている。この経路が受け取るのは、Leaflet の日記が Bluesky 側のおやすみポストの
  // 副作用として発行されているから。Bluesky に付けるのは「いまのbotたん」の1枚絵だけで、
  // おはよう・気まぐれは image、おやすみは別フィールドの spriteImage で受け取る（#338、#353）。
  // 画像とカードはリトライの外で一度だけ作る（失敗のたびに孤児 blob を増やさない）。
  const postImage = scheduledPostImage(request);
  const image = postImage
    ? await (dependencies.uploadImage ?? uploadScheduledImage)(postImage)
    : undefined;
  const external = request.external ? await buildScheduledExternal(request.external) : undefined;
  // Bluesky の投稿は画像とリンクカードを同時に持てない。両方あるときは、1本目に絵（まず botたんの
  // 様子を見てもらう）、その返信の2本目にニュースのカードを出す。絵が無い回は今までどおり1本目にカード。
  const cardInReply = Boolean(image && external);
  const firstPostLink = buildNagiLinkedPost(request.nagiLink, request.nagiPost?.uri);

  // 本文が長いとスレッドに分かれる。カードの返信は、本文の最後の1本に続ける。
  let lastPost: { uri: string; cid: string } | undefined;
  const result = await postContinuous(
    [request.text, request.footer].filter(Boolean).join("\n\n"),
    undefined,
    image,
    undefined,
    cardInReply ? undefined : external,
    // 続きの投稿が失敗しても、投稿済みの先頭に戻らず失敗した1本を再試行する。
    async (record, embed, options) => {
      lastPost = await postImpl(record, embed, options);
      return lastPost;
    },
    firstPostLink,
  );

  if (cardInReply && external) {
    try {
      await postImpl({
        $type: "app.bsky.feed.post",
        text: newsCardReplyText(external),
        createdAt: new Date().toISOString(),
        reply: { root: result, parent: lastPost ?? result },
        embed: { $type: "app.bsky.embed.external", external },
      });
    } catch (error) {
      // 1本目は出ているので、定期ポストとしては成功扱いにする（二重投稿を避ける）。
      console.error("[ERROR][SCHEDULED_POST] ニュースのカードを返信で出せなかった:", error);
    }
  }
  return nightVideoRepost ? { ...result, nightVideoRepost } : result;
}
