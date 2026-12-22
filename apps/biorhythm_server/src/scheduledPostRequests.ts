import type {
  ScheduledPostExternal,
  ScheduledPostImage,
  ScheduledPostNagiLink,
  ScheduledPostPublishRequest,
} from "@bsky-affirmative-bot/clients";
import { nagiNewsPageUrl, type ScheduledPostNews } from "@bsky-affirmative-bot/database";
import { buildGoodNightPostTexts, buildWhimsicalPostTexts } from "./scheduledPostContent.js";

type GeneratedTexts = { textJa: string; textEn: string };

/**
 * Bluesky の定期ポストは1つの言語で書き、もう一方の言語は Nagi の同じ投稿へのリンクにする。
 * Nagi の投稿は日本語の原文に英訳を添えてあり、閲覧者の言語で表示される。
 */
export const NAGI_LINK_FROM_JA: ScheduledPostNagiLink = { label: "🌐 English" };
export const NAGI_LINK_FROM_EN: ScheduledPostNagiLink = { label: "🌐 日本語" };

/**
 * Fediverse（Misskey）の本文。Bluesky と同じ1つの言語の本文に、Bluesky でも続ける末尾
 * （ハッシュタグ・曲など）をそのまま続ける。Misskey は 3,000 字まで1ノートで出せるので切らず、
 * Nagi へのリンクも付けない（docs/fedi-bot.md「定期ポスト」）。
 */
export function fediScheduledText(...parts: (string | undefined | null)[]): string {
  return parts.filter((part): part is string => Boolean(part?.trim())).join("\n\n");
}

/**
 * 生成結果から、各投稿で許可する送信要素だけを明示的に組み立てる。
 *
 * `sprite` は「いまのbotたん」のドット絵を空に載せた1枚絵（scheduledSpriteImage.ts）。
 * Bluesky と Fediverse にだけ付ける（おやすみの Bluesky は `spriteImage` で渡す、#353）。
 * Nagi には付けない（Nagi の中では「いまのbotたん」のカードで常に見えているため。#338）。
 *
 * 気まぐれの `nagiImage` は suibariLoRA の場面絵（#345、whimsicalSceneImage.ts）。こちらは
 * **Nagi にだけ**付ける。上の「カードで見えている」はドット絵の話で、AI の場面絵には当てはまらない
 * （2026-12-20 オーナー決定で取り消し）。AI 生成絵は Nagi に閉じるので Bluesky・Fediverse には渡さない。
 * おはようには場面絵を付けない。
 */
export function buildMorningPostRequest(
  generated: GeneratedTexts,
  sprite?: ScheduledPostImage | null,
): ScheduledPostPublishRequest {
  const hashtags = "#全肯定質問コーナー #BottansQuestion";
  return {
    kind: "morning",
    contentByTarget: {
      bsky: {
        text: generated.textJa,
        footer: hashtags,
        nagiLink: NAGI_LINK_FROM_JA,
        ...(sprite ? { image: sprite } : {}),
      },
      fedi: { text: fediScheduledText(generated.textJa, hashtags), ...(sprite ? { image: sprite } : {}) },
      nagi: {
        text: `${generated.textJa}\n\n${hashtags}`,
        langs: ["ja"],
        translations: [{ lang: "en", text: `${generated.textEn}\n\n${hashtags}` }],
      },
    },
  };
}

/**
 * Bluesky のリンクカード。行き先は Nagi のニュースページ（みんなのコメントも読める）で、
 * サムネイルは記事の画像。英語の回は英訳見出しがあればそれを使う。
 */
export function buildNagiNewsExternal(
  news: ScheduledPostNews,
  isJapanesePost: boolean,
): ScheduledPostExternal {
  const title = isJapanesePost ? news.titleJa : news.titleEn ?? news.titleJa;
  return {
    uri: nagiNewsPageUrl(news.rkey),
    title,
    description: [news.sourceName, isJapanesePost ? "Nagi のニュース" : "News on Nagi"]
      .filter(Boolean)
      .join(" · "),
    ...(news.imageUrl ? { thumbUrl: news.imageUrl } : {}),
  };
}

export function buildWhimsicalPostRequest(params: {
  generated: GeneratedTexts;
  song: { title: string; artist: string; url: string } | null;
  isJapanesePost: boolean;
  news?: ScheduledPostNews | null;
  /** いまのbotたんの1枚絵。Bluesky と Fediverse にだけ付ける（buildMorningPostRequest と同じ）。 */
  sprite?: ScheduledPostImage | null;
  /** 毎回描く場面絵（AI 生成、#345。描けなかった回は無い）。Nagi にだけ付ける。ニュースの引用（#quote）と同居する。 */
  nagiImage?: ScheduledPostImage | null;
}): ScheduledPostPublishRequest {
  const { generated, song, isJapanesePost, news, sprite, nagiImage } = params;
  const moodSong = song ? `MyMoodSong:\n${song.title} - ${song.artist}\n${song.url}` : "";
  const texts = buildWhimsicalPostTexts({
    textJa: generated.textJa,
    textEn: generated.textEn,
    moodSong,
  });
  return {
    kind: "whimsical",
    contentByTarget: {
      bsky: {
        text: isJapanesePost ? generated.textJa : generated.textEn,
        ...(moodSong ? { footer: moodSong } : {}),
        nagiLink: isJapanesePost ? NAGI_LINK_FROM_JA : NAGI_LINK_FROM_EN,
        // 絵とカードが両方あるときは、Bluesky サーバが絵の投稿にカードの返信を続ける（2本構成）
        ...(news ? { external: buildNagiNewsExternal(news, isJapanesePost) } : {}),
        ...(sprite ? { image: sprite } : {}),
      },
      // Misskey にリンクカードの指定は無い。本文に URL を置けば、クライアントが OGP からプレビューを
      // 出す（添付の絵とは別枠で描くので、Bluesky のように2本に分けなくてよい）。
      // Misskey のユーザーは大半が日本語話者なので、Bluesky が英語の回でも日本語で出す。
      fedi: {
        text: fediScheduledText(
          generated.textJa,
          moodSong,
          news ? nagiNewsPageUrl(news.rkey) : undefined,
        ),
        ...(sprite ? { image: sprite } : {}),
      },
      nagi: {
        text: texts.nagiJa,
        langs: ["ja"],
        translations: [{ lang: "en", text: texts.nagiEn }],
        ...(news ? { quote: { uri: news.uri, cid: news.cid } } : {}),
        ...(nagiImage ? { image: nagiImage } : {}),
      },
    },
  };
}

export function buildGoodNightPostRequest(params: {
  generated: GeneratedTexts;
  nightVideo?: { uri: string; cid: string } | null;
  /** その日の絵（AI 生成）。Nagi と Leaflet の日記にだけ使う。 */
  image?: ScheduledPostImage | null;
  /** いまのbotたんの1枚絵（寝姿のドット絵）。Bluesky と Fediverse にだけ付ける。 */
  sprite?: ScheduledPostImage | null;
}): ScheduledPostPublishRequest {
  const { generated, nightVideo, image, sprite } = params;
  const texts = buildGoodNightPostTexts({
    textJa: generated.textJa,
    textEn: generated.textEn,
  });
  return {
    kind: "good-night",
    contentByTarget: {
      // Blueskyサーバへ渡す image（その日の絵）はLeaflet日記用。Bluesky投稿自体には添付しない
      // （Bluesky サーバは image をおはよう・気まぐれにだけ付ける）。
      // 投稿に付けるのは、別フィールドの spriteImage（いまのbotたんの寝姿）だけ（#353）。
      bsky: {
        text: generated.textJa,
        nagiLink: NAGI_LINK_FROM_JA,
        ...(image ? { image } : {}),
        ...(sprite ? { spriteImage: sprite } : {}),
        ...(nightVideo
          ? { nightVideo: { uri: nightVideo.uri, cid: nightVideo.cid } }
          : {}),
      },
      // いまのbotたんの1枚絵（おはよう・気まぐれと同じ経路。就寝時なので寝姿）と夜の動画を添える
      // （絵 → 動画の順）。動画は Fediverse サーバが PDS から mp4 を取って上げ直す。
      // **その日の絵（image）は渡さない。** AI 生成のその日の絵は Nagi（と Leaflet の日記）に閉じる
      // （2026-12-20 オーナー決定、#338）。
      fedi: {
        text: fediScheduledText(generated.textJa),
        ...(sprite ? { image: sprite } : {}),
        ...(nightVideo ? { nightVideo: { uri: nightVideo.uri, cid: nightVideo.cid } } : {}),
      },
      nagi: {
        text: texts.nagiJa,
        langs: ["ja"],
        translations: [{ lang: "en", text: texts.nagiEn }],
        ...(image ? { image } : {}),
        // Nagi は動画ポストの blob をそのまま参照して載せる（上げ直さない）。
        ...(nightVideo
          ? { nightVideo: { uri: nightVideo.uri, cid: nightVideo.cid } }
          : {}),
      },
    },
  };
}

/**
 * ひとりごと。**Nagi 専用なので bsky キーを持たせない。** ハッシュタグも曲も付けない。
 */
export function buildMonologuePostRequest(params: {
  generated: GeneratedTexts;
  image?: ScheduledPostImage | null;
}): ScheduledPostPublishRequest {
  const { generated, image } = params;
  return {
    kind: "monologue",
    contentByTarget: {
      nagi: {
        text: generated.textJa,
        langs: ["ja"],
        translations: [{ lang: "en", text: generated.textEn }],
        ...(image ? { image } : {}),
      },
    },
  };
}
