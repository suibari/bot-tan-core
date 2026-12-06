import { Type } from "@google/genai";
import { generateContentWithRetry } from "./util.js";
import {
  getItunesTopSongs,
  ITUNES_GENRE_IDS,
  warnUnlessCatalogPaused,
} from "../api/catalog/index.js";
import { gatewayWikipediaQuery } from "../api/searxng/index.js";

/**
 * 占いのラッキー項目を、実在が確かめられたものに限って選ぶ。
 *
 * 以前は「ジャンル2つをあわせもつ作品の具体的な名称」をモデルに直接書かせていた。
 * 12B のローカルモデルは条件に合う実在作を思い付けないと、それらしい題名を作る
 * （2026-11-29 の試行で作品系30件中およそ10件が架空・誤り。「レゲエの調べ（架空の
 * クラシック調レゲエ）」のように自分で架空と書いた例まであった）。
 *
 * - 音楽は iTunes のジャンル別ランキングからコードが選ぶ。曲名とアーティストは API の応答そのもの。
 * - 映画・アニメ・ゲーム・スポット・フード・動物は、モデルに候補を複数出させて Wikipedia で
 *   記事の有無（と種別）を確かめ、通ったものだけを使う。記事の冒頭はプロンプトへ渡し、
 *   選んだ理由も事実に寄せる。スポット・フード・動物も「下酒割温泉」「焼肉のパフェ」
 *   「varan」のような作り物が出ていたので同じ扱いにした。
 * - 同じ候補ばかり出る（SF アニメはエヴァ、ホラー映画は呪怨）ので、直近に選んだ名前を
 *   覚えておき、候補の段階で避けさせ、確認でも後回しにする。
 */

export type LuckyKind = "movie" | "anime" | "game" | "spot" | "food" | "animal";
/** 後方互換の別名（作品系だけを指していた頃の名前）。 */
export type LuckyWorkKind = LuckyKind;

export type VerifiedLucky = {
  /** 画像へそのまま描く名称。 */
  name: string;
  /** 理由を書かせるときの参考情報（Wikipedia の冒頭など）。 */
  summary: string;
};

type FetchLike = typeof fetch;

const SUMMARY_MAX_CHARS = 240;

/**
 * 記事の冒頭にこれが無ければ、同名の別物（戯曲・一般名詞など）とみなす。
 * 空配列は「記事があれば通す」。スポットと料理は記事の書き出しがまちまちで、
 * 決まった語で絞ると実在するものまで落ちる。
 */
const KIND_KEYWORDS: Record<LuckyKind, { ja: string[]; en: string[] }> = {
  movie: { ja: ["映画"], en: ["film", "movie"] },
  anime: { ja: ["アニメ"], en: ["anime", "animated"] },
  game: { ja: ["ゲーム"], en: ["video game", "game"] },
  spot: { ja: [], en: [] },
  food: { ja: [], en: [] },
  animal: {
    ja: ["動物", "哺乳", "鳥類", "昆虫", "爬虫", "両生", "魚", "科に属", "属に属", "の一種"],
    en: ["species", "genus", "family", "animal", "mammal", "bird", "insect", "reptile", "fish"],
  },
};

/** 素の題名で別物に当たったときに試す曖昧さ回避の記事名。 */
const KIND_SUFFIXES: Record<LuckyKind, { ja: string[]; en: string[] }> = {
  movie: { ja: [" (映画)"], en: [" (film)"] },
  anime: { ja: [" (アニメ)"], en: [" (anime)", " (TV series)"] },
  game: { ja: [" (ゲーム)"], en: [" (video game)"] },
  spot: { ja: [], en: [] },
  food: { ja: [" (料理)"], en: [" (food)", " (dish)"] },
  animal: { ja: [" (動物)"], en: [" (animal)"] },
};

/** 直近に選んだ名前を種別ごとにこの件数だけ覚える（プロセス内。再起動で消えてよい）。 */
const RECENT_LIMIT = 12;
const recentPicks = new Map<string, string[]>();

export function recentLuckyNames(key: string): string[] {
  return recentPicks.get(key) ?? [];
}

export function rememberLuckyName(key: string, name: string): void {
  const list = (recentPicks.get(key) ?? []).filter((value) => value !== name);
  list.unshift(name);
  recentPicks.set(key, list.slice(0, RECENT_LIMIT));
}

export function clearRecentLuckyNamesForTest(): void {
  recentPicks.clear();
}

function sameName(a: string, b: string): boolean {
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  return normalize(a) === normalize(b);
}

type WikipediaPage = {
  title?: string;
  ns?: number;
  missing?: boolean;
  invalid?: boolean;
  extract?: string;
  pageprops?: { disambiguation?: string };
};

/** TextExtracts が冒頭を返せるのは1リクエスト20ページまで。冒頭が要らなければ50まで。 */
const WIKIPEDIA_EXTRACT_BATCH = 20;
const WIKIPEDIA_TITLE_BATCH = 50;
// gateway のクエリ全体の上限は12,000文字。ほかのパラメータの余裕を残す。
const WIKIPEDIA_ENCODED_TITLES_LIMIT = 10_000;
const WIKIPEDIA_TITLE_MAX_CHARS = 100;
/** 本文を取りに行くのは、存在が確かめられた候補のうち種別ごとにこの件数まで。 */
const EXTRACTS_PER_KIND = 4;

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
  withExtracts: boolean,
): Promise<Map<string, WikipediaPage>> {
  const result = new Map<string, WikipediaPage>();
  const batch = withExtracts ? WIKIPEDIA_EXTRACT_BATCH : WIKIPEDIA_TITLE_BATCH;
  const unique = [...new Set(titles)];
  for (let offset = 0; offset < unique.length;) {
    const chunk: string[] = [];
    let encodedLength = 0;
    while (offset < unique.length && chunk.length < batch) {
      const title = unique[offset];
      const added = new URLSearchParams({ titles: title }).toString().length;
      if (added > WIKIPEDIA_ENCODED_TITLES_LIMIT) {
        offset++;
        continue;
      }
      if (encodedLength + added > WIKIPEDIA_ENCODED_TITLES_LIMIT) break;
      chunk.push(title);
      encodedLength += added;
      offset++;
    }
    if (chunk.length === 0) continue;
    const body = await gatewayWikipediaQuery(lang, {
      formatversion: "2",
      redirects: "1",
      prop: withExtracts ? "extracts|pageprops" : "pageprops",
      ...(withExtracts ? { exintro: "1", explaintext: "1", exlimit: String(chunk.length) } : {}),
      titles: chunk.join("|"),
    }, { source: "fortune", fetchImpl }) as {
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

function mentionsKind(extract: string, kind: LuckyKind, lang: "ja" | "en"): boolean {
  const keywords = KIND_KEYWORDS[kind][lang];
  if (keywords.length === 0) return true;
  const haystack = lang === "en" ? extract.toLowerCase() : extract;
  return keywords.some((word) => haystack.includes(word));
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
function variantsOf(title: string, kind: LuckyKind, lang: "ja" | "en"): string[] {
  return [...KIND_SUFFIXES[kind][lang].map((suffix) => `${title}${suffix}`), title];
}

function acceptPage(page: WikipediaPage | undefined, kind: LuckyKind, lang: "ja" | "en"): VerifiedLucky | undefined {
  if (!existingPage(page)) return undefined;
  const extract = page.extract ?? "";
  if (!mentionsKind(extract, kind, lang)) return undefined;
  return { name: displayTitle(page.title), summary: trimSummary(extract) };
}

function existingPage(page: WikipediaPage | undefined): page is WikipediaPage & { title: string } {
  return Boolean(page && page.ns === 0 && !page.missing && !page.invalid && page.title && page.pageprops?.disambiguation === undefined);
}

export type VerifyGroup = { kind: LuckyKind; candidates: string[]; avoid?: string[] };
export type VerifyResult = { work?: VerifiedLucky; rejected: string[] };

/**
 * 複数の種別の候補をまとめて確かめ、種別ごとに1件ずつ選ぶ。
 *
 * 一覧で存在を確認し、上位候補の冒頭を取得する。共通 gateway へ順番に依頼する。
 *
 * - 候補は順不同。直近に選んだもの（avoid）は後ろへ回し、他が全部だめなときだけ使う。
 * - 「(映画)」などを付けた記事を素の題名より先に見る。素の題名だと原作の記事へ転送されて、
 *   画像に描く名前がずれる（PoC で「来る」→「ぼぎわんが、来る」になった）。
 * - 通信に失敗したら1件も通さない（確かめられない名前は使わない）。
 */
export async function pickVerifiedLuckies(
  groups: VerifyGroup[],
  lang: "ja" | "en",
  fetchImpl: FetchLike = fetch,
): Promise<VerifyResult[]> {
  const ordered = groups.map(({ kind, candidates, avoid = [] }) => {
    const isRecent = (title: string) => avoid.some((name) => sameName(name, title));
    const unique = [...new Set(candidates.map(cleanTitle).filter((title) =>
      title.length > 0 && title.length <= WIKIPEDIA_TITLE_MAX_CHARS && !title.includes("|"),
    ))].slice(0, CANDIDATE_COUNT).sort(() => Math.random() - 0.5);
    return { kind, isRecent, titles: [...unique.filter((title) => !isRecent(title)), ...unique.filter(isRecent)] };
  });
  const allVariants = ordered.flatMap(({ kind, titles }) => titles.flatMap((title) => variantsOf(title, kind, lang)));
  if (allVariants.length === 0) return groups.map(() => ({ rejected: [] }));

  try {
    const existence = await fetchWikipediaPages(allVariants, lang, fetchImpl, false);
    // 種別ごとに、実在した記事を候補順に並べる（候補 → 最初に見つかった記事名）。
    const hits = ordered.map(({ kind, titles }) => titles.flatMap((title) => {
      const page = variantsOf(title, kind, lang).map((variant) => existence.get(variant)).find(existingPage);
      return page ? [{ title, pageTitle: page.title }] : [];
    }));
    const extractTargets = hits.flatMap((list) => list.slice(0, EXTRACTS_PER_KIND).map(({ pageTitle }) => pageTitle));
    const extracts = await fetchWikipediaPages(extractTargets, lang, fetchImpl, true);

    return ordered.map(({ kind, titles, isRecent }, index) => {
      const accepted = new Map<string, VerifiedLucky>();
      for (const { title, pageTitle } of hits[index].slice(0, EXTRACTS_PER_KIND)) {
        const work = acceptPage(extracts.get(pageTitle), kind, lang);
        if (work) accepted.set(title, work);
      }
      const rejected = titles.filter((title) => !accepted.has(title));
      const works = titles.flatMap((title) => accepted.get(title) ?? []);
      // 転送先の記事名で直近と重なることもある（「エヴァ」→「新世紀エヴァンゲリオン」）。
      const work = works.find((value) => !isRecent(value.name)) ?? works[0];
      return { work, rejected };
    });
  } catch (error) {
    console.warn("[WARN][FORTUNE] Wikipedia lookup failed:", error);
    return ordered.map(({ titles }) => ({ rejected: titles }));
  }
}

/** 1種別だけ確かめる版。 */
export async function pickVerifiedWork(
  candidates: string[],
  kind: LuckyKind,
  lang: "ja" | "en",
  fetchImpl: FetchLike = fetch,
  avoid: string[] = [],
): Promise<VerifyResult> {
  const [result] = await pickVerifiedLuckies([{ kind, candidates, avoid }], lang, fetchImpl);
  return result;
}

const CANDIDATE_COUNT = 8;

/** 作品の候補が毎回同じ有名作に寄るので、年代を振って散らす。空文字は指定なし。 */
const WORK_ERAS = ["1980年代の", "1990年代の", "2000年代の", "2010年代の", "2020年代の", "", ""];

export type CandidateRequest = { kind: LuckyKind; genre: string; avoid?: string[] };

function candidateLine({ kind, genre, avoid = [] }: CandidateRequest, ja: boolean): string {
  const place = ja ? "日本" : "世界";
  const era = WORK_ERAS[Math.floor(Math.random() * WORK_ERAS.length)];
  const what = (() => {
    switch (kind) {
      case "movie":
      case "anime":
      case "game": {
        const label = { movie: "映画", anime: "アニメ", game: "ゲーム" }[kind];
        return `「${genre}」の要素がある、${era}${place}で広く知られている実在の${label}の正式タイトル`;
      }
      case "spot":
        return `${place}にある「${genre}」に当たる実在の場所・施設の正式名称（地域はばらけさせる。「温泉」「公園」のような一般名詞は不可）`;
      case "food":
        return `「${genre}」に分類される、実在する定番の料理名（2つの料理を組み合わせた創作料理は不可）`;
      case "animal":
        return `「${genre}」の特徴を持つ実在の動物の種名（${ja ? "一般的な和名" : "common English name"}。「海鳥」「魚」のような総称は不可）`;
    }
  })();
  const avoidText = avoid.length > 0 ? `次は最近使ったので挙げない: ${avoid.slice(0, 8).join("、")}` : "";
  return `* ${kind}: ${what}を${CANDIDATE_COUNT}つ。${avoidText}`;
}

/**
 * 種別ごとに候補をモデルに出させる（1回の呼び出しでまとめて）。
 * ここで出た名前はまだ信用しない。pickVerifiedWork が Wikipedia で絞る。
 */
export async function generateWorkCandidates(
  requests: CandidateRequest[],
  ja: boolean,
): Promise<Partial<Record<LuckyKind, string[]>>> {
  if (requests.length === 0) return {};

  const prompt =
`次の種別ごとに、実在するものの名称だけを挙げてください。
${requests.map((request) => candidateLine(request, ja)).join("\n")}
条件:
* 名前を聞いて誰でも分かるものから選ぶこと。知らないものや自信のないものは挙げない。
* 架空の名称を作ってはいけない。条件にぴったり合うものが思い付かなければ、近い条件の有名なものでよい。
* 名称は${ja ? "日本で一般に使われている日本語の正式名称" : "the official English name"}で書き、説明・年・括弧書きを付けない。`;

  const properties = Object.fromEntries(requests.map(({ kind }) => [
    kind,
    { type: Type.ARRAY, items: { type: Type.STRING }, description: `${kind} の名称` },
  ]));

  const response = await generateContentWithRetry({
    feature: "BSKY_FORTUNE",
    maxTextLength: null,
    contents: [prompt],
    config: {
      // 同じ名称を延々と繰り返して JSON が閉じず、57秒かかった回があった。
      // 8件×3種別なら数百トークンで足りる。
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
    console.warn("[WARN][FORTUNE] Failed to parse lucky candidates:", error);
    return {};
  }
}

/**
 * 占いで使う iTunes のジャンル（ITUNES_GENRE_IDS のキー）。日本語は日本のストア、英語は米国のストア。
 * 日本のストアの J-Pop・アニメ・ロック・ヒップホップは邦楽が中心。
 */
const MUSIC_GENRES_JA = ["j-pop", "anime", "j-rock", "japanese hip-hop"];
const MUSIC_GENRES_EN = ["pop", "rock", "jazz", "classical", "electronic", "hip-hop", "r&b", "reggae", "country"];

/** iTunes のジャンル別ランキングから1曲選ぶ。失敗したら undefined。 */
export async function pickLuckyMusic(
  ja: boolean,
  options: { fetchImpl?: typeof fetch; random?: () => number } = {},
): Promise<VerifiedLucky | undefined> {
  const random = options.random ?? Math.random;
  const genres = ja ? MUSIC_GENRES_JA : MUSIC_GENRES_EN;
  const genre = genres[Math.floor(random() * genres.length)]!;
  const country = ja ? "jp" : "us";
  const genreId = ITUNES_GENRE_IDS[country][genre];
  if (!genreId) return undefined;
  try {
    const tracks = await getItunesTopSongs(genreId, { country, limit: 50, fetchImpl: options.fetchImpl });
    if (tracks.length === 0) return undefined;
    const recent = recentLuckyNames("music");
    const fresh = tracks.filter((track) => !recent.includes(`${track.title} / ${track.artist}`));
    const pool = fresh.length > 0 ? fresh : tracks;
    const track = pool[Math.floor(random() * pool.length)]!;
    return {
      name: `${track.title} / ${track.artist}`,
      // ジャンル名を渡すと「J-Popのランキングで人気だから」と理由に書かれるので渡さない。
      // 曲の中身は分からないので、歌詞や曲調を作らせないよう明記する。
      summary: ja
        ? `${track.artist} の楽曲「${track.title}」。曲調や歌詞の情報は無いので、それらに触れず、曲名やアーティストから連想できる範囲で理由を書くこと。`
        : `"${track.title}" by ${track.artist}. No information about its sound or lyrics is available, so do not describe them; base the reason on the title or artist.`,
    };
  } catch (error) {
    warnUnlessCatalogPaused(`[WARN][FORTUNE] iTunes chart lookup failed for ${genre}:`, error);
    return undefined;
  }
}
