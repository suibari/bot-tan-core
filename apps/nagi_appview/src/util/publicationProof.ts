import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";

const TIMEOUT_MS = 5_000;
/** AT-URI 1つ分。それより長い応答は検証用の応答ではない。 */
const RESPONSE_LIMIT = 1_000;

/**
 * 発行物のドメインが、その発行物のレコードを指しているか。
 * https://standard.site/docs/verification/ の手順で、サブパスの発行物は末尾にパスを足して引く。
 */
export async function verifyPublication(
  publication: URL,
  uri: string,
  request: typeof safeFetch = safeFetch,
): Promise<boolean> {
  const path = publication.pathname.replace(/\/+$/, "");
  try {
    const response = await request(
      `${publication.origin}/.well-known/site.standard.publication${path}`,
      { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    const reader = response.body?.getReader();
    let body = "";
    const decoder = new TextDecoder();
    while (reader && body.length <= RESPONSE_LIMIT) {
      const { value, done } = await reader.read();
      if (done) break;
      body += decoder.decode(value, { stream: true });
    }
    await reader?.cancel();
    return response.ok && body.length <= RESPONSE_LIMIT && body.trim() === uri;
  } catch {
    return false;
  }
}
