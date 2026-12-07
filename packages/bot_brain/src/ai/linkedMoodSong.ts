import type { LanguageName } from "@bsky-affirmative-bot/shared-configs";
import { getRecentBotSongSelections, type BotSongSelectionScope } from "@bsky-affirmative-bot/database";
import {
  resolveSongCard,
  songCardFromTrack,
  warnUnlessCatalogPaused,
  type SongCard,
} from "../api/catalog/index.js";
import {
  buildMoodSongComment,
  discoverMoodSongCandidates,
  type MoodSongInput,
  type RankedSongCandidate,
  type SongSelectionBasis,
} from "./moodSong.js";
import { songIdentityKey, songIdentityPart } from "./songIdentity.js";
import type { NagiRadioSong } from "./generateNagiRadioComment.js";

/** ムード枠から外す期間。 */
const AVOID_RECENT_ARTIST_MS = 7 * 24 * 60 * 60 * 1_000;
/** 歌手指定の経路を後回しにする、直近の選曲数。 */
const DEMOTE_RECENT_ARTIST_COUNT = 3;

/** 同じスコープで直近に選んだアーティスト。履歴は新しい順で来る。 */
export function recentArtistSets(
  recent: ReadonlyArray<{ artist: string; selectedAt: Date }>,
  now = new Date(),
) {
  const key = (artist: string) => songIdentityPart(artist);
  return {
    avoid: new Set(recent
      .filter((song) => now.getTime() - song.selectedAt.getTime() <= AVOID_RECENT_ARTIST_MS)
      .map((song) => key(song.artist)).filter(Boolean)),
    demote: new Set(recent.slice(0, DEMOTE_RECENT_ARTIST_COUNT).map((song) => key(song.artist)).filter(Boolean)),
  };
}

type LinkedCard = Pick<LinkedMoodSong, "title" | "artist" | "songKey" | "songUrl" | "thumbnailUrl">;

const linkedCard = (card: SongCard): LinkedCard => ({
  title: card.title, artist: card.artist, songKey: songIdentityKey(card),
  songUrl: card.songUrl, thumbnailUrl: card.thumbnailUrl,
});

/** 手動で指定した曲（generateNagiRadioNow）のカード。ジャケットが無ければ null。 */
export async function resolveNagiRadioSongLink(
  title: string, artist: string,
  songCard: typeof resolveSongCard = resolveSongCard,
  language: LanguageName = "日本語",
): Promise<NagiRadioSong | null> {
  const card = await songCard(title, artist, { language: language === "日本語" ? "日本語" : "English" });
  return card ? linkedCard(card) : null;
}

/** 候補が検索やランキングでジャケットを持っていればそのまま、無ければ iTunes / Deezer で探す。 */
async function candidateCard(
  candidate: RankedSongCandidate,
  language: LanguageName,
  songCard: typeof resolveSongCard,
): Promise<SongCard | null> {
  return songCardFromTrack(candidate) ??
    await songCard(candidate.title, candidate.artist, {
      language: language === "日本語" ? "日本語" : "English", album: candidate.album,
    });
}

/** DJとラジオ用の曲リンク。YouTubeの検索枠・動画の有無には依存しない。 */
export async function resolveLinkedMoodSong(
  input: MoodSongInput,
  language: LanguageName,
  scope: BotSongSelectionScope,
  deps: {
    discover?: typeof discoverMoodSongCandidates;
    getRecentSelections?: typeof getRecentBotSongSelections;
    songCard?: typeof resolveSongCard;
    excludeSongKeys?: ReadonlySet<string>;
    now?: Date;
    comment?: typeof buildMoodSongComment;
    /** 本人の関心から引いた曲ジャンル（`interestMusicTags`）。 */
    interestMusicTags?: readonly string[];
    privateContext?: boolean;
    /** request の歌手指定も直近3回なら後回しにする（ラジオ用）。 */
    demoteRequestArtist?: boolean;
  } = {},
): Promise<LinkedMoodSong | null> {
  const recent = await (deps.getRecentSelections ?? getRecentBotSongSelections)(scope, deps.now);
  const excludedSongKeys = new Set([...recent.map((song) => song.songKey), ...(deps.excludeSongKeys ?? [])]);
  const { allowed, contextualPostText } = await (deps.discover ?? discoverMoodSongCandidates)(input, language, {
    excludedSongKeys,
    interestMusicTags: deps.interestMusicTags,
    privateContext: deps.privateContext,
    recentArtists: { ...recentArtistSets(recent, deps.now), demoteRequest: deps.demoteRequestArtist },
  });
  for (const candidate of allowed) {
    if (excludedSongKeys.has(songIdentityKey(candidate))) continue;
    try {
      // ジャケットが取れない曲は候補から落とす（2026-12 オーナー決定）。
      const found = await candidateCard(candidate, language, deps.songCard ?? resolveSongCard);
      if (!found) continue;
      const card = linkedCard(found);
      if (excludedSongKeys.has(card.songKey)) continue;
      const comment = await (deps.comment ?? buildMoodSongComment)(contextualPostText, language, { ...candidate, title: card.title, artist: card.artist });
      return { ...card, url: card.songUrl, comment,
        ...(candidate.animeTheme ? { animeTheme: candidate.animeTheme } : {}),
        ...(candidate.selectionBasis ? { selectionBasis: candidate.selectionBasis } : {}) };
    } catch (error) {
      warnUnlessCatalogPaused("[WARN][MOOD_SONG] Song card lookup failed", error);
    }
  }
  return null;
}

export interface LinkedMoodSong extends NagiRadioSong {
  songUrl: string;
  thumbnailUrl: string;
  url: string;
  comment: string;
  selectionBasis?: SongSelectionBasis;
}

/**
 * ラジオ本文は専用の生成処理が担うので、DJ用コメントを二重生成しない。
 * ラジオの request は本人の投稿・記憶の要約で依頼ではないので、歌手指定も後回しの対象にする。
 */
export function resolveNagiRadioSong(
  input: MoodSongInput, language: LanguageName, scope: BotSongSelectionScope,
  deps: Parameters<typeof resolveLinkedMoodSong>[3] = {},
): Promise<LinkedMoodSong | null> {
  return resolveLinkedMoodSong(input, language, scope, { demoteRequestArtist: true, ...deps, comment: async () => "" });
}
