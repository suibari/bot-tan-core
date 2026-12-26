import { parseRecordUri } from "../../ingest/recordUri.js";
import { songJackets } from "../../services/songJacket.js";
import type { PublicRecord } from "../../util/publicRecords.js";
import { cleanText, type PdsAppDefinition } from "../define.js";

const ORIGIN = "https://nowplayingat.suibari.com";
/** 同じ形の再生記録。alpha は改名前の名前で、以前のクライアントの記録が残っている。 */
const PLAYS = ["fm.teal.feed.play", "fm.teal.alpha.feed.play"];
const STATUS = "fm.teal.actor.status";
/** expiry の無い「再生中」の期限（fm.teal.actor.status の定義）。 */
const STATUS_TTL_MS = 10 * 60_000;
const CONFIG = "com.suibari.nowplayingat.config";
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

/** 期限の切れていない「再生中」の曲。 */
const playing = ({ value }: PublicRecord, now: Date) => {
  const { time, expiry, item } = value;
  const until =
    expiry === undefined ? Date.parse(time) + STATUS_TTL_MS : Date.parse(expiry);
  return until > now.getTime() && item && typeof item === "object"
    ? [{ time, item: item as PublicRecord["value"] }]
    : [];
};

/**
 * 再生中か、最後に再生した曲。再生記録は曲を半分ほど聴くまで作られないので、「再生中」の記録も読む。
 * 飛ばした曲は再生記録に残らず、「再生中」の期限が切れると前の曲に戻る。
 * Bluesky に投稿していない再生も使う（nagi_client PROFILE-16）。
 *
 * 再生記録は誰でも読めるが、「再生履歴をフィード・ライブに表示しない」人の曲は出さない。設定は本人の
 * config レコードの hideFromFeed にある。値が無いのは、なうぷれあっとがまだ設定を書き写していない人で、
 * 非表示にしているかもしれない。false と書いてある人だけを出すこと。
 */
export const nowplayingat: PdsAppDefinition = {
  id: "nowplayingat",
  name: { ja: "なうぷれあっと", en: "NowPlayingAt" },
  description: {
    ja: "再生中の曲か、最後に再生した曲（Blueskyに投稿していない曲も含みます）。再生中の曲は、途中で飛ばしても一時的に表示されます。なうぷれあっとで再生履歴を表示しない設定にしている間は、表示しません。",
    en: "The song you’re playing or last played, including songs you didn’t post to Bluesky. A song you skip may still appear for a short time. Not shown while your listening history is hidden in NowPlayingAt’s settings.",
  },
  look: "record",
  url: ORIGIN,
  source: "pds",
  async read({ actor, now, list, recent }) {
    // 2つ以上あるときは、なうぷれあっとと同じく rkey の新しいほうだけを見る。
    // 読めないときに投げると前の判定が残るので、値が無いのと同じに扱う。
    const [config] = await list(CONFIG, 1).catch(() => []);
    if (config?.value.hideFromFeed !== false) return undefined;
    const [status, legacy, ...plays] = await Promise.all([
      // 「再生中」だけを読めないときは、再生記録で答える。
      list(STATUS, 1).catch(() => []),
      ...[LEGACY_HISTORY, ...PLAYS].map((collection) => list(collection, 50)),
    ]);
    const [last] = [
      ...status.flatMap((record) => playing(record, now)).map(({ time, item }) => ({
        usedAt: recent(time),
        track: cleanText(item.trackName),
        artist: artistOf(item),
        album: cleanText(item.releaseName),
      })),
      ...plays.flat().map((record) => ({
        usedAt: recent(playedTime(record)),
        track: cleanText(record.value.trackName),
        artist: artistOf(record.value),
        album: cleanText(record.value.releaseName),
      })),
      ...legacy.map(({ value }) => ({
        usedAt: recent(value.postedAt),
        track: cleanText(value.track),
        artist: cleanText(value.artist),
        album: cleanText(value.album),
      })),
    ]
      .flatMap(({ usedAt, ...song }) => (usedAt && song.track ? [{ usedAt, ...song }] : []))
      .sort((a, b) => b.usedAt.localeCompare(a.usedAt));
    if (!last) return undefined;
    const { usedAt, track, artist, album } = last;
    return {
      usedAt,
      content: () => {
        const jacket = songJackets.path(actor.did, {
          title: track,
          artist,
          ...(album ? { album } : {}),
        });
        return {
          href: `${ORIGIN}/profile/${actor.did}`,
          title: track,
          ...(artist ? { note: artist } : {}),
          ...(jacket ? { jacket } : {}),
        };
      },
    };
  },
};
