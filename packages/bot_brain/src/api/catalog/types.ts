/** カタログ（iTunes / Deezer / 実績プール）から得た曲。 */
export interface CatalogTrack {
  title: string;
  artist: string;
  /** その一覧での順位（1 が最上位）。人気度の代わりに重みへ使う。 */
  rank: number;
  album?: string;
  /** API が返したジャケット（検証済みの https URL）。あれば曲カードを追加の通信なしに作れる。 */
  imageUrl?: string;
  /** ストアのジャンル名（例: J-Pop、アニメ）。安全確認の材料にする。 */
  genre?: string;
}

export type CatalogLanguage = "日本語" | "English";

/** 日本語の人は日本のストア、それ以外は米国のストアを引く。 */
export const storeCountry = (language: CatalogLanguage | string) => language === "日本語" ? "jp" : "us";

const IMAGE_HOSTS = [/\.mzstatic\.com$/u, /(^|\.)dzcdn\.net$/u];

export function catalogText(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 512 ? value.trim() || undefined : undefined;
}

/** ジャケットは API が返した既知の配信元だけを使う。推測やダミーで補わない。 */
export function catalogImageUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value || value.length > 2_048) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
    if (!IMAGE_HOSTS.some((host) => host.test(url.hostname))) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}
