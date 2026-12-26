/**
 * 絵文字の解説（nagi_client #480）を、本物のローカル Ollama と本物の検索で数件だけ書いて確かめる。DB には書かない。
 *
 *   # 1. 読み取り（captionEmoji）。結果を JSON に溜め、2回目からは呼ばない。
 *   pnpm --filter nagi-appview exec tsx --env-file=../../.env scripts/sampleEmojiExplanations.ts \
 *     caption --captions /tmp/captions.json jounouchi_fire ore_no_turn ...
 *   # 2. 表記の復元だけ（API 比較の検索語を揃えるため）。
 *   ... phrase --captions /tmp/captions.json --out /tmp/phrases.json
 *   # 3. 解説。--search gateway は共通の検索 gateway（無料枠）、replay は記録した検索結果を使う。
 *   ... explain --captions /tmp/captions.json --search gateway --out /tmp/out.json
 *   ... explain --captions /tmp/captions.json --search replay --replay /tmp/api.json --provider exa-lite --out ...
 *   ... explain --captions /tmp/captions.json --search none --out ...   # 検索なし（確認に回す判定の見込み）
 *
 * 検索 gateway の X-Search-Source は emoji-explain。共有の Ollama なので1件ずつ直列にし、間を空ける。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { captionEmoji } from "@bsky-affirmative-bot/bot-brain/emoji-caption";
import {
  gatherEmojiEvidence,
  identifyEmojiOrigin,
  planEmojiPhrase,
  writeEmojiExplanation,
  type EmojiOriginSearch,
  type EmojiSearchHit,
} from "@bsky-affirmative-bot/bot-brain/emoji-explain";
import { searchWikipediaTitles, searxngSearch } from "@bsky-affirmative-bot/bot-brain";
import { formatEmojiSearchText } from "../src/services/emojiSearchText.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    appview: { type: "string", default: "https://nagi-api.suibari.com" },
    captions: { type: "string" },
    out: { type: "string" },
    search: { type: "string", default: "gateway" },
    replay: { type: "string" },
    provider: { type: "string" },
    phrases: { type: "string" },
    engines: { type: "string", default: "exa,tavily" },
    "max-web": { type: "string", default: "1" },
    "gap-ms": { type: "string", default: "3000" },
  },
});
const [command, ...names] = positionals;
const gapMs = Number(values["gap-ms"]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const readJson = (path: string | undefined) =>
  path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};

type Cached = {
  uri: string;
  name: string;
  alt: string | null;
  url: string;
  mediaType: string;
  searchText: string;
};
const captions: Record<string, Cached> = readJson(values.captions);
/** 比較のため、表記を前の実行と揃える（phrase の出力をそのまま渡す）。 */
const fixedPhrases: Record<string, { phrase: string; reading: string }> = readJson(values.phrases);

async function loadImage(entry: Cached) {
  if (!entry.mediaType.startsWith("image/")) return undefined;
  const response = await fetch(entry.url);
  if (!response.ok) return undefined;
  return { buffer: Buffer.from(await response.arrayBuffer()), mimeType: entry.mediaType };
}

async function findEmoji(name: string) {
  const url = new URL("/xrpc/com.suibari.nagi.searchEmojis", values.appview);
  url.searchParams.set("q", name);
  url.searchParams.set("limit", "50");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`searchEmojis HTTP ${response.status}`);
  const { emojis } = (await response.json()) as { emojis: any[] };
  return emojis.find((emoji) => emoji.name === `:${name}:`);
}

/** 検索の口。gateway は無料枠の API（exa → tavily の順）、replay は API 比較で記録した本物の結果。 */
function searchFor(): EmojiOriginSearch {
  const wikipedia = async (query: string, language: "ja" | "en" = "ja"): Promise<EmojiSearchHit[]> =>
    (await searchWikipediaTitles(query, { language, limit: 3, source: "emoji-explain" })).map(
      (hit) => ({ title: hit.title, url: hit.url, snippet: hit.snippet, provider: "wikipedia" }),
    );
  // 検索なし（根拠が空）。確認に回す判定の見込みを、費用をかけずに多くの絵文字で測るときに使う。
  if (values.search === "none") return { wikipedia: async () => [], web: async () => [] };
  if (values.search === "replay") {
    const recorded = readJson(values.replay) as Record<
      string,
      Record<string, { hits: EmojiSearchHit[] }>
    >;
    return {
      wikipedia,
      async web(query) {
        const entry = recorded[query]?.[values.provider!];
        if (!entry) throw new Error(`no recorded result for ${values.provider}: ${query}`);
        return entry.hits.map((hit) => ({ ...hit, provider: values.provider }));
      },
    };
  }
  return {
    wikipedia,
    async web(query) {
      const response = await searxngSearch(query, {
        language: "ja",
        source: "emoji-explain",
        engines: values.engines,
      });
      return response.hits.map((hit) => ({
        title: hit.title,
        url: hit.url,
        snippet: hit.content,
        provider: hit.engine,
      }));
    },
  };
}

const results: Record<string, unknown> = readJson(values.out);
const save = () => values.out && writeFileSync(values.out, JSON.stringify(results, null, 2));

if (command === "caption") {
  for (const name of names) {
    if (captions[name]) continue;
    const emoji = await findEmoji(name);
    if (!emoji) {
      console.warn(`skip ${name}: not found (or not allow)`);
      continue;
    }
    const entry: Cached = {
      uri: emoji.uri,
      name: emoji.name,
      alt: emoji.alt ?? null,
      url: new URL(emoji.url, values.appview).toString(),
      mediaType: emoji.mediaType,
      searchText: "",
    };
    const caption = await captionEmoji({ name: emoji.name, alt: emoji.alt, image: await loadImage(entry) });
    captions[name] = { ...entry, searchText: formatEmojiSearchText(caption) };
    writeFileSync(values.captions!, JSON.stringify(captions, null, 2));
    console.log(name, JSON.stringify(captions[name].searchText));
    await sleep(gapMs);
  }
} else if (command === "phrase" || command === "explain") {
  const search = command === "explain" ? searchFor() : undefined;
  for (const name of names.length ? names : Object.keys(captions)) {
    const entry = captions[name];
    if (!entry) {
      console.warn(`skip ${name}: no caption (run caption first)`);
      continue;
    }
    const input = {
      name: entry.name,
      alt: entry.alt,
      searchText: entry.searchText,
      image: await loadImage(entry),
    };
    const started = Date.now();
    try {
      const { phrase, reading } = fixedPhrases[name] ?? (await planEmojiPhrase(input));
      if (command === "phrase") {
        results[name] = { phrase, reading, ms: Date.now() - started };
      } else {
        const searchStarted = Date.now();
        const maxWebSearches = Number(values["max-web"]);
        const first = await gatherEmojiEvidence(phrase, search!, maxWebSearches);
        const searchMs = Date.now() - searchStarted;
        const { origin, ...gathered } = await identifyEmojiOrigin(input, phrase, first, { search, maxWebSearches });
        const written = await writeEmojiExplanation(input, origin, { phrase, ...gathered });
        results[name] = {
          name: entry.name,
          url: entry.url,
          short: written.short,
          long: written.long,
          lengths: {
            short: { ja: [...written.short.ja].length, en: [...written.short.en].length },
            long: { ja: [...written.long.ja].length, en: [...written.long.en].length },
          },
          sources: written.sources,
          findings: written.findings,
          evidenceDetail: gathered.evidence,
          searchMs,
          ms: Date.now() - started,
        };
      }
    } catch (error) {
      results[name] = {
        name: entry.name,
        url: entry.url,
        error: error instanceof Error ? error.message : String(error),
        ms: Date.now() - started,
      };
    }
    console.log(JSON.stringify({ [name]: results[name] }).slice(0, 600));
    save();
    await sleep(gapMs);
  }
} else {
  console.error("usage: sampleEmojiExplanations.ts caption|phrase|explain ...");
  process.exit(2);
}
// 呼び出しの記録（aiCallStats）が DB の接続を持ったままになるので、明示的に終える。
process.exit(0);
