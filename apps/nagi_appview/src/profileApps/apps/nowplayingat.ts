import { parseRecordUri } from "../../ingest/recordUri.js";
import { cleanText, type PdsAppDefinition } from "../define.js";

const SHARE = "com.suibari.nowplayingat.share";
const LEGACY_HISTORY = "com.suibari.nowplayingat.history";
const PLAYS = ["fm.teal.feed.play", "fm.teal.alpha.feed.play"];
const BLUESKY_POST = "app.bsky.feed.post";
const CANDIDATES = 5;

/**
 * 本人が Bluesky に投稿した曲のうち、最新のもの。
 *
 * 「再生履歴をフィード・ライブに表示しない」の設定はなうぷれあっとの DB にだけあり、公開の API からも
 * 分からない（bsky_NowPlayingAt#48）。そのため再生履歴は使わず、
 * 本人の Bluesky 投稿が今も残っている曲だけを使う。リンク先も再生履歴でなくその投稿にする。
 */
export const nowplayingat: PdsAppDefinition = {
  id: "nowplayingat",
  name: { ja: "なうぷれあっと", en: "NowPlayingAt" },
  description: {
    ja: "Blueskyに投稿した最新の曲",
    en: "The latest song you posted to Bluesky",
  },
  look: "record",
  url: "https://nowplayingat.suibari.com",
  source: "pds",
  async read({ actor, list, get, recent }) {
    const [shares, legacy] = await Promise.all([
      list(SHARE, 50),
      list(LEGACY_HISTORY, 50),
    ]);
    const candidates = [
      ...shares.map(({ value }) => ({
        time: value.createdAt,
        postUri: value.postUri,
        song: async () => {
          const uri = value.subject?.uri;
          if (typeof uri !== "string" || !uri.startsWith(`at://${actor.did}/`))
            return undefined;
          const play = await get(uri, PLAYS);
          if (!play || play.cid !== value.subject.cid) return undefined;
          const { trackName, artists, artistNames } = play.value;
          const names = Array.isArray(artists)
            ? artists.map((artist: any) => artist?.artistName)
            : Array.isArray(artistNames)
              ? artistNames
              : [];
          return {
            track: cleanText(trackName),
            artist: names.map((name: unknown) => cleanText(name)).filter(Boolean).join(", "),
          };
        },
      })),
      ...legacy.map(({ value }) => ({
        time: value.postedAt,
        postUri: value.postUri,
        song: async () => ({
          track: cleanText(value.track),
          artist: cleanText(value.artist),
        }),
      })),
    ]
      .flatMap((candidate) => {
        const usedAt = recent(candidate.time);
        const post =
          typeof candidate.postUri === "string"
            ? parseRecordUri(candidate.postUri)
            : undefined;
        return usedAt && post?.did === actor.did
          ? [{ ...candidate, usedAt, rkey: post.rkey }]
          : [];
      })
      .sort((a, b) => b.usedAt.localeCompare(a.usedAt))
      .slice(0, CANDIDATES);
    for (const { usedAt, postUri, rkey, song } of candidates) {
      if (!(await get(postUri, [BLUESKY_POST]))) continue;
      const found = await song();
      if (!found?.track) continue;
      return {
        usedAt,
        content: () => ({
          href: `https://bsky.app/profile/${actor.did}/post/${encodeURIComponent(rkey)}`,
          title: found.track,
          ...(found.artist ? { note: found.artist } : {}),
        }),
      };
    }
    return undefined;
  },
};
