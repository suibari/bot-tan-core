import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import { blueskyVideoUrls } from "@bsky-affirmative-bot/shared-configs/blueskyVideo";
import { nagiVideoServiceUrls } from "@bsky-affirmative-bot/shared-configs/nagiVideoService";
import { DEFAULT_PLC_DIRECTORY_URL, fetchPlcDocument } from "@bsky-affirmative-bot/shared-configs/plcDirectory";

export type BlobImage = {
  image?: {
    ref?: { $link?: string } | { toString(): string };
    mimeType?: string;
  };
};

export type RuntimeImageRef = {
  image_url: string;
  mimeType: string;
};

export async function resolvePdsUrl(
  did: string,
  options: { forCredentials?: boolean } = {},
): Promise<string> {
  const decoded = did.startsWith("did:") ? did : decodeURIComponent(did);
  const init = {
    headers: { "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(10_000),
    ...(options.forCredentials ? { redirect: "error" as const } : {}),
  };
  let response: Response;
  if (decoded.startsWith("did:plc:")) {
    if (options.forCredentials && !/^did:plc:[a-z2-7]+$/.test(decoded))
      throw new Error("Invalid bot DID");
    response = options.forCredentials
      ? await safeFetch(new URL(`/${decoded}`, DEFAULT_PLC_DIRECTORY_URL), init)
      : await fetchPlcDocument(decoded, init);
  } else if (decoded.startsWith("did:web:")) {
    const [host, ...path] = decoded.slice("did:web:".length).split(":");
    const didUrl = path.length
      ? `https://${decodeURIComponent(host)}/${path.map(decodeURIComponent).join("/")}/did.json`
      : `https://${decodeURIComponent(host)}/.well-known/did.json`;
    response = await safeFetch(didUrl, init);
  } else {
    throw new Error(`Unsupported DID method: ${decoded}`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed to resolve DID: HTTP ${response.status}`);
  }
  const document = (await response.json()) as {
    id?: string;
    service?: Array<{ id?: string; type?: string; serviceEndpoint?: string }>;
  };
  if (options.forCredentials && document.id !== decoded)
    throw new Error("Bot DID document does not match configured DID");
  const service = document.service?.find(
    (item) =>
      (!options.forCredentials || item.id === "#atproto_pds" || item.id === `${decoded}#atproto_pds`) &&
      item.type === "AtprotoPersonalDataServer" &&
      typeof item.serviceEndpoint === "string",
  );
  if (!service?.serviceEndpoint)
    throw new Error(`PDS service not found for ${decoded}`);
  return service.serviceEndpoint;
}

export function blobImagesToImageRefs(
  did: string,
  pdsUrl: string,
  images: readonly BlobImage[] | null | undefined,
): RuntimeImageRef[] {
  if (!images?.length || !pdsUrl) return [];
  const endpoint = pdsUrl.replace(/\/$/, "");
  return images.flatMap((item) => {
    const ref = item.image?.ref;
    const cid =
      (ref as { $link?: string } | undefined)?.$link ?? ref?.toString();
    const mimeType = item.image?.mimeType;
    if (!cid || !mimeType?.startsWith("image/")) return [];
    const url = new URL("/xrpc/com.atproto.sync.getBlob", endpoint);
    url.searchParams.set("did", did);
    url.searchParams.set("cid", cid);
    return [{ image_url: url.toString(), mimeType }];
  });
}

export type BlobVideo = {
  video?: {
    ref?: { $link?: string } | { toString(): string };
    mimeType?: string;
  };
};

/**
 * 動画はモデルへ渡せないので、video.bsky.app のサムネイルを1枚の画像として扱う。
 * Nagi の動画は uploadVideo を通って変換済みなので、PDS ではなくこちらから取る。
 * Bluesky から参照されていない動画は数日で消えるが、返信の文脈は投稿直後に作るので足りる。
 * botたんの動画は、NAGI_VIDEO_SERVICE_URL があれば nagi-video から取る（#446。AppView と同じ変数）。
 */
export function blobVideoToImageRefs(
  did: string,
  video: BlobVideo | null | undefined,
): RuntimeImageRef[] {
  const ref = video?.video?.ref;
  const cid = (ref as { $link?: string } | undefined)?.$link ?? ref?.toString();
  if (!cid || video?.video?.mimeType !== "video/mp4") return [];
  const serviceUrl = process.env.NAGI_VIDEO_SERVICE_URL?.trim();
  const urls =
    serviceUrl && did === process.env.NAGI_BOT_DID
      ? nagiVideoServiceUrls(serviceUrl, did, cid)
      : blueskyVideoUrls(did, cid);
  return [{ image_url: urls.thumbnail, mimeType: "image/jpeg" }];
}
