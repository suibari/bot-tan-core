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
  /**
   * 「いまのbotたん」の1枚絵（ScheduledPostImage）。おはよう・気まぐれ・おやすみ（寝姿）で同じ経路。
   * おやすみの AI 生成の「その日の絵」はここへ来ない（Nagi と Leaflet に閉じる。2026-12-20 オーナー決定）。
   */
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

/** いまのbotたんの1枚絵を添付する種類。おやすみは就寝時の mood なので寝姿になる。 */
const IMAGE_KINDS: ReadonlySet<string> = new Set(["morning", "whimsical", "good-night"]);

/** 画像を1枚上げる。どこで失敗しても undefined（その画像なしで続ける）。 */
async function uploadImage(
  kind: string,
  request: ScheduledPostWire,
  deps: ScheduledPostDeps & { uploadFile: NonNullable<ScheduledPostDeps["uploadFile"]> },
): Promise<string | undefined> {
  if (!IMAGE_KINDS.has(kind) || request.image === undefined) return undefined;
  const image = parseScheduledImage(request.image);
  if (!image) {
    console.warn(`[WARN][FEDI][SCHEDULED] ${kind} の画像が不正なので画像なしで出す`);
    return undefined;
  }
  try {
    const uploaded = await deps.uploadFile({
      data: image.data,
      name: `bottan-${kind}-${(deps.now ?? Date.now)()}.${EXTENSION[image.mimeType]}`,
      mimeType: image.mimeType,
      ...(image.alt ? { comment: image.alt } : {}),
    });
    return uploaded?.id;
  } catch (error) {
    console.warn(`[WARN][FEDI][SCHEDULED] ${kind} の画像を上げられなかった。画像なしで出す:`, error);
    return undefined;
  }
}

/** おやすみの夜の動画を取ってきて上げる。どこで失敗しても undefined（動画なしで続ける）。 */
async function uploadNightVideo(
  kind: string,
  request: ScheduledPostWire,
  deps: ScheduledPostDeps & { uploadFile: NonNullable<ScheduledPostDeps["uploadFile"]> },
): Promise<string | undefined> {
  if (kind !== "good-night" || !deps.fetchNightVideo) return undefined;
  const nightVideo = parseNightVideo(request.nightVideo);
  if (!nightVideo) return undefined;
  try {
    const video = await deps.fetchNightVideo(nightVideo);
    const uploaded = await deps.uploadFile({
      data: video.data,
      name: `bottan-night-${(deps.now ?? Date.now)()}.mp4`,
      mimeType: video.mimeType,
      ...(video.alt ? { comment: video.alt } : {}),
      // 動画は数十MB になりうるので、画像より長く待つ
      timeoutMs: 5 * 60_000,
    });
    return uploaded?.id;
  } catch (error) {
    console.warn(`[WARN][FEDI][SCHEDULED] ${kind} の夜の動画を上げられなかった。動画なしで出す:`, error);
    return undefined;
  }
}

/**
 * 添付するファイルを用意して上げ、ノートに付ける順で fileIds を返す。
 *
 * - おはよう・気まぐれ：「いまのbotたん」の1枚絵
 * - おやすみ：いまのbotたんの1枚絵（寝姿）→ 夜の動画（2026-12-20 オーナー決定）
 *
 * 1つずつ独立に失敗を飲むので、絵だけ・動画だけ・本文だけのどれにも落ちる。
 */
async function uploadAttachments(
  kind: string,
  request: ScheduledPostWire,
  deps: ScheduledPostDeps,
): Promise<string[]> {
  const { uploadFile } = deps;
  if (!uploadFile) return [];
  const withUpload = { ...deps, uploadFile };
  const ids: string[] = [];
  const imageId = await uploadImage(kind, request, withUpload);
  if (imageId) ids.push(imageId);
  const videoId = await uploadNightVideo(kind, request, withUpload);
  if (videoId) ids.push(videoId);
  return ids;
}

/**
 * biorhythm_server からの定期ポスト（`POST /posts/scheduled`）。
 *
 * 公開範囲は public。返信と違ってハッシュタグは残す（タグで見つけてもらうため）。
 * メンションと MFM 関数は無効にする。
 *
 * おはよう・気まぐれには「いまのbotたん」の1枚絵、おやすみにはその1枚絵（寝姿）と夜の動画を、先にドライブへ
 * 上げて `fileIds` で添付する。上げられなかったものは外して投稿する（公開範囲は public のまま）。
 *
 * ニュース回のリンクは本文の URL のまま。Misskey のクライアントは添付（MkMediaList）と本文 URL の
 * プレビュー（MkUrlPreview）を別々に描くので、絵と同じノートに置いてもカードは消えない。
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
  const fileIds = await uploadAttachments(request.kind, request, deps);
  const noteId =
    (await deps.createPublicNote(text, fileIds.length ? fileIds : undefined)) ??
    `dry-run-${(deps.now ?? Date.now)()}`;
  console.log(
    `[INFO][FEDI][SCHEDULED] posted ${request.kind}: ${noteId}${fileIds.length ? ` (files ${fileIds.join(",")})` : ""}`,
  );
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
