import { fetchNightVideoFile } from "@bsky-affirmative-bot/bot-runtime";
import { MAX_FILE_COMMENT_LENGTH, type MisskeyApi, type UploadFileInput } from "./misskey/api.js";
import { sanitizeMisskeyText } from "./misskeyText.js";
import type { SendQueue } from "./sendQueue.js";

/** monologue（ひとりごと）は Nagi 専用なので受け付けない（Bluesky と同じ） */
export const FEDI_SCHEDULED_KINDS: ReadonlySet<string> = new Set(["morning", "whimsical", "good-night"]);

/**
 * 受け口の上限。「いまのbotたん」の1枚絵（実測 30〜60KB の PNG）を base64 で載せても十分な大きさ。
 * 夜の動画はここを通さない（URI と CID だけを受け取り、こちらで PDS から取ってくる）。
 */
export const FEDI_SCHEDULED_BODY_LIMIT = "2mb";
/** 画像1枚の上限（デコード後）。ScheduledPostImage の取り決め（1MB弱）に余裕を見た値。 */
export const FEDI_SCHEDULED_IMAGE_MAX_BYTES = 1_500_000;

const IMAGE_SIGNATURES: Record<string, (data: Buffer) => boolean> = {
  "image/png": (data) => data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (data) => data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff,
  "image/webp": (data) =>
    data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP",
};
const EXTENSION: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export interface ScheduledPostWire {
  kind?: unknown;
  text?: unknown;
  /** おはよう・気まぐれの「いまのbotたん」の1枚絵（ScheduledPostImage）。 */
  image?: unknown;
  /** おやすみの夜の動画のポスト（ScheduledPostNightVideo）。 */
  nightVideo?: unknown;
}

export type ScheduledPostOutcome =
  | { status: 200; body: { uri: string; cid: string } }
  | { status: 400; body: { error: string } };

export interface ScheduledPostDeps {
  /** 公開範囲 public でノートを作り、ノート ID を返す。ドライランなら undefined */
  createPublicNote: (text: string, fileIds?: string[]) => Promise<string | undefined>;
  /** ドライブへ上げる。ドライランなら undefined */
  uploadFile?: (file: UploadFileInput) => Promise<{ id: string } | undefined>;
  /** 夜の動画の mp4 を取ってくる（bot-runtime の fetchNightVideoFile） */
  fetchNightVideo?: (nightVideo: { uri: string; cid: string }) => Promise<{
    data: Buffer;
    mimeType: string;
    alt?: string;
  }>;
  now?: () => number;
}

type ValidImage = { data: Buffer; mimeType: string; alt: string };

/** 受け取った画像を確かめる。形式・大きさ・実バイトの署名が合わなければ undefined（本文だけで出す）。 */
export function parseScheduledImage(value: unknown): ValidImage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { dataBase64, mimeType, alt } = value as Record<string, unknown>;
  if (typeof dataBase64 !== "string" || typeof mimeType !== "string") return undefined;
  const matches = IMAGE_SIGNATURES[mimeType];
  if (!matches) return undefined;
  // base64 以外の文字が混ざっていたら捨てる（Buffer.from は黙って読み飛ばす）
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) return undefined;
  const data = Buffer.from(dataBase64, "base64");
  if (data.length === 0 || data.length > FEDI_SCHEDULED_IMAGE_MAX_BYTES || !matches(data)) return undefined;
  return { data, mimeType, alt: typeof alt === "string" ? alt.slice(0, MAX_FILE_COMMENT_LENGTH) : "" };
}

function parseNightVideo(value: unknown): { uri: string; cid: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { uri, cid } = value as Record<string, unknown>;
  return typeof uri === "string" && typeof cid === "string" && uri && cid ? { uri, cid } : undefined;
}

/**
 * 添付するファイルを用意して上げる。どこで失敗しても undefined（本文だけで投稿する）。
 * 画像はおはよう・気まぐれ、動画はおやすみだけ（#338）。
 */
async function uploadAttachment(
  kind: string,
  request: ScheduledPostWire,
  deps: ScheduledPostDeps,
): Promise<string | undefined> {
  if (!deps.uploadFile) return undefined;
  try {
    let file: UploadFileInput | undefined;
    if (kind === "morning" || kind === "whimsical") {
      const image = parseScheduledImage(request.image);
      if (request.image !== undefined && !image) {
        console.warn(`[WARN][FEDI][SCHEDULED] ${kind} の画像が不正なので本文だけで出す`);
      }
      if (image) {
        file = {
          data: image.data,
          name: `bottan-${kind}-${(deps.now ?? Date.now)()}.${EXTENSION[image.mimeType]}`,
          mimeType: image.mimeType,
          ...(image.alt ? { comment: image.alt } : {}),
        };
      }
    } else if (kind === "good-night" && deps.fetchNightVideo) {
      const nightVideo = parseNightVideo(request.nightVideo);
      if (nightVideo) {
        const video = await deps.fetchNightVideo(nightVideo);
        file = {
          data: video.data,
          name: `bottan-night-${(deps.now ?? Date.now)()}.mp4`,
          mimeType: video.mimeType,
          ...(video.alt ? { comment: video.alt } : {}),
          // 動画は数十MB になりうるので、画像より長く待つ
          timeoutMs: 5 * 60_000,
        };
      }
    }
    if (!file) return undefined;
    return (await deps.uploadFile(file))?.id;
  } catch (error) {
    console.warn(`[WARN][FEDI][SCHEDULED] ${kind} の添付を上げられなかった。本文だけで出す:`, error);
    return undefined;
  }
}

/**
 * biorhythm_server からの定期ポスト（`POST /posts/scheduled`）。
 *
 * 公開範囲は public。返信と違ってハッシュタグは残す（タグで見つけてもらうため）。
 * メンションと MFM 関数は無効にする。
 *
 * おはよう・気まぐれには「いまのbotたん」の1枚絵、おやすみには夜の動画を、先にドライブへ上げて
 * `fileIds` で添付する。上げられなかったときも本文だけで投稿する（公開範囲は public のまま）。
 *
 * Misskey には URI と CID が無いので、どちらにもノート ID を入れて返す
 * （`ScheduledPostResult` の取り決め）。biorhythm_server はこの ID を、返答の照合用に
 * `fedi_question_state` / `fedi_scheduled_post_context` へ残す。
 */
export async function publishFediScheduledPost(
  request: ScheduledPostWire,
  deps: ScheduledPostDeps,
): Promise<ScheduledPostOutcome> {
  if (
    typeof request.kind !== "string" ||
    !FEDI_SCHEDULED_KINDS.has(request.kind) ||
    typeof request.text !== "string" ||
    !request.text.trim()
  ) {
    return { status: 400, body: { error: "kind and text are required" } };
  }
  const text = sanitizeMisskeyText(request.text, { keepHashtags: true });
  const fileId = await uploadAttachment(request.kind, request, deps);
  const noteId =
    (await deps.createPublicNote(text, fileId ? [fileId] : undefined)) ?? `dry-run-${(deps.now ?? Date.now)()}`;
  console.log(`[INFO][FEDI][SCHEDULED] posted ${request.kind}: ${noteId}${fileId ? ` (file ${fileId})` : ""}`);
  return { status: 200, body: { uri: noteId, cid: noteId } };
}

/**
 * 本番の配線。アップロードもノートもアカウントの書き込みなので、同じ送信の列に並べる
 * （429 は列が送り直す）。公開範囲は添付の有無にかかわらず public。
 */
export function scheduledPostDeps(params: {
  api: Pick<MisskeyApi, "uploadFile" | "createNote">;
  queue: Pick<SendQueue, "enqueueAndWait">;
  /** 夜の動画として受け付ける repo（botたん自身）。 */
  botDid: string | undefined;
  fetchNightVideo?: ScheduledPostDeps["fetchNightVideo"];
}): ScheduledPostDeps {
  const { api, queue, botDid } = params;
  return {
    uploadFile: (file) => queue.enqueueAndWait("scheduled media", () => api.uploadFile(file)),
    // 夜の動画は botたん自身の repo の mp4 だけ（bot-runtime の fetchNightVideoFile が確かめる）
    fetchNightVideo:
      params.fetchNightVideo ??
      (async (nightVideo) => {
        const file = await fetchNightVideoFile(nightVideo, { botDid });
        return { data: file.data, mimeType: file.mimeType, ...(file.blob.alt ? { alt: file.blob.alt } : {}) };
      }),
    createPublicNote: async (text, fileIds) =>
      (
        await queue.enqueueAndWait("scheduled post", () =>
          api.createNote({ text, visibility: "public", ...(fileIds?.length ? { fileIds } : {}) }),
        )
      )?.createdNote.id,
  };
}
