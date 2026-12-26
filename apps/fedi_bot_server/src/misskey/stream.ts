import WebSocket from "ws";
import type { MisskeyNote, MisskeyReactionNotification, MisskeyUserLite } from "./types.js";

export interface MisskeyStreamHandlers {
  onNote: (note: MisskeyNote) => void;
  onFollowed: (user: MisskeyUserLite) => void;
  /** botたんのノートがリアクションされた（main チャンネルの通知）。回数と、定期ポストへのお返し用 */
  onReaction?: (notification: MisskeyReactionNotification) => void;
  /** 2回目以降の接続が開いたとき。切れていた間の取りこぼしを埋める */
  onReconnect: () => void;
  /**
   * 接続の死活（ステータスボードの misskey-stream）。open と pong で ok、error と close で失敗。
   * こちらから閉じた close（停止時）は失敗にしない。書き込みの間引きは呼び出し側（reportHeartbeat）。
   */
  onHealth?: (event: MisskeyStreamHealthEvent) => void;
}

export type MisskeyStreamHealthEvent =
  | { ok: true; detail: { event: "open" | "pong" } }
  | { ok: false; error: Error };

const MAIN_CHANNEL_ID = "main";
const HOME_CHANNEL_ID = "home";
const PING_INTERVAL_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;

/**
 * Misskey のストリーミング。`main`（フォロー・メンション・返信）と `homeTimeline`
 * （フォローしている人のノート）を購読する。同じノートが両方から届くので、重複は呼び出し側の
 * `NoteDeduper` で落とす。
 */
export class MisskeyStream {
  private socket: WebSocket | undefined;
  private connectedOnce = false;
  private backoffMs = 1_000;
  private closed = false;
  private pingTimer: NodeJS.Timeout | undefined;
  private alive = true;

  constructor(
    private readonly origin: string,
    private readonly token: string,
    private readonly handlers: MisskeyStreamHandlers,
  ) {}

  start() {
    this.closed = false;
    this.connect();
  }

  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    this.socket?.close();
  }

  private connect() {
    const url = new URL("/streaming", this.origin);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    url.searchParams.set("i", this.token);
    const socket = new WebSocket(url);
    this.socket = socket;

    socket.on("open", () => {
      this.backoffMs = 1_000;
      this.alive = true;
      for (const [channel, id] of [
        ["main", MAIN_CHANNEL_ID],
        ["homeTimeline", HOME_CHANNEL_ID],
      ] as const) {
        socket.send(JSON.stringify({ type: "connect", body: { channel, id } }));
      }
      console.log("[INFO][FEDI][STREAM] connected");
      this.reportHealth({ ok: true, detail: { event: "open" } });
      if (this.connectedOnce) this.handlers.onReconnect();
      this.connectedOnce = true;

      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        // 前回の ping に応答が無ければ死んだ接続とみなして張り直す
        if (!this.alive) {
          socket.terminate();
          return;
        }
        this.alive = false;
        socket.ping();
      }, PING_INTERVAL_MS);
    });
    socket.on("pong", () => {
      this.alive = true;
      this.reportHealth({ ok: true, detail: { event: "pong" } });
    });
    socket.on("message", (data) => this.dispatch(data.toString()));
    socket.on("error", (error) => {
      console.error("[ERROR][FEDI][STREAM]", error.message);
      if (this.closed) return;
      this.reportHealth({ ok: false, error });
    });
    socket.on("close", (code: number) => {
      clearInterval(this.pingTimer);
      if (this.closed) return;
      this.reportHealth({ ok: false, error: new Error(`Misskey stream closed (code ${code})`) });
      const wait = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
      console.warn(`[WARN][FEDI][STREAM] closed; reconnecting in ${wait}ms`);
      setTimeout(() => this.connect(), wait).unref();
    });
  }

  /** 監視の失敗でストリームを止めない */
  private reportHealth(event: MisskeyStreamHealthEvent) {
    try {
      // lastError は公開の /health に出る。接続 URL の ?i= にトークンが入るので、念のため伏せる。
      this.handlers.onHealth?.(
        event.ok ? event : { ok: false, error: new Error(redactToken(event.error.message, this.token)) },
      );
    } catch (error) {
      console.error("[ERROR][FEDI][STREAM] health report failed:", error);
    }
  }

  private dispatch(raw: string) {
    let message: { type?: string; body?: { id?: string; type?: string; body?: unknown } };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.type !== "channel" || !message.body) return;
    const { id, type, body } = message.body;
    if (id === HOME_CHANNEL_ID && type === "note") {
      this.handlers.onNote(body as MisskeyNote);
    } else if (id === MAIN_CHANNEL_ID) {
      if (type === "followed") this.handlers.onFollowed(body as MisskeyUserLite);
      else if (type === "mention" || type === "reply") this.handlers.onNote(body as MisskeyNote);
      else if (type === "notification" && (body as { type?: string } | undefined)?.type === "reaction") {
        this.handlers.onReaction?.(body as MisskeyReactionNotification);
      }
    }
  }
}

/** 文字列からアクセストークンを伏せる。トークンが空なら何もしない */
export function redactToken(message: string, token: string): string {
  return token ? message.split(token).join("[redacted]") : message;
}

/** 直近のノートIDを覚えて、ストリームの重複と再接続時の取り直しを1回にまとめる */
export class NoteDeduper {
  private readonly seen = new Set<string>();
  constructor(private readonly capacity = 2_000) {}

  /** 初めて見たノートなら true */
  firstSeen(noteId: string): boolean {
    if (this.seen.has(noteId)) return false;
    this.seen.add(noteId);
    if (this.seen.size > this.capacity) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return true;
  }
}
