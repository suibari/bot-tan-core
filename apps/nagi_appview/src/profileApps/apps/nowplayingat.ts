import { db } from "@bsky-affirmative-bot/database";
import { sql } from "drizzle-orm";
import { parseRecordUri } from "../../ingest/recordUri.js";
import type { PublicRecord } from "../../util/publicRecords.js";
import { cleanText, type PdsAppDefinition } from "../define.js";

const ORIGIN = "https://nowplayingat.suibari.com";
/** 同じ形の再生記録。alpha は改名前の名前で、以前のクライアントの記録が残っている。 */
const PLAYS = ["fm.teal.feed.play", "fm.teal.alpha.feed.play"];
const LEGACY_HISTORY = "com.suibari.nowplayingat.history";

const artistOf = ({ artists, artistNames }: PublicRecord["value"]): string => {
  const join = (names: unknown) =>
    Array.isArray(names) ? names.map((name) => cleanText(name)).filter(Boolean).join(", ") : "";
  return (
    join(Array.isArray(artists) ? artists.map((artist) => artist?.artistName) : undefined) ||
    join(artistNames)
  );
};

const TID = /^[2-7a-j][2-7a-z]{12}$/;
const TID_DIGITS = "234567abcdefghijklmnopqrstuvwxyz";
/** TID の先頭11文字が時刻（マイクロ秒）、残りは時計の識別子。 */
const tidTime = (tid: string): string =>
  new Date(
    [...tid.slice(0, 11)].reduce((time, char) => time * 32 + TID_DIGITS.indexOf(char), 0) / 1000,
  ).toISOString();

/** playedTime は省略できる。無ければ、なうぷれあっとと同じく rkey（TID）の時刻を使う。 */
const playedTime = ({ uri, value }: PublicRecord): unknown => {
  if (value.playedTime !== undefined) return value.playedTime;
  const rkey = parseRecordUri(uri)?.rkey;
  return rkey && TID.test(rkey) ? tidTime(rkey) : undefined;
};

/**
 * 最後に再生した曲。Bluesky に投稿していない再生も使う（nagi_client PROFILE-16）。
 *
 * 再生記録は誰でも読める PDS にあるが、「再生履歴をフィード・ライブに表示しない」人の曲は出さない。
 * その設定は PDS にも公開の API にも無いので、同じ Postgres にあるなうぷれあっとの表を読む。
 */
export const nowplayingat: PdsAppDefinition = {
  id: "nowplayingat",
  name: { ja: "なうぷれあっと", en: "NowPlayingAt" },
  description: {
    ja: "最後に再生した曲（Blueskyに投稿していない曲も含みます）。なうぷれあっとで再生履歴を表示しない設定にしている間は、表示しません。",
    en: "The last song you played, including songs you didn’t post to Bluesky. Not shown while your listening history is hidden in NowPlayingAt’s settings.",
  },
  look: "record",
  url: ORIGIN,
  source: "pds",
  async allowed(did) {
    // 行が無い人は、なうぷれあっとにログインしたことが無い（teal の別のアプリだけを使っている）。
    const [session] = await db.execute<{ hide_from_feed: boolean }>(
      sql`select hide_from_feed from nowplayingat.sessions where did = ${did}`,
    );
    return session?.hide_from_feed === false;
  },
  async read({ actor, list, recent }) {
    const [legacy, ...plays] = await Promise.all(
      [LEGACY_HISTORY, ...PLAYS].map((collection) => list(collection, 50)),
    );
    const [last] = [
      ...plays.flat().map((record) => ({
        usedAt: recent(playedTime(record)),
        track: cleanText(record.value.trackName),
        artist: artistOf(record.value),
      })),
      ...legacy.map(({ value }) => ({
        usedAt: recent(value.postedAt),
        track: cleanText(value.track),
        artist: cleanText(value.artist),
      })),
    ]
      .flatMap(({ usedAt, ...song }) => (usedAt && song.track ? [{ usedAt, ...song }] : []))
      .sort((a, b) => b.usedAt.localeCompare(a.usedAt));
    return (
      last && {
        usedAt: last.usedAt,
        content: () => ({
          href: `${ORIGIN}/profile/${actor.did}`,
          title: last.track,
          ...(last.artist ? { note: last.artist } : {}),
        }),
      }
    );
  },
};
