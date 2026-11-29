import { Type } from "@google/genai";
import { generateContentWithRetry } from "./util.js";
import { getLastFmTopTracks, type LastFmTopTracksOptions } from "../api/lastfm/index.js";

/**
 * 占いのラッキー項目のうち「作品」を、実在が確かめられたものに限って選ぶ。
 *
 * 以前は「ジャンル2つをあわせもつ作品の具体的な名称」をモデルに直接書かせていた。
 * 12B のローカルモデルは条件に合う実在作を思い付けないと、それらしい題名を作る
 * （2026-11-29 の試行で作品系30件中およそ10件が架空・誤り。「レゲエの調べ（架空の
 * クラシック調レゲエ）」のように自分で架空と書いた例まであった）。
 *
 * - 音楽は Last.fm のタグ別人気曲からコードが選ぶ。曲名とアーティストは API の応答そのもの。
 * - 映画・アニメ・ゲームは、モデルに候補を複数出させて Wikipedia で記事の有無と種別を確かめ、
 *   通ったものだけを使う。記事の冒頭はプロンプトへ渡し、選んだ理由も事実に寄せる。
 */

export type LuckyWorkKind = "movie" | "anime" | "game";

export type VerifiedLucky = {
  /** 画像へそのまま描く名称。 */
  name: string;
  /** 理由を書かせるときの参考情報（Wikipedia の冒頭や Last.fm のタグ）。 */
  summary: string;
};

type FetchLike = typeof fetch;

const WIKIPEDIA_TIMEOUT_MS = 8_000;
const SUMMARY_MAX_CHARS = 240;
/** 外部サービスへは汎用のクライアント名だけを名乗る。 */
const USER_AGENT = "bot-tan-fortune/0.1";

const KIND_LABEL: Record<LuckyWorkKind, { ja: string; en: string }> = {
  movie: { ja: "映画", en: "film" },
  anime: { ja: "アニメ", en: "anime" },
  game: { ja: "ゲーム", en: "video game" },
};

/** 記事の冒頭にこれが無ければ、同名の別物（戯曲・一般名詞など）とみなす。 */
const KIND_KEYWORDS: Record<LuckyWorkKind, { ja: string[]; en: string[] }> = {
  movie: { ja: ["映画"], en: ["film", "movie"] },
  anime: { ja: ["アニメ"], en: ["anime", "animated"] },
  game: { ja: ["ゲーム"], en: ["video game", "game"] },
};

/** 素の題名で別物に当たったときに試す曖昧さ回避の記事名。 */
const KIND_SUFFIXES: Record<LuckyWorkKind, { ja: string[]; en: string[] }> = {
  movie: { ja: [" (映画)"], en: [" (film)"] },
  anime: { ja: [" (アニメ)"], en: [" (anime)", " (TV series)"] },
  game: { ja: [" (ゲーム)"], en: [" (video game)"] },
};

type WikipediaPage = {
  title?: string;
  missing?: boolean;
  invalid?: boolean;
  extract?: string;
  pageprops?: { disambiguation?: string };
};

/** TextExtracts が冒頭を返せるのは1リクエスト20ページまで。 */
const WIKIPEDIA_BATCH_SIZE = 20;

/**
 * 複数の記事名をまとめて引き、「問い合わせた名前 → 記事」の対応にして返す。
 *
 * 候補ごとに1リクエストずつ投げると、占い1回で数十回になり 429 を返される
 * （2026-11-29 の PoC で15回中6回、作品枠が全滅した）。
 */
async function fetchWikipediaPages(
  titles: string[],
  lang: "ja" | "en",
  fetchImpl: FetchLike,
): Promise<Map<string, WikipediaPage>> {
  const result = new Map<string, WikipediaPage>();
  for (let offset = 0; offset < titles.length; offset += WIKIPEDIA_BATCH_SIZE) {
    const chunk = titles.slice(offset, offset + WIKIPEDIA_BATCH_SIZE);
    const params = new URLSearchParams({
      action: "query",
      format: "json",
      formatversion: "2",
      redirects: "1",
      prop: "extracts|pageprops",
      exintro: "1",
      explaintext: "1",
      exlimit: "max",
      titles: chunk.join("|"),
    });
    const url = `https://${lang}.wikipedia.org/w/api.php?${params}`;
    const request = () => fetchImpl(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(WIKIPEDIA_TIMEOUT_MS),
    });
    // PoC でタイムアウトが15回中2回あった。1度だけ取り直す。
    const response = await request().catch(() => request());
    if (!response.ok) throw new Error(`Wikipedia HTTP ${response.status}`);
    const body = await response.json() as {
      query?: {
        normalized?: Array<{ from: string; to: string }>;
        redirects?: Array<{ from: string; to: string }>;
        pages?: WikipediaPage[];
      };
    };
    const normalized = new Map((body.query?.normalized ?? []).map(({ from, to }) => [from, to]));
    const redirects = new Map((body.query?.redirects ?? []).map(({ from, to }) => [from, to]));
    const pages = new Map((body.query?.pages ?? []).flatMap((page) => page.title ? [[page.title, page]] : []));
    for (const title of chunk) {
      const normal = normalized.get(title) ?? title;
      const page = pages.get(redirects.get(normal) ?? normal);
      if (page) result.set(title, page);
    }
  }
  return result;
}

function trimSummary(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_MAX_CHARS ? `${flat.slice(0, SUMMARY_MAX_CHARS)}…` : flat;
}

function mentionsKind(extract: string, kind: LuckyWorkKind, lang: "ja" | "en"): boolean {
  const haystack = lang === "en" ? extract.toLowerCase() : extract;
  return KIND_KEYWORDS[kind][lang].some((word) => haystack.includes(word));
}

/** 題名から括弧書きの種別（「(映画)」など）を落として、画像に描く名称にする。 */
function displayTitle(title: string): string {
  return title.replace(/\s*[（(][^）)]*[）)]\s*$/u, "").trim() || title;
}

function cleanTitle(title: string): string {
  return title.replace(/^[「『"']|[」』"']$/g, "").trim();
}

/**
 * 「(映画)」などの付いた記事を先に見る。素の題名だと原作小説や漫画の記事へ転送されて、
 * 画像に描く名前が映画の題名とずれる（PoC で「来る」→「ぼぎわんが、来る」になった）。
 */
function variantsOf(title: string, kind: LuckyWorkKind, lang: "ja" | "en"): string[] {
  return [...KIND_SUFFIXES[kind][lang].map((suffix) => `${title}${suffix}`), title];
}

function acceptPage(page: WikipediaPage | undefined, kind: LuckyWorkKind, lang: "ja" | "en"): VerifiedLucky | undefined {
  if (!page || page.missing || page.invalid || !page.title) return undefined;
  if (page.pageprops?.disambiguation !== undefined) return undefined;
  const extract = page.extract ?? "";
  if (!mentionsKind(extract, kind, lang)) return undefined;
  return { name: displayTitle(page.title), summary: trimSummary(extract) };
}

/**
 * 候補を順不同で当たり、指定の種別の作品として Wikipedia に載っている最初のものを返す。
 * 素の題名で別物（戯曲・一般名詞・曖昧さ回避）に当たったら「(映画)」などを付けた記事も見る。
 * 通信に失敗したら1件も通さない（確かめられない名前は使わない）。
 */
export async function pickVerifiedWork(
  candidates: string[],
  kind: LuckyWorkKind,
  lang: "ja" | "en",
  fetchImpl: FetchLike = fetch,
): Promise<{ work?: VerifiedLucky; rejected: string[] }> {
  const shuffled = [...new Set(candidates.map(cleanTitle).filter(Boolean))]
    .sort(() => Math.random() - 0.5);
  if (shuffled.length === 0) return { rejected: [] };

  let pages: Map<string, WikipediaPage>;
  try {
    pages = await fetchWikipediaPages(shuffled.flatMap((title) => variantsOf(title, kind, lang)), lang, fetchImpl);
  } catch (error) {
    console.warn(`[WARN][FORTUNE] Wikipedia lookup failed (${kind}):`, error);
    return { rejected: shuffled };
  }

  const rejected: string[] = [];
  for (const title of shuffled) {
    for (const variant of variantsOf(title, kind, lang)) {
      const work = acceptPage(pages.get(variant), kind, lang);
      if (work) return { work, rejected };
    }
    rejected.push(title);
  }
  return { rejected };
}

const CANDIDATE_COUNT = 8;

/**
 * 種別ごとに作品の候補をモデルに出させる（1回の呼び出しでまとめて）。
 * ここで出た名前はまだ信用しない。pickVerifiedWork が Wikipedia で絞る。
 */
export async function generateWorkCandidates(
  requests: Array<{ kind: LuckyWorkKind; genre: string }>,
  ja: boolean,
): Promise<Partial<Record<LuckyWorkKind, string[]>>> {
  if (requests.length === 0) return {};
  const place = ja ? "日本" : "世界";
  const lines = requests.map(({ kind, genre }) =>
    `* ${kind}: 「${genre}」の要素がある、${place}で広く知られている実在の${KIND_LABEL[kind].ja}の正式タイトルを${CANDIDATE_COUNT}つ。`,
  );

  const prompt =
`次の種別ごとに、実在する作品のタイトルだけを挙げてください。
${lines.join("\n")}
条件:
* 誰でも名前を聞いたことがあるような有名作から選ぶこと。知らない作品や自信のない作品は挙げない。
* 架空の作品・タイトルを作ってはいけない。ジャンルにぴったり合う作品が思い付かなければ、近いジャンルの有名作でよい。
* タイトルは${ja ? "日本で一般に使われている表記（日本語の正式タイトル）" : "English official title"}で書き、説明・年・括弧書きを付けない。`;

  const properties = Object.fromEntries(requests.map(({ kind }) => [
    kind,
    { type: Type.ARRAY, items: { type: Type.STRING }, description: `${KIND_LABEL[kind].ja}のタイトル` },
  ]));

  const response = await generateContentWithRetry({
    feature: "BSKY_FORTUNE",
    maxTextLength: null,
    contents: [prompt],
    config: {
      // 同じ題名を延々と繰り返して JSON が閉じず、57秒かかった回があった。
      // 題名8件×3種別なら数百トークンで足りる。
      maxOutputTokens: 512,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties,
        required: requests.map(({ kind }) => kind),
      },
    },
  });

  try {
    const json = JSON.parse(response.text || "{}") as Record<string, unknown>;
    return Object.fromEntries(requests.map(({ kind }) => {
      const value = json[kind];
      return [kind, Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []];
    }));
  } catch (error) {
    console.warn("[WARN][FORTUNE] Failed to parse work candidates:", error);
    return {};
  }
}

/** 日本語の占いで使うタグ。city pop / japanese jazz は K-POP や海外勢が混ざるので外した。 */
const MUSIC_TAGS_JA = ["j-pop", "j-rock", "anime", "japanese", "shibuya-kei", "visual kei"];
const MUSIC_TAGS_EN = ["pop", "rock", "jazz", "classical", "electronic", "hip-hop", "rnb", "reggae", "country", "instrumental"];

/** Last.fm のタグ別人気曲から1曲選ぶ。失敗したら undefined。 */
export async function pickLuckyMusic(
  ja: boolean,
  options: LastFmTopTracksOptions = {},
): Promise<VerifiedLucky | undefined> {
  const tags = ja ? MUSIC_TAGS_JA : MUSIC_TAGS_EN;
  const tag = tags[Math.floor(Math.random() * tags.length)];
  try {
    const tracks = await getLastFmTopTracks(tag, { limit: 50, ...options });
    if (tracks.length === 0) return undefined;
    const track = tracks[Math.floor(Math.random() * tracks.length)];
    return {
      name: `${track.title} / ${track.artist}`,
      // タグ名を渡すと「j-rockのタグで人気だから」と理由に書かれるので渡さない。
      // 曲の中身は分からないので、歌詞や曲調を作らせないよう明記する。
      summary: ja
        ? `${track.artist} の楽曲「${track.title}」。曲調や歌詞の情報は無いので、それらに触れず、曲名やアーティストから連想できる範囲で理由を書くこと。`
        : `"${track.title}" by ${track.artist}. No information about its sound or lyrics is available, so do not describe them; base the reason on the title or artist.`,
    };
  } catch (error) {
    console.warn(`[WARN][FORTUNE] Last.fm lookup failed for tag ${tag}:`, error);
    return undefined;
  }
}
