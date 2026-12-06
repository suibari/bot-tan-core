/**
 * 曲の再生先。Odesli の公開APIは終了し、Spotify API も有料化で使えないので、
 * 曲ページの代わりに Spotify の検索結果へ飛ばす（NowPlayingAt と同じ）。
 */
export function spotifySearchUrl(artist: string, title: string) {
  return `https://open.spotify.com/search/${encodeURIComponent(`${artist} ${title}`.trim())}`;
}

/** `spotifySearchUrl` が作った形か。生成文や外部入力からのURLを曲リンクとして通さないために使う。 */
export function isSpotifySearchUrl(value: string | undefined | null): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "open.spotify.com" && !url.username &&
      !url.password && !url.port && /^\/search\/[^/]+$/.test(url.pathname);
  } catch {
    return false;
  }
}
