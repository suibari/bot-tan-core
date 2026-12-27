/**
 * ゲストのおみくじの解説を nagi_bot_server に頼む・状態を聞く（POST /omikuji/guest）。
 *
 * 生成とメモリのキャッシュは bot server（1本だけ）が持ち、ここでは何も保存しない。生成の完了は待たない。
 */
export type GuestOmikujiComment = {
  /** unavailable: bot server に届かない（再起動中など）。次の問い合わせでやり直す。 */
  state: "writing" | "ready" | "failed" | "limited" | "unavailable";
  started: boolean;
  comment?: { commentJa: string; commentEn: string; items: Array<{ key: string; ja: string; en: string }> };
};

const TIMEOUT_MS = 3_000;
const STATES = ["writing", "ready", "failed", "limited"] as const;

export async function requestGuestOmikujiComment(input: {
  /** 端末トークンのハッシュ。生のトークンは渡さない。 */
  key: string;
  title: string;
  items: string[];
  mayStart: boolean;
}): Promise<GuestOmikujiComment> {
  try {
    const base = process.env.NAGI_BOT_SERVER_URL || "http://127.0.0.1:3003";
    const response = await fetch(`${base}/omikuji/guest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as GuestOmikujiComment;
    if (!(STATES as readonly string[]).includes(body?.state)) throw new Error("Unexpected response");
    if (body.state === "ready" && !body.comment) throw new Error("Missing comment");
    return { state: body.state, started: body.started === true, ...(body.comment ? { comment: body.comment } : {}) };
  } catch (error) {
    console.warn(
      "[WARN][GUEST_OMIKUJI] bot server unavailable:",
      error instanceof Error ? error.message : String(error),
    );
    return { state: "unavailable", started: false };
  }
}
