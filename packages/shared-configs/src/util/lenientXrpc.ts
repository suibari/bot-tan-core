/**
 * Bluesky の応答が、@atproto/api の lexicon 検証に落ちたときも本文を使う。
 *
 * AppView は他のクライアントが書いた「lexicon の上限を超えた」レコードもそのまま返す。
 * @atproto/api は応答を検証するので、ページの中に1件でもそういう投稿があると
 * `XRPCInvalidResponseError` でページ全体が読めなくなる。2026-12-01 には、ある人の
 * 投稿フィードの49件目が引用していた投稿の画像の alt が1000字を超えていて、
 * Nagi 登録時の初回分析が「投稿0件」としてスキップされた。
 *
 * 検証エラーのときだけ、エラーが持っている応答本文（`responseBody`）を返す。
 * 読む側は text などの既知の項目しか見ないので、上限超えの項目があっても困らない。
 * 通信エラーや 4xx/5xx はそのまま投げる。
 */
export async function withLenientXrpcOutput<T>(
  label: string,
  call: () => Promise<{ data: T }>,
): Promise<{ data: T }> {
  try {
    return await call();
  } catch (error) {
    const body = lenientResponseBody(error);
    if (body === undefined) throw error;
    const reason = (error as { validationError?: { message?: string } }).validationError?.message;
    console.warn(`[WARN][XRPC] ${label}: response failed lexicon validation, using it as is${reason ? ` (${reason})` : ""}`);
    return { data: body as T };
  }
}

/** XRPCInvalidResponseError なら応答本文を返す。@atproto/xrpc を直接 import しないよう形で見る */
export function lenientResponseBody(error: unknown): object | undefined {
  if (!error || typeof error !== "object") return undefined;
  const { error: kind, responseBody } = error as { error?: unknown; responseBody?: unknown };
  if (kind !== "Invalid Response") return undefined;
  return responseBody && typeof responseBody === "object" ? responseBody : undefined;
}
