import {
  db,
  embeddingProfile,
  embedSearchQuery,
  isBotFeatureEnabled,
  nagiEmojis,
  nagiMutes,
  nagiPosts,
} from "@bsky-affirmative-bot/database";
import type { EmojiSuggestion, EmojiSuggestionsView } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { config, perApiInstance } from "../config.js";
import { ApiError, rateLimitedError } from "../middleware/errors.js";
import { relativeCut } from "../queries/hybridSearch.js";
import { operatorVisibility } from "../queries/mutes.js";
import {
  activeAuthorVisibility,
  adultContentVisibility,
  searchPostVisibility,
} from "../queries/postVisibility.js";
import { viewerIsAdult } from "./ageAssurance.js";
import {
  emojiColumns,
  emojiView,
  searchUnicodeSemantic,
  listedEmoji,
  vectorParam,
  type SemanticCut,
} from "./emoji.js";
import { TranslationMissQuota } from "./translation.js";

/**
 * 文章・ポストから合う絵文字の候補（#380）。サジェストの意味表示・おたすけbotたんの挿入・
 * リアクションの候補（nagi_client 側の 2・3・4）が使う。
 *
 * - 入力は書きかけの文章か、投稿の URI のどちらか1つ。URI のときは AppView が本文を引き、
 *   呼んだ人に見えるか（削除・こっそり・運営の全体非表示・停止中の作者・未成年への成人向け）を
 *   確かめてから使う。ブログはタイトルと冒頭だけを使う（本文全体は使わない）。
 * - 本文は埋め込み1回にだけ使い、保存もログ出力もしない。クエリの埋め込みもキャッシュしない
 *   （単語の検索と違って、本文をメモリに持ち続けることになる）。
 * - 候補は判定が allow の絵文字だけ。意味の近い順に並べるが、距離・順位・利用回数は返さない。
 * - 語彙一致はしない（文章の中の語で名前を当てると、偶然の一致ばかりになる）。
 */

export const EMOJI_SUGGEST_MAX_GRAPHEMES = 3_000;
export const EMOJI_SUGGEST_DEFAULT_LIMIT = 8;
export const EMOJI_SUGGEST_MAX_LIMIT = 20;
/**
 * 埋め込みに使う長さ。長い文は話題が混ざって距離が均され、どの絵文字にも遠くなる。
 * 書きかけは絵文字を足す場所（末尾）に近いほうを残し、投稿は書き出しを使う。
 */
export const EMOJI_SUGGEST_TEXT_GRAPHEMES = 400;
/** ブログの冒頭として使う長さ（タイトルとは別）。 */
export const BLOG_OPENING_GRAPHEMES = 300;
/** 同じ名前の絵文字をまとめるので、その分だけ多めに読む。 */
const CANDIDATE_FACTOR = 3;
const POST_COLLECTION = "com.suibari.nagi.post";

export type EmojiSuggestInput =
  | { kind: "text"; text: string; includeUnicode: boolean; limit: number }
  | { kind: "uri"; uri: string; includeUnicode: boolean; limit: number };

const invalid = (message: string) => new ApiError(400, "invalid_request", message);
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (value: string) => [...segmenter.segment(value)].map((s) => s.segment);

export function parseEmojiSuggestInput(body: unknown): EmojiSuggestInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Body must be an object");
  const raw = body as Record<string, unknown>;
  const includeUnicode = raw.includeUnicode ?? false;
  if (typeof includeUnicode !== "boolean") throw invalid("includeUnicode must be a boolean");
  const limit = raw.limit ?? EMOJI_SUGGEST_DEFAULT_LIMIT;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > EMOJI_SUGGEST_MAX_LIMIT)
    throw invalid(`limit must be an integer between 1 and ${EMOJI_SUGGEST_MAX_LIMIT}`);
  const hasText = raw.text !== undefined;
  const hasUri = raw.uri !== undefined;
  if (hasText === hasUri) throw invalid("Give exactly one of text or uri");
  if (hasText) {
    if (typeof raw.text !== "string") throw invalid("text must be a string");
    if (raw.text.length > EMOJI_SUGGEST_MAX_GRAPHEMES * 10 || graphemes(raw.text).length > EMOJI_SUGGEST_MAX_GRAPHEMES)
      throw invalid("text is too long");
    return { kind: "text", text: raw.text, includeUnicode, limit };
  }
  const uri = raw.uri;
  if (typeof uri !== "string") throw invalid("uri must be a string");
  const [scheme, , did, collection, rkey, ...rest] = uri.split("/");
  if (scheme !== "at:" || !did?.startsWith("did:") || collection !== POST_COLLECTION || !rkey || rest.length)
    throw invalid("uri must be a com.suibari.nagi.post URI");
  return { kind: "uri", uri, includeUnicode, limit };
}

const squash = (value: string) => value.replace(/\s+/g, " ").trim();

/** 書きかけは末尾側を残す（絵文字を足すのはたいてい今書いているところ）。 */
export function draftQueryText(text: string): string {
  const parts = graphemes(squash(text));
  return parts.slice(-EMOJI_SUGGEST_TEXT_GRAPHEMES).join("");
}

/** 投稿は書き出しを使う。URL は意味を持たないので外す。 */
export function postQueryText(text: string): string {
  const parts = graphemes(squash(text.replace(/https?:\/\/\S+/g, " ")));
  return parts.slice(0, EMOJI_SUGGEST_TEXT_GRAPHEMES).join("");
}

/** Markdown の記号を外して、読める文だけにする（画像・リンク先・コード・見出しの記号）。 */
function plainMarkdown(value: string): string {
  return value
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_~`]+/g, "");
}

/**
 * ブログの代表部分。記事は先頭の `# ` 行がタイトル（クライアントの splitArticleText と同じ）。
 * タイトルと、本文の冒頭 BLOG_OPENING_GRAPHEMES だけを使う。
 */
export function blogQueryText(text: string): string {
  const heading = text.match(/^# ([^\n]+)\n*/);
  const title = heading ? squash(plainMarkdown(heading[1])) : "";
  const body = heading ? text.slice(heading[0].length) : text;
  const opening = graphemes(squash(plainMarkdown(body))).slice(0, BLOG_OPENING_GRAPHEMES).join("");
  return [title, opening].filter(Boolean).join("\n");
}

/**
 * 呼んだ人に見える投稿の本文から、候補を探す文を作る。見えない・無い・本文が空なら undefined
 * （呼び出し側は区別せず NotFound にする。こっそり投稿の有無を URI で探れないように）。
 */
export async function loadPostQueryText(viewerDid: string, uri: string): Promise<string | undefined> {
  const isAdult = await viewerIsAdult(viewerDid);
  const [row] = await db
    .select({ text: nagiPosts.text, article: sql<boolean>`${nagiPosts.recordJson}->>'article' = 'true'` })
    .from(nagiPosts)
    .where(
      and(
        eq(nagiPosts.uri, uri),
        isNull(nagiPosts.deletedAt),
        searchPostVisibility(viewerDid),
        operatorVisibility(viewerDid),
        activeAuthorVisibility(),
        ...adultContentVisibility(isAdult),
      ),
    )
    .limit(1);
  if (!row) return undefined;
  const text = row.article ? blogQueryText(row.text) : postQueryText(row.text);
  return text || undefined;
}

const textCut = (limit: number): SemanticCut => ({
  distMax: embeddingProfile().emojiTextDistMax,
  relMargin: embeddingProfile().emojiTextRelMargin,
  limit,
});

/** 解説の短い版。4列が揃い、いまの画像について書いたものだけ（getEmojiExplanations と同じ条件）。 */
const shortExplanation = sql<{ ja: string; en: string } | null>`case
  when ${nagiEmojis.explanationCid} = ${nagiEmojis.cid}
    and ${nagiEmojis.explanationShortJa} is not null and ${nagiEmojis.explanationShortEn} is not null
    and ${nagiEmojis.explanationLongJa} is not null and ${nagiEmojis.explanationLongEn} is not null
  then jsonb_build_object('ja', ${nagiEmojis.explanationShortJa}, 'en', ${nagiEmojis.explanationShortEn})
end`;

/**
 * 文章の埋め込みに近いカスタム絵文字。相対カットの基準は同名をまとめる前の最良距離で決め、
 * 同じ名前の絵文字（別の人が同じ名前で作ったもの）は近いほうを1つだけ残す。
 */
export async function suggestCustomEmojis(
  embedding: number[],
  limit: number,
  cut: SemanticCut = textCut(limit),
): Promise<EmojiSuggestion[]> {
  const distance = sql<number>`(${nagiEmojis.embedding} <=> ${vectorParam(embedding)})`.mapWith(Number);
  const rows = await db
    .select({ row: emojiColumns, explanation: shortExplanation, distance })
    .from(nagiEmojis)
    .where(and(listedEmoji, isNotNull(nagiEmojis.embedding), sql`${distance} < ${cut.distMax}`))
    .orderBy(distance)
    .limit(cut.limit * CANDIDATE_FACTOR);
  const seen = new Set<string>();
  const suggestions: EmojiSuggestion[] = [];
  for (const { row, explanation } of relativeCut(rows, (r) => r.distance, cut.relMargin)) {
    if (seen.has(row.name)) continue;
    const view = emojiView(row);
    if (!view) continue;
    seen.add(row.name);
    suggestions.push({ emoji: view, ...(explanation ? { explanation } : {}) });
    if (suggestions.length >= limit) break;
  }
  return suggestions;
}

/** おたすけの1件を選ぶとき、ミュートで外れる分を見込んで読む件数。 */
const ASSIST_CANDIDATES = 4;

/**
 * おたすけbotたんが書きかけに添える絵文字1件（nagi_client #492）。generatePostAssist の中で呼び、
 * 書きかけを送る回数は増やさない（suggestEmojis の枠も使わない）。自信が低い（emojiAssistDistMax より遠い）・
 * 埋め込みが取れない・本人がミュートした絵文字か作者しか無いときは undefined。本文は保存もログ出力もしない。
 */
export async function suggestAssistEmoji(viewerDid: string, text: string): Promise<EmojiSuggestion | undefined> {
  const { emojiAssistDistMax, emojiTextRelMargin } = embeddingProfile();
  if (emojiAssistDistMax < 0) return undefined;
  const query = draftQueryText(text);
  if (!query) return undefined;
  const embedding = await embedSearchQuery(query, { target: "emojis" }).catch(() => null);
  if (!embedding) return undefined;
  const candidates = await suggestCustomEmojis(embedding, ASSIST_CANDIDATES, {
    distMax: emojiAssistDistMax,
    relMargin: emojiTextRelMargin,
    limit: ASSIST_CANDIDATES,
  });
  if (!candidates.length) return undefined;
  return (await withoutMuted(viewerDid, candidates))[0];
}

/** 本人がミュートした絵文字と、ミュートした相手の絵文字を外す（並びは保つ）。 */
async function withoutMuted(viewerDid: string, candidates: EmojiSuggestion[]): Promise<EmojiSuggestion[]> {
  if (!candidates.length) return [];
  const muted = await db
    .select({ subject: nagiMutes.subject })
    .from(nagiMutes)
    .where(
      and(
        eq(nagiMutes.muterDid, viewerDid),
        inArray(nagiMutes.subjectType, ["emoji", "actor"]),
        inArray(nagiMutes.subject, candidates.flatMap(({ emoji }) => [emoji.uri, emoji.did])),
      ),
    );
  const hidden = new Set(muted.map((row) => row.subject));
  return candidates.filter(({ emoji }) => !hidden.has(emoji.uri) && !hidden.has(emoji.did));
}

/** ひとりごとの飾りに渡す候補の数。モデルが読む説明の量でもある。 */
export const MONOLOGUE_EMOJI_CANDIDATES = 10;
/** 解説の無い絵文字とミュートで外れる分を見込んで読む件数。 */
const MONOLOGUE_EMOJI_READ = 20;

export type MonologueEmojiCandidate = {
  /** ":name:"。 */
  name: string;
  /** 同名の別絵文字ではなく、この絵文字に解決させるための URI（preferredUri）。 */
  uri: string;
  explanation: { ja: string; en: string };
};

/**
 * botたんの短文のひとりごとに入れるカスタム絵文字の候補（#433）。nagi_bot_server が
 * `/internal/emoji/suggest` で呼ぶ。
 *
 * - 候補は一覧に並べてよい絵文字（listedEmoji: allow・成人向けでない・運営の全体非表示でない・
 *   作者が直近に活動している）で、文章用のしきい値（emojiTextDistMax）の内側のものだけ。
 * - 解説（短い版、日英）が無い絵文字は外す。モデルが意味を取り違えるため。
 * - botたん（NAGI_BOT_DID）がミュートした絵文字・作者は外す。
 * - 本文は埋め込み1回にだけ使い、保存もログ出力もしない。埋め込みが取れなければ空を返す
 *   （ひとりごとは絵文字なしで出る）。
 */
export async function suggestBotMonologueEmojis(text: string): Promise<MonologueEmojiCandidate[]> {
  const query = postQueryText(text);
  if (!query) return [];
  const embedding = await embedSearchQuery(query, { target: "emojis" }).catch(() => null);
  if (!embedding) return [];
  const candidates = await suggestCustomEmojis(embedding, MONOLOGUE_EMOJI_READ);
  const explained = candidates.filter((candidate) => candidate.explanation);
  const visible = await withoutMuted(config.botDid, explained);
  return visible.slice(0, MONOLOGUE_EMOJI_CANDIDATES).map(({ emoji, explanation }) => ({
    name: emoji.name,
    uri: emoji.uri,
    explanation: explanation!,
  }));
}

// 枠はプロセスごとのメモリで数えるので、並べた API の本数で割る（#274）。
const quota = new TranslationMissQuota(perApiInstance(config.emojiSuggestLimitPerMinute));
/** 同じ人の問い合わせは1本ずつ（打鍵ごとに重ねて Ollama を叩かせない）。 */
const inFlight = new Set<string>();

const upstream = () => new ApiError(503, "upstream_unavailable", "Emoji suggestions are temporarily unavailable");

export async function suggestEmojis(viewerDid: string, body: unknown): Promise<EmojiSuggestionsView> {
  const input = parseEmojiSuggestInput(body);
  const empty = (): EmojiSuggestionsView => ({ emojis: [], ...(input.includeUnicode ? { unicode: [] } : {}) });
  // 空の書きかけは何も探さない（枠も使わない）。
  if (input.kind === "text" && !input.text.trim()) return empty();
  if (inFlight.has(viewerDid))
    throw rateLimitedError("rate_limited", "Emoji suggestion rate limit exceeded", 1_000);
  // 設定を読む間も1本ずつに数える（読み終わる前に次の呼び出しを通さない）。
  inFlight.add(viewerDid);
  try {
    // 絵文字の候補は「おたすけ」と一緒に止まる（#405）。止めている人には探さずに空を返す（枠も使わない）。
    // 新しいクライアントは止めていれば呼ばない。古いクライアントは空なら何も出さない。
    if (!(await isBotFeatureEnabled(viewerDid, "postAssist"))) return empty();
    if (!quota.take(viewerDid, 1))
      throw rateLimitedError("rate_limited", "Emoji suggestion rate limit exceeded", quota.retryAfterMs(viewerDid));
    const text =
      input.kind === "text" ? draftQueryText(input.text) : await loadPostQueryText(viewerDid, input.uri);
    if (text === undefined) throw new ApiError(404, "not_found", "Post not found");
    if (!text) return empty();
    // 失敗の詳細は ollamaEmbed 側が本文なしで記録する。ここでは本文を含むものを何も出さない。
    const embedding = await embedSearchQuery(text, { target: "emojis" }).catch(() => null);
    if (!embedding) throw upstream();
    const [emojis, unicode] = await Promise.all([
      suggestCustomEmojis(embedding, input.limit),
      input.includeUnicode ? searchUnicodeSemantic(embedding, [], textCut(input.limit)) : Promise.resolve([]),
    ]);
    if (!input.includeUnicode) return { emojis };
    return {
      emojis,
      unicode: unicode.map(({ row: { emoji, labelJa, labelEn } }) => ({ emoji, labelJa, labelEn })),
    };
  } finally {
    inFlight.delete(viewerDid);
  }
}
