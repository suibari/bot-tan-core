import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";

/**
 * 運営向け通知（モデレーション・通報）に載せる、Nagi クライアントで開ける URL。
 * 利用者向けの投稿には使わない（そちらは buildNagiLinkedPost が組み立てる）。
 */
const NAGI_ORIGIN = "https://nagi.suibari.com";

const AT_URI = /^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/;

/** Nagi の投稿なら `/thread/<did>/<rkey>`、ニュースなら `/news/<rkey>`。それ以外は undefined。 */
export function nagiRecordUrl(uri: string): string | undefined {
  const match = AT_URI.exec(uri);
  if (!match) return undefined;
  const [, did, collection, rkey] = match;
  if (collection === NAGI.post) return `${NAGI_ORIGIN}/thread/${did}/${rkey}`;
  if (collection === NAGI.news) return `${NAGI_ORIGIN}/news/${rkey}`;
  return undefined;
}
