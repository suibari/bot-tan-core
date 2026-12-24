import type {
  ScheduledPostImage,
  ScheduledPostNightVideo,
  ScheduledPostQuote,
  ScheduledPostRequest,
  ScheduledPostResult,
} from "@bsky-affirmative-bot/clients";
import { NAGI, type NagiImage, type NagiPost, type NagiVideo } from "@bsky-affirmative-bot/nagi-lexicon";
import { resolveNightVideoBlob } from "@bsky-affirmative-bot/bot-runtime";
import retry from "async-retry";
import { agent } from "./agent.js";
import { publishNagiPost } from "./nagiPost.js";
import { clipNagiPostText } from "./nagiPostText.js";
import { seedNagiTranslations } from "./appviewInternal.js";
import { decorateMonologue } from "./monologueEmojis.js";

/**
 * 添付画像を blob として上げ、レコードに載る JSON 形へ直す。
 *
 * uploadBlob が返すのは BlobRef クラスで、ref は CID、$type は toJSON でしか付かない。
 * nagiLinkCards の thumb と同じ変換をここでもやる。
 *
 * 失敗しても投稿自体は通す。**絵はおやすみポストの飾りで、本文のほうが本体**なので、
 * 画像の都合で投稿を落とさない。
 */
export async function uploadScheduledImage(image: ScheduledPostImage): Promise<NagiImage | null> {
  try {
    const data = Buffer.from(image.dataBase64, "base64");
    const { blob } = (await agent.uploadBlob(data, { encoding: image.mimeType })).data;
    return {
      image: {
        $type: "blob",
        ref: { $link: blob.ref.toString() },
        mimeType: blob.mimeType,
        size: blob.size,
      },
      alt: image.alt,
      ...(image.width && image.height
        ? { aspectRatio: { width: image.width, height: image.height } }
        : {}),
    };
  } catch (error) {
    console.warn("[WARN][SCHEDULED_POST] Nagi への画像アップロードに失敗した:", error);
    return null;
  }
}

/**
 * 夜の動画（botたんが Bluesky に投稿した動画ポスト）の blob を、Nagi の #video の形で返す。
 *
 * **動画は上げ直さない。** Bluesky と Nagi の botたんは同じアカウントなので、mp4 はすでに
 * 同じ PDS にあり、video.bsky.app での変換も済んでいる。Nagi のレコードから同じ blob を
 * 参照すれば、再生も同じ HLS になる。別アカウントの投稿だと blob が自分の PDS に無いので
 * 使わない。blob の取り出しは Fediverse と共通（bot-runtime の resolveNightVideoBlob）。
 *
 * 失敗しても投稿自体は通す（絵と同じく飾りの扱い）。
 */
export async function resolveNightVideo(
  nightVideo: ScheduledPostNightVideo,
): Promise<NagiVideo | null> {
  try {
    const blob = await resolveNightVideoBlob(nightVideo, {
      botDid: agent.session?.did ?? process.env.NAGI_BOT_DID,
      getRecord: async ({ repo, rkey }) =>
        (await agent.com.atproto.repo.getRecord({ repo, collection: "app.bsky.feed.post", rkey })).data.value,
    });
    return {
      video: {
        $type: "blob",
        ref: { $link: blob.cid },
        mimeType: blob.mimeType,
        size: blob.size,
      },
      ...(blob.alt ? { alt: blob.alt } : {}),
      ...(blob.aspectRatio ? { aspectRatio: blob.aspectRatio } : {}),
    };
  } catch (error) {
    console.warn("[WARN][SCHEDULED_POST] 夜の動画を Nagi に載せられなかった:", error);
    return null;
  }
}

/**
 * 絵と動画は1投稿に両方載せる。両方あるときだけ #gallery（画像と動画を混ぜられる唯一の形）。
 * 並びは「絵 → 動画」。
 *
 * 引用（気まぐれポストで紹介する Nagi のニュース）があれば #quote にする。#quote は画像と
 * 動画を併せ持てるので、どちらと重なっても落とさない。
 */
export function scheduledPostEmbed(
  image: NagiImage | null,
  video: NagiVideo | null,
  quote?: ScheduledPostQuote | null,
): NagiPost["embed"] {
  if (quote) {
    return {
      $type: `${NAGI.post}#quote`,
      record: { uri: quote.uri, cid: quote.cid },
      ...(image ? { images: [image] } : {}),
      ...(video ? { video } : {}),
    };
  }
  if (image && video) {
    return {
      $type: `${NAGI.post}#gallery`,
      items: [
        { $type: `${NAGI.post}#image`, ...image },
        { $type: `${NAGI.post}#video`, ...video },
      ],
    };
  }
  if (video) return { $type: `${NAGI.post}#video`, ...video };
  if (image) return { $type: `${NAGI.post}#images`, images: [image] };
  return undefined;
}

/**
 * ひとりごとだけ、カスタム絵文字を入れた本文と英訳に差し替える（#433）。
 * 飾れなかったときは request をそのまま返す（元の本文で出す）。
 */
export async function withMonologueEmojis(
  request: ScheduledPostRequest,
  decorate: typeof decorateMonologue = decorateMonologue,
): Promise<{ request: ScheduledPostRequest; preferredEmojis?: Array<{ name: string; uri: string }> }> {
  if (request.kind !== "monologue") return { request };
  const en = request.translations?.find(({ lang }) => lang === "en");
  // 英訳にも同じ :name: を入れないと、英語表示で :name: のまま見える。英訳が無ければ入れない。
  if (!en) return { request };
  const decorated = await decorate({ textJa: request.text, textEn: en.text });
  if (!decorated) return { request };
  return {
    request: {
      ...request,
      text: decorated.textJa,
      translations: request.translations!.map((translation) =>
        translation === en ? { ...translation, text: decorated.textEn } : translation,
      ),
    },
    preferredEmojis: decorated.emojis,
  };
}

export async function publishScheduledPost(
  original: ScheduledPostRequest,
  options: { decorateMonologue?: typeof decorateMonologue } = {},
): Promise<ScheduledPostResult> {
  // 生成（Ollama）はリトライの外で1回だけ。投稿のリトライで選び直さない。
  const { request, preferredEmojis } = await withMonologueEmojis(original, options.decorateMonologue);
  // 画像は先に上げておく。リトライの中で毎回上げ直すと、失敗するたびに孤児 blob が増える。
  const nagiImage = request.image ? await uploadScheduledImage(request.image) : null;
  const nagiVideo = request.nightVideo ? await resolveNightVideo(request.nightVideo) : null;
  // 本文中のURLは共通処理でリンクカードになる。linkCards は embed と別枠なので併用できる。
  const embed = scheduledPostEmbed(nagiImage, nagiVideo, request.quote);

  return retry(async () => {

    const post = await publishNagiPost({
      text: request.text,
      label: "SCHEDULED_POST",
      ...(preferredEmojis?.length ? { preferredEmojis } : {}),
      ...(request.langs?.length ? { langs: request.langs } : {}),
      ...(embed ? { embed } : {}),
    });
    // Gemini が本文と一緒に作った対訳を翻訳キャッシュへ入れておく。これを入れないと
    // 英語圏のユーザーには機械翻訳が表示されてしまう。日本語本文と同じ規則でクリップして
    // おかないと、訳文だけ日本語に無い内容を含むことになる。
    if (request.translations?.length) {
      void seedNagiTranslations(
        post.uri,
        request.translations.map((translation) => ({
          lang: translation.lang,
          text: clipNagiPostText(translation.text, "SCHEDULED_POST"),
        })),
      );
    }
    return post;
  }, {
    retries: 2,
    onRetry: (error, attempt) => {
      console.warn(`[WARN][SCHEDULED_POST] Nagi retry ${attempt}:`, error);
    },
  });
}
