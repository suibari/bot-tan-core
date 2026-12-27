/**
 * 自前の動画配信サービス（suibari/nagi-video）の配信先。パスは video.bsky.app と同じ形。
 * 配信するのは botたんの動画だけ。baseUrl は環境変数 NAGI_VIDEO_SERVICE_URL の値を渡す
 * （末尾のスラッシュはあってもなくてもよい）。
 */
export function nagiVideoServiceUrls(baseUrl: string, did: string, cid: string) {
  const base = `${baseUrl.replace(/\/+$/, "")}/watch/${encodeURIComponent(did)}/${encodeURIComponent(cid)}`;
  return {
    playlist: `${base}/playlist.m3u8`,
    thumbnail: `${base}/thumbnail.jpg`,
  };
}
