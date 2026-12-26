import { isSpotifySearchUrl } from "@bsky-affirmative-bot/shared-configs";
import { catalogImageUrl } from "../api/catalog/index.js";
import type { NagiRadioFact, NagiRadioSong } from "./generateNagiRadioComment.js";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * 選曲失敗だけ再試行する。背景情報の有無を理由に曲と検索を引き直さない。
 * `shouldStop` が true を返したら、残りの試行を打ち切る（カタログの遮断中など）。
 */
export async function selectNagiRadioCandidate(
  resolve: (attempt: number, excludedSongKeys: Set<string>, excludedVideoIds: Set<string>) => Promise<NagiRadioSong | null>,
  research: (song: NagiRadioSong) => Promise<NagiRadioFact | null>,
  attempts = 3,
  options: { shouldStop?: (attempt: number) => boolean } = {},
): Promise<{ song: NagiRadioSong; fact: NagiRadioFact | null } | null> {
  const excludedSongKeys = new Set<string>();
  const excludedVideoIds = new Set<string>();
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (options.shouldStop?.(attempt)) break;
    let candidate: NagiRadioSong | null;
    try {
      candidate = await resolve(attempt, excludedSongKeys, excludedVideoIds);
    } catch (error) {
      console.warn("[WARN][NAGI][RADIO] Song selection attempt failed", { attempt: attempt + 1, error });
      continue;
    }
    // 候補順は毎回変わる。1回空でも別の候補群を引き直す。
    if (!candidate) continue;
    excludedSongKeys.add(candidate.songKey);
    if (candidate.videoId) excludedVideoIds.add(candidate.videoId);
    const hasSongCard = isSpotifySearchUrl(candidate.songUrl) && catalogImageUrl(candidate.thumbnailUrl);
    if (!hasSongCard && !VIDEO_ID.test(candidate.videoId ?? "")) continue;
    let fact: NagiRadioFact | null = null;
    try {
      fact = await research(candidate);
    } catch (error) {
      console.warn(`[WARN][NAGI][RADIO] Song research failed for ${candidate.artist} - ${candidate.title}`, error);
    }
    return { song: candidate, fact };
  }
  return null;
}
