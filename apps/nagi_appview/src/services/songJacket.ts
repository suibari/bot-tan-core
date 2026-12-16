import { createHash } from "node:crypto";
import { resolveSongCard } from "@bsky-affirmative-bot/bot-brain/catalog";
import { bytes } from "@bsky-affirmative-bot/nagi-linkcard";
import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";

/**
 * 「使っているアプリ」に出す曲のジャケット（nagi_client PROFILE-16）。
 *
 * 再生記録には画像が無いので、曲名と歌手から iTunes / Deezer で探す。検索は待たされることがあるので、
 * 中身（getProfileApps）には URL だけを載せ、画像が取りに来られたときに探す。
 */
export type Song = { title: string; artist: string; album?: string };
export type Jacket = { body: Uint8Array; type: string };

type Find = (song: Song) => Promise<Jacket | undefined>;

const LIMIT = 500;
const MAX_BYTES = 1024 * 1024;
const TYPE = /^image\/(?:jpeg|png|webp)$/;

/** 配信元は大きさを URL で選べる。表示は48pxなので、高精細の画面でも足りる250pxにする。 */
export const smallArtwork = (url: string): string =>
  url.replace(/\/\d+x\d+(?=bb\.|-)/, "/250x250");

const findJacket: Find = async ({ title, artist, album }) => {
  const card = await resolveSongCard(title, artist, { album });
  if (!card) return undefined;
  const response = await safeFetch(smallArtwork(card.thumbnailUrl), {
    signal: AbortSignal.timeout(10_000),
  });
  const type = response.headers.get("content-type")?.split(";")[0].trim() ?? "";
  if (!response.ok || !TYPE.test(type)) {
    await response.body?.cancel();
    throw new Error(`jacket HTTP ${response.status} ${type}`);
  }
  return { body: await bytes(response, MAX_BYTES), type };
};

/**
 * ウィジェットに出した曲だけを覚え、その鍵でだけ画像を返す。曲名を自由に渡せる口にすると、
 * 誰でも検索を打ててしまい、同じ IP を使う DJ・ラジオのジャケット検索が止まる。
 */
export function createJacketStore(find: Find = findJacket) {
  const entries = new Map<string, { song: Song; jacket?: Promise<Jacket | undefined> }>();
  return {
    /** 曲を覚え、画像の URL（AppView の origin からの相対パス）を返す。 */
    path(did: string, song: Song): string | undefined {
      if (!song.title || !song.artist) return undefined;
      const key = createHash("sha256")
        .update(JSON.stringify([song.title, song.artist, song.album ?? ""]))
        .digest("hex")
        .slice(0, 32);
      if (!entries.has(key)) {
        if (entries.size >= LIMIT) entries.delete(entries.keys().next().value!);
        entries.set(key, { song });
      }
      return `/api/app-jacket/${encodeURIComponent(did)}/${key}`;
    },
    has: (key: string) => entries.has(key),
    /** 見つからなければ undefined。探せなければ投げる。どちらも覚えず、次に取りに来たときに探し直す。 */
    async get(key: string): Promise<Jacket | undefined> {
      const entry = entries.get(key);
      if (!entry) return undefined;
      const jacket = (entry.jacket ??= find(entry.song));
      const forget = () => {
        if (entry.jacket === jacket) entry.jacket = undefined;
      };
      try {
        const found = await jacket;
        if (!found) forget();
        return found;
      } catch (error) {
        forget();
        throw error;
      }
    },
  };
}

export const songJackets = createJacketStore();
