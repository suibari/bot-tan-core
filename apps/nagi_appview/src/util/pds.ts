import {
  DidWebResolver,
  DOC_PATH,
  IdResolver,
  UnsupportedDidWebPathError,
} from "@atproto/identity";
import { plcDirectoryUrl } from "@bsky-affirmative-bot/shared-configs";
import { PublicUrlError, safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import { ApiError } from "../middleware/errors.js";
import { safeUrl } from "./ssrf.js";

class PublicDidWebResolver extends DidWebResolver {
  override async resolveNoCheck(did: string): Promise<unknown> {
    const parts = did.slice("did:web:".length).split(":");
    if (parts.length !== 1) throw new UnsupportedDidWebPathError(did);
    const authority = decodeURIComponent(parts[0]);
    if (!/^[a-zA-Z0-9._-]+(?::[0-9]+)?$/.test(authority))
      throw new ApiError(400, "invalid_request", "Invalid did:web authority");

    try {
      const response = await safeFetch(`https://${authority}${DOC_PATH}`, {
        headers: { accept: "application/did+ld+json,application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(this.timeout),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      return response.json();
    } catch (error) {
      if (error instanceof PublicUrlError)
        throw new ApiError(400, "invalid_request", error.message);
      throw error;
    }
  }
}

let resolver: IdResolver | undefined;

// PLC の向き先は PLC_DIRECTORY_URL に従う。dotenv より先に env を読まないよう、初回呼び出し時に作る。
// did:web だけ公開ホストに限るので、AppView 共有の idResolver() とは分けている。
function pdsResolver(): IdResolver {
  if (!resolver) {
    resolver = new IdResolver({ plcUrl: plcDirectoryUrl() });
    resolver.did.methods.set("web", new PublicDidWebResolver(3_000));
  }
  return resolver;
}

export const DID = /^did:(plc:[a-z2-7]+|web:[a-zA-Z0-9.:%_-]+)$/;

/** DID ドキュメントから PDS のベース URL を解決する。 */
export async function resolvePdsUrl(did: string): Promise<URL> {
  if (!DID.test(did))
    throw new ApiError(400, "invalid_request", "Invalid DID");
  const doc = await pdsResolver().did.resolve(did);
  const pds = doc?.service?.find((s) => s.id === "#atproto_pds")
    ?.serviceEndpoint;
  if (typeof pds !== "string" || !pds.startsWith("https://"))
    throw new ApiError(404, "not_found", "PDS not found");
  return safeUrl(pds);
}

/** アカウントの状態を確かめるための DID 解決の結果（#330）。 */
export type AccountHost =
  | { kind: "found"; pds: URL }
  /** did:plc が PLC から消えている（tombstone・未登録）。アカウントは戻らない。 */
  | { kind: "gone"; reason: string }
  /** 一時的な失敗や did:web の文書が取れないなど、消えたとは言えない。 */
  | { kind: "unknown"; reason: string };

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * アカウントの状態を確かめる前に、いま DID ドキュメントが指している PDS を引く。
 * キャッシュは使わない（移行直後に旧 PDS へ問い合わせて「無い」と取り違えないため）。
 *
 * did:plc の 404 と 410（tombstone）だけを「消えた」とする。did:web は文書が取れなくても
 * 消えたとは言えない（ホストの一時的な不調と区別できない）ので unknown にする。
 */
export async function resolveAccountHost(did: string): Promise<AccountHost> {
  if (!DID.test(did)) return { kind: "unknown", reason: "invalid did" };
  let doc: Awaited<ReturnType<IdResolver["did"]["resolve"]>>;
  try {
    doc = await pdsResolver().did.resolve(did, true);
  } catch (error) {
    if (
      did.startsWith("did:plc:") &&
      (error as { status?: unknown } | null)?.status === 410
    )
      return { kind: "gone", reason: "plc tombstone" };
    return { kind: "unknown", reason: errorMessage(error) };
  }
  if (!doc)
    return did.startsWith("did:plc:")
      ? { kind: "gone", reason: "plc not found" }
      : { kind: "unknown", reason: "did document not found" };
  const pds = doc.service?.find((s) => s.id === "#atproto_pds")?.serviceEndpoint;
  if (typeof pds !== "string" || !pds.startsWith("https://"))
    return { kind: "unknown", reason: "no https pds in did document" };
  try {
    return { kind: "found", pds: await safeUrl(pds) };
  } catch (error) {
    return { kind: "unknown", reason: errorMessage(error) };
  }
}
