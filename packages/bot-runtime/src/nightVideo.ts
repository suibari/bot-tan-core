import { resolvePdsUrl } from "./media.js";

/**
 * 夜の動画（bot-tan-youtuber が 18:00 に botたんのアカウントで Bluesky へ投稿した動画ポスト）から、
 * mp4 の blob を取り出す。Nagi（同じ blob を参照する）と Fediverse（mp4 を取ってきて上げ直す）が
 * 同じ判定を使う（#338）。
 *
 * **自分の repo の投稿だけを扱う。** 別アカウントの投稿だと blob が botたんの PDS に無く、
 * Nagi からは参照できない。Fediverse では他人の動画を再配布することになる。
 */

export interface NightVideoRef {
  uri: string;
  cid: string;
}

/** 動画の blob。cid は PDS の blob の CID（投稿レコードの CID ではない）。 */
export interface NightVideoBlob {
  repo: string;
  cid: string;
  mimeType: "video/mp4";
  /** blob のバイト数（lexicon の blob では必須）。 */
  size: number;
  alt?: string;
  aspectRatio?: { width: number; height: number };
}

const BSKY_POST_URI = /^at:\/\/(did:[^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/;

/** 動画ポストの URI を repo と rkey に分ける。Bluesky の投稿でなければ投げる。 */
export function parseNightVideoUri(uri: string): { repo: string; rkey: string } {
  const match = BSKY_POST_URI.exec(uri);
  if (!match) throw new Error(`Not a Bluesky post URI: ${uri}`);
  return { repo: match[1]!, rkey: match[2]! };
}

/**
 * 投稿レコードから mp4 の blob を取り出す。動画は `app.bsky.embed.video` か、引用付きの
 * `recordWithMedia` の media に入っている。mp4 以外（画像・外部リンク・別形式の動画）は投げる。
 *
 * getRecord（@atproto/api）は blob の ref を CID オブジェクトに復元して返し、生の JSON なら
 * `{ $link }` になる。どちらでも読めるようにする。
 */
export function nightVideoBlobFromRecord(repo: string, value: unknown): NightVideoBlob {
  const embed = (value as { embed?: any } | null | undefined)?.embed;
  const source =
    embed?.$type === "app.bsky.embed.video"
      ? embed
      : embed?.$type === "app.bsky.embed.recordWithMedia" &&
          embed.media?.$type === "app.bsky.embed.video"
        ? embed.media
        : undefined;
  const ref = source?.video?.ref;
  const cid = typeof ref?.$link === "string" ? ref.$link : ref ? String(ref) : undefined;
  if (!cid || cid === "[object Object]" || source.video.mimeType !== "video/mp4") {
    throw new Error("The night video post has no mp4 video embed");
  }
  const size = Number(source.video.size);
  if (!Number.isFinite(size) || size <= 0) throw new Error("The night video blob has no size");
  return {
    repo,
    cid,
    mimeType: "video/mp4",
    size,
    ...(typeof source.alt === "string" && source.alt ? { alt: source.alt } : {}),
    ...(source.aspectRatio?.width && source.aspectRatio?.height
      ? { aspectRatio: { width: source.aspectRatio.width, height: source.aspectRatio.height } }
      : {}),
  };
}

/** レコードの取得方法。本番は Nagi・Fediverse とも PDS への素の XRPC（resolveNightVideoFromPds）。 */
export type GetPostRecord = (params: { repo: string; rkey: string }) => Promise<unknown>;

/**
 * 動画ポストを読み、mp4 の blob を返す。botDid の repo でなければレコードを取りに行かずに投げる。
 */
export async function resolveNightVideoBlob(
  nightVideo: NightVideoRef,
  options: { botDid: string | undefined; getRecord: GetPostRecord },
): Promise<NightVideoBlob> {
  const { repo, rkey } = parseNightVideoUri(nightVideo.uri);
  if (!options.botDid || repo !== options.botDid) {
    throw new Error(`Night video is not in the bot's repo: ${repo}`);
  }
  return nightVideoBlobFromRecord(repo, await options.getRecord({ repo, rkey }));
}

/** Bluesky の動画の上限（100MB）。これより大きいものは読まない。 */
export const NIGHT_VIDEO_MAX_BYTES = 100 * 1024 * 1024;

export interface NightVideoFile {
  data: Buffer;
  mimeType: "video/mp4";
  blob: NightVideoBlob;
}

export interface ResolveNightVideoOptions {
  botDid: string | undefined;
  fetch?: typeof fetch;
  /** DID ドキュメントから PDS を引く。テストで差し替える。 */
  resolvePds?: (did: string) => Promise<string>;
}

export interface FetchNightVideoOptions extends ResolveNightVideoOptions {
  maxBytes?: number;
  timeoutMs?: number;
}

/** ISO-BMFF（mp4）の署名。先頭の box が ftyp であること。 */
export function looksLikeMp4(data: Buffer): boolean {
  return data.length >= 12 && data.subarray(4, 8).toString("latin1") === "ftyp";
}

async function readLimited(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`night video exceeds ${limit} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("night video body is empty");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > limit) throw new Error(`night video exceeds ${limit} bytes`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

/**
 * 動画ポストを botたんの PDS から直接読み、mp4 の blob と PDS の origin を返す。
 *
 * PDS は DID ドキュメントから引く（PDS を移しても追従する）。getRecord は公開の XRPC なので
 * ログインしない。**bot の agent で読まないこと。** agent は atproto-proxy を付けるので
 * Bluesky AppView の中継になり、テイクダウン中は Could not find repo で落ちる（#448）。
 */
export async function resolveNightVideoFromPds(
  nightVideo: NightVideoRef,
  options: ResolveNightVideoOptions,
): Promise<{ blob: NightVideoBlob; pdsOrigin: string }> {
  const fetchImpl = options.fetch ?? fetch;
  let pdsOrigin = "";
  const blob = await resolveNightVideoBlob(nightVideo, {
    botDid: options.botDid,
    getRecord: async ({ repo, rkey }) => {
      const pds = new URL(await (options.resolvePds ?? resolvePdsUrl)(repo));
      if (pds.protocol !== "https:") throw new Error(`PDS must be https: ${pds.origin}`);
      pdsOrigin = pds.origin;
      const url = new URL("/xrpc/com.atproto.repo.getRecord", pdsOrigin);
      url.searchParams.set("repo", repo);
      url.searchParams.set("collection", "app.bsky.feed.post");
      url.searchParams.set("rkey", rkey);
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`getRecord HTTP ${response.status}`);
      }
      return ((await response.json()) as { value?: unknown }).value;
    },
  });
  return { blob, pdsOrigin };
}

/**
 * 夜の動画の mp4 を、botたんの PDS から取ってくる（Fediverse へ上げ直すため）。
 *
 * getBlob も公開の XRPC なのでログインしない。**Tranquil は参照されていない blob を6時間で消す**が、
 * 夜の動画は Bluesky の投稿が参照しているので残っている（docs/fedi-bot.md「おやすみの動画」）。
 */
export async function fetchNightVideoFile(
  nightVideo: NightVideoRef,
  options: FetchNightVideoOptions,
): Promise<NightVideoFile> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxBytes = options.maxBytes ?? NIGHT_VIDEO_MAX_BYTES;
  const { blob, pdsOrigin } = await resolveNightVideoFromPds(nightVideo, options);
  if (blob.size > maxBytes) {
    throw new Error(`night video exceeds ${maxBytes} bytes (${blob.size})`);
  }

  const url = new URL("/xrpc/com.atproto.sync.getBlob", pdsOrigin);
  url.searchParams.set("did", blob.repo);
  url.searchParams.set("cid", blob.cid);
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`getBlob HTTP ${response.status}`);
  }
  const data = await readLimited(response, maxBytes);
  // PDS の Content-Type と記録の mimeType はどちらも申告なので、実バイトでも確かめる。
  if (!looksLikeMp4(data)) throw new Error("night video blob is not an mp4");
  return { data, mimeType: "video/mp4", blob };
}
