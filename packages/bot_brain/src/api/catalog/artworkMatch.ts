// NowPlayingAt（suibari/bsky_NowPlayingAt の shared/artworkMatch.ts、PR #37）からコピー。
// 直すときは向こうも合わせること。
//
// Picking the right jacket from catalog search results.
//
// Search APIs return covers, music-box and ringtone versions, and karaoke
// tracks next to (or above) the original, so the first hit is not trusted:
// a candidate must match both the artist and the title, and versions that
// are not the song itself are pushed down.

export interface ArtworkCandidate {
  artist: string;
  title: string;
  album?: string;
  imageUrl: string;
}

export interface ArtworkQuery {
  artist: string;
  title: string;
  album?: string;
}

/** Letters and digits only, width- and case-folded, for loose comparison. */
export function looseKey(s: string | undefined): string {
  return (s ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// Words that mark a version other than the original recording.
const OTHER_VERSION =
  /cover|カバー|instrumental|インスト|off ?vocal|オフボーカル|karaoke|カラオケ|tv ?size|tvサイズ|music ?box|orgel|オルゴール|mobile melody|着メロ|remix|piano|ピアノ|acoustic|\blive\b|ライブ/i;

function artistMatches(candidate: string, wanted: string): boolean {
  const c = looseKey(candidate);
  const w = looseKey(wanted);
  if (!c || !w) return false;
  return c === w || (Math.min(c.length, w.length) >= 2 && (c.includes(w) || w.includes(c)));
}

/**
 * Score of a candidate for the query, or null when it is not this song.
 * Higher is better.
 */
export function scoreCandidate(c: ArtworkCandidate, q: ArtworkQuery): number | null {
  if (!c.imageUrl || !artistMatches(c.artist, q.artist)) return null;

  const title = looseKey(c.title);
  const wanted = looseKey(q.title);
  if (!title || !wanted) return null;

  let score: number;
  if (title === wanted) score = 10;
  else if (title.startsWith(wanted)) score = 5; // "Title (TV Size)", "Title - Remastered"
  else return null;

  // Penalize only words the query itself does not ask for.
  const extra = `${c.title} ${c.album ?? ''}`;
  const asked = `${q.title} ${q.album ?? ''}`;
  if (OTHER_VERSION.test(extra) && !OTHER_VERSION.test(asked)) score -= 6;

  if (q.album) {
    const album = looseKey(c.album);
    const wantedAlbum = looseKey(q.album);
    if (album && wantedAlbum) {
      if (album === wantedAlbum) score += 4;
      else if (album.startsWith(wantedAlbum) || wantedAlbum.startsWith(album)) score += 2;
    }
  }
  return score;
}

/** The best matching candidate; earlier candidates win ties. */
export function pickArtwork(candidates: ArtworkCandidate[], q: ArtworkQuery): ArtworkCandidate | null {
  let best: ArtworkCandidate | null = null;
  let bestScore = -Infinity;
  for (const c of candidates) {
    const s = scoreCandidate(c, q);
    if (s !== null && s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  return best;
}
