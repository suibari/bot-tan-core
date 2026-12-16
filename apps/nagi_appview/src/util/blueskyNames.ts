import { config } from "../config.js";

const TIMEOUT_MS = 5_000;
const NAME_LIMIT = 64;
/** 未ログインの人に見せない・表示を止めているアカウント。認証なしの口で名前を出さない。 */
const HIDDEN_LABELS = new Set(["!no-unauthenticated", "!hide", "!takedown"]);

/**
 * Bluesky の公開 API で引いた表示名（無ければハンドル）。Nagi を使っていない人も引ける。
 * 見せてはいけない人・消えた人は含めない。最大25人。
 */
export async function blueskyNames(
  dids: readonly string[],
  request: typeof fetch = fetch,
): Promise<Map<string, string>> {
  const url = new URL("/xrpc/app.bsky.actor.getProfiles", config.blueskyPublicApiUrl);
  for (const did of new Set(dids)) url.searchParams.append("actors", did);
  const response = await request(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`getProfiles failed (${response.status})`);
  }
  const { profiles } = (await response.json()) as { profiles?: any[] };
  return new Map(
    (profiles ?? []).flatMap((profile) => {
      if (
        (profile.labels ?? []).some(
          (label: any) => !label.neg && HIDDEN_LABELS.has(label.val),
        )
      )
        return [];
      const name = String(profile.displayName?.trim() || profile.handle || "");
      return name ? [[profile.did, [...name].slice(0, NAME_LIMIT).join("")]] : [];
    }),
  );
}
