import { assertExternalAccountAccessAllowed } from "@bsky-affirmative-bot/shared-configs/externalAccountAccess";
import type {
  MisskeyEmojiDetailed,
  MisskeyFollowing,
  MisskeyNote,
  MisskeyUserDetailed,
  MisskeyVisibility,
} from "./types.js";

/** 429 を受けたとき。`retryAfterMs` だけ待ってから次を送る。 */
export class MisskeyRateLimitError extends Error {
  constructor(
    readonly endpoint: string,
    readonly retryAfterMs: number,
  ) {
    super(`Misskey rate limit on ${endpoint}; retry after ${retryAfterMs}ms`);
    this.name = "MisskeyRateLimitError";
  }
}

export class MisskeyApiError extends Error {
  constructor(
    readonly endpoint: string,
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(`Misskey ${endpoint} failed (${status} ${code ?? "unknown"}): ${message}`);
    this.name = "MisskeyApiError";
  }
}

/** Retry-After が無い・読めないときの待ち時間 */
const DEFAULT_RETRY_AFTER_MS = 60_000;

export function parseRetryAfterMs(header: string | null): number {
  if (!header) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return DEFAULT_RETRY_AFTER_MS;
}

export interface MisskeyApiOptions {
  origin: string;
  token: string;
  /** true なら書き込み系を送らずログに出す */
  dryRun: boolean;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export interface CreateNoteInput {
  text: string;
  replyId?: string;
  visibility: MisskeyVisibility;
  /** visibility が specified のときの宛先 */
  visibleUserIds?: string[];
  fileIds?: string[];
}

export interface UploadFileInput {
  data: Buffer;
  name: string;
  mimeType: string;
  /** 代替テキスト（Misskey の上限は512字） */
  comment?: string;
  /** 送り終わるまでの上限。既定は60秒（動画は長めに取る）。 */
  timeoutMs?: number;
}

/** Misskey のファイルのコメント（代替テキスト）の上限 */
export const MAX_FILE_COMMENT_LENGTH = 512;

export class MisskeyApi {
  private readonly fetchImpl: typeof fetch;
  private readonly env: Record<string, string | undefined>;

  constructor(private readonly options: MisskeyApiOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.env = options.env ?? process.env;
  }

  get dryRun() {
    return this.options.dryRun;
  }

  async request<T>(endpoint: string, body: Record<string, unknown> = {}): Promise<T> {
    const response = await this.fetchImpl(new URL(`/api/${endpoint}`, this.options.origin), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, i: this.options.token }),
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 429) {
      throw new MisskeyRateLimitError(endpoint, parseRetryAfterMs(response.headers.get("retry-after")));
    }
    if (response.status === 204) return undefined as T;
    const payload = (await response.json().catch(() => undefined)) as
      | { error?: { code?: string; message?: string } }
      | undefined;
    if (!response.ok) {
      throw new MisskeyApiError(
        endpoint,
        response.status,
        payload?.error?.code,
        payload?.error?.message ?? response.statusText,
      );
    }
    return payload as T;
  }

  /**
   * 書き込み系。ドライランなら送らない。本番以外で実アカウントへ書かないよう、
   * Bluesky と同じガード（ALLOW_DEV_FEDI_WRITES）を掛ける。
   */
  private async write<T>(endpoint: string, body: Record<string, unknown>): Promise<T | undefined> {
    if (this.options.dryRun) {
      console.log(`[INFO][FEDI][DRY_RUN] ${endpoint}`, JSON.stringify(body));
      return undefined;
    }
    assertExternalAccountAccessAllowed("Misskey write", "ALLOW_DEV_FEDI_WRITES", this.env);
    return this.request<T>(endpoint, body);
  }

  /**
   * ドライブへファイルを上げる。drive/files/create だけは multipart で送る。
   * ドライランなら送らずに undefined を返す。
   */
  async uploadFile(input: UploadFileInput): Promise<{ id: string } | undefined> {
    if (this.options.dryRun) {
      console.log(`[INFO][FEDI][DRY_RUN] drive/files/create ${input.name} (${input.data.length} bytes)`);
      return undefined;
    }
    assertExternalAccountAccessAllowed("Misskey write", "ALLOW_DEV_FEDI_WRITES", this.env);
    const form = new FormData();
    form.set("i", this.options.token);
    form.set("name", input.name);
    if (input.comment) form.set("comment", input.comment.slice(0, MAX_FILE_COMMENT_LENGTH));
    form.set("file", new Blob([new Uint8Array(input.data)], { type: input.mimeType }), input.name);
    const response = await this.fetchImpl(new URL("/api/drive/files/create", this.options.origin), {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(input.timeoutMs ?? 60_000),
    });
    if (response.status === 429) {
      throw new MisskeyRateLimitError("drive/files/create", parseRetryAfterMs(response.headers.get("retry-after")));
    }
    const payload = (await response.json().catch(() => undefined)) as
      | { id?: string; error?: { code?: string; message?: string } }
      | undefined;
    if (!response.ok || !payload?.id) {
      throw new MisskeyApiError(
        "drive/files/create",
        response.status,
        payload?.error?.code,
        payload?.error?.message ?? response.statusText,
      );
    }
    return { id: payload.id };
  }

  /** 本人のノート（返信・リノートを除く）。botたんから見えるものだけが返る */
  userNotes(userId: string, limit = 100) {
    return this.request<MisskeyNote[]>("users/notes", {
      userId,
      limit,
      withReplies: false,
      withRenotes: false,
    });
  }

  me() {
    return this.request<{ id: string; username: string }>("i");
  }

  showUser(userId: string) {
    return this.request<MisskeyUserDetailed>("users/show", { userId });
  }

  /** 全フォロワーを100件ずつたどる */
  async listAllFollowers(userId: string): Promise<MisskeyFollowing[]> {
    const all: MisskeyFollowing[] = [];
    let untilId: string | undefined;
    for (;;) {
      const page = await this.request<MisskeyFollowing[]>("users/followers", {
        userId,
        limit: 100,
        ...(untilId ? { untilId } : {}),
      });
      all.push(...page);
      if (page.length < 100) return all;
      untilId = page[page.length - 1]!.id;
    }
  }

  /** botたんがフォローしている相手を100件ずつたどる */
  async listAllFollowing(userId: string): Promise<{ id: string; followeeId: string }[]> {
    const all: { id: string; followeeId: string }[] = [];
    let untilId: string | undefined;
    for (;;) {
      const page = await this.request<{ id: string; followeeId: string }[]>("users/following", {
        userId,
        limit: 100,
        ...(untilId ? { untilId } : {}),
      });
      all.push(...page);
      if (page.length < 100) return all;
      untilId = page[page.length - 1]!.id;
    }
  }

  timeline(sinceId?: string) {
    return this.request<MisskeyNote[]>("notes/timeline", {
      limit: 100,
      ...(sinceId ? { sinceId } : {}),
    });
  }

  mentions(sinceId?: string) {
    return this.request<MisskeyNote[]>("notes/mentions", {
      limit: 100,
      ...(sinceId ? { sinceId } : {}),
    });
  }

  /** ローカルのカスタム絵文字1件。無ければ MisskeyApiError */
  emoji(name: string) {
    return this.request<MisskeyEmojiDetailed>("emoji", { name });
  }

  /** 人気のノート。io でよく使われる絵文字を数えるのに使う */
  featuredNotes() {
    return this.request<MisskeyNote[]>("notes/featured", { limit: 100 });
  }

  localTimeline() {
    return this.request<MisskeyNote[]>("notes/local-timeline", { limit: 100 });
  }

  /** リアクションを付ける。`reaction` はローカルのカスタム絵文字なら `:name:` */
  createReaction(noteId: string, reaction: string) {
    return this.write<void>("notes/reactions/create", { noteId, reaction });
  }

  createNote(input: CreateNoteInput) {
    return this.write<{ createdNote: { id: string } }>("notes/create", { ...input });
  }

  async follow(userId: string) {
    try {
      await this.write("following/create", { userId });
    } catch (error) {
      if (error instanceof MisskeyApiError && error.code === "ALREADY_FOLLOWING") return;
      throw error;
    }
  }

  async unfollow(userId: string) {
    try {
      await this.write("following/delete", { userId });
    } catch (error) {
      if (error instanceof MisskeyApiError && error.code === "NOT_FOLLOWING") return;
      throw error;
    }
  }
}
