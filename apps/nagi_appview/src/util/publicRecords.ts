import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import { safeUrl } from "./ssrf.js";

export type PublicRecord = {
  uri: string;
  cid?: string;
  value: Record<string, any>;
};

const TIMEOUT_MS = 5_000;
/** 1回の応答の上限。他人の PDS の応答なので、際限なく読まない。 */
const RESPONSE_LIMIT = 4_000_000;

async function readLimited(response: Response): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > RESPONSE_LIMIT) {
      await reader.cancel();
      throw new Error("PDS response is too large");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** 400/404 は undefined（レコード・リポジトリが無い）。通信の失敗や 5xx は投げる。 */
async function query(
  pdsUrl: string,
  method: string,
  params: Record<string, string>,
): Promise<any | undefined> {
  const url = new URL(`/xrpc/${method}`, await safeUrl(pdsUrl));
  url.search = new URLSearchParams(params).toString();
  const response = await safeFetch(url, {
    redirect: "error",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 400 || response.status === 404) return undefined;
    throw new Error(`${method} failed (${response.status})`);
  }
  return readLimited(response);
}

/**
 * 本人の PDS の公開レコードを、認証なしで読む口。非公開 space のレコードは、この口からは返らない。
 * 本人の権限で読んだ値を混ぜないよう、ここに認証を足さないこと（PROFILE-14）。
 */
export const publicRecords = {
  async collections(pdsUrl: string, did: string): Promise<string[]> {
    const body = await query(pdsUrl, "com.atproto.repo.describeRepo", {
      repo: did,
    });
    return Array.isArray(body?.collections) ? body.collections : [];
  },
  /** rkey の新しい順。 */
  async list(
    pdsUrl: string,
    did: string,
    collection: string,
    limit: number,
  ): Promise<PublicRecord[]> {
    const body = await query(pdsUrl, "com.atproto.repo.listRecords", {
      repo: did,
      collection,
      limit: String(limit),
    });
    return Array.isArray(body?.records)
      ? body.records.filter(
          (record: any) =>
            typeof record?.uri === "string" &&
            record.value &&
            typeof record.value === "object",
        )
      : [];
  },
  async get(
    pdsUrl: string,
    did: string,
    collection: string,
    rkey: string,
  ): Promise<PublicRecord | undefined> {
    const body = await query(pdsUrl, "com.atproto.repo.getRecord", {
      repo: did,
      collection,
      rkey,
    });
    return body?.value && typeof body.value === "object"
      ? { uri: String(body.uri), cid: body.cid, value: body.value }
      : undefined;
  },
};
export type PublicRecordReader = typeof publicRecords;
