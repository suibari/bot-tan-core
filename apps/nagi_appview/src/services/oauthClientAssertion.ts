// Nagi のクライアントを confidential client（private_key_jwt）にするための署名（nagi_client#534、API-49・API-50）。
//
// 返すのは RFC 7523 の client_assertion だけで、トークン・認可コード・DPoP 鍵は受け取らない。
// 署名はトークンにも DPoP 鍵にも結び付かないので、これだけではトークンを得られない。

import { createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto";
import { PublicUrlError, safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import { ApiError } from "../middleware/errors.js";

export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** 認可サーバーは60秒を超える署名を拒むことがある（oauth-provider の CLIENT_ASSERTION_MAX_AGE）。 */
const ASSERTION_TTL_SECONDS = 60;
const METADATA_TTL_MS = 10 * 60_000;
const METADATA_TIMEOUT_MS = 5_000;
const METADATA_MAX_BYTES = 64 * 1024;
const METADATA_CACHE_LIMIT = 1_000;

type AuthorizationServerMetadata = {
  issuer: string;
  endpoints: string[];
};

export type MetadataFetcher = (origin: string) => Promise<unknown>;

export type ClientAssertionSignerOptions = {
  privateJwk: Record<string, unknown>;
  /** 許可するクライアントの origin（CORS と同じ一覧）。https のものだけを使う。 */
  clientOrigins: readonly string[];
  fetchMetadata?: MetadataFetcher;
  now?: () => number;
};

export type ClientAssertion = {
  clientAssertionType: typeof CLIENT_ASSERTION_TYPE;
  clientAssertion: string;
};

export type ClientAssertionSigner = {
  sign(input: { origin: string | undefined; endpoint: unknown }): Promise<ClientAssertion>;
};

/** 秘密鍵を読む。ES256（P-256）で kid を持つものだけを受け付ける。 */
export function importClientPrivateKey(privateJwk: Record<string, unknown>): {
  key: KeyObject;
  kid: string;
} {
  const { kty, crv, d, kid } = privateJwk;
  if (kty !== "EC" || crv !== "P-256" || typeof d !== "string")
    throw new Error("NAGI_OAUTH_CLIENT_PRIVATE_JWK must be an EC P-256 private JWK");
  if (typeof kid !== "string" || !kid) throw new Error("NAGI_OAUTH_CLIENT_PRIVATE_JWK has no kid");
  return { key: createPrivateKey({ key: privateJwk as never, format: "jwk" }), kid };
}

/** client-metadata.json の jwks に載せる公開鍵。秘密の成分 d は落とす。 */
export function clientPublicJwks(privateJwk: Record<string, unknown>): {
  keys: Record<string, unknown>[];
} {
  const { kty, crv, x, y, kid } = privateJwk;
  return { keys: [{ kty, crv, x, y, kid, alg: "ES256", use: "sig" }] };
}

const base64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

function signJwt(key: KeyObject, kid: string, payload: Record<string, unknown>): string {
  const header = base64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid }));
  const body = base64url(JSON.stringify(payload));
  const signature = sign("sha256", Buffer.from(`${header}.${body}`), {
    key,
    // JWS の ES256 は DER ではなく r||s の固定長。
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${body}.${base64url(signature)}`;
}

const invalidEndpoint = (message: string) => new ApiError(400, "InvalidEndpoint", message);

/** 呼び出し元の origin を client_id にする。呼び出し側に client_id を選ばせない。 */
function clientIdFor(origin: string | undefined, allowed: ReadonlySet<string>): string {
  if (!origin || !allowed.has(origin))
    throw new ApiError(403, "OriginNotAllowed", "This origin may not request a client assertion");
  return `${origin}/client-metadata.json`;
}

function parseEndpoint(endpoint: unknown): URL {
  if (typeof endpoint !== "string" || endpoint.length > 2_048)
    throw invalidEndpoint("endpoint must be a URL");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw invalidEndpoint("endpoint must be a URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash)
    throw invalidEndpoint("endpoint must be an https URL without credentials, query or fragment");
  return url;
}

/** RFC 8414 の metadata から、判定に使う項目だけを取り出す。合わなければ undefined。 */
function readMetadata(origin: string, raw: unknown): AuthorizationServerMetadata | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const metadata = raw as Record<string, unknown>;
  // atproto の認可サーバーは issuer が origin そのもの（パスを持たない）。
  if (metadata.issuer !== origin) return undefined;
  const methods = metadata.token_endpoint_auth_methods_supported;
  if (!Array.isArray(methods) || !methods.includes("private_key_jwt")) return undefined;
  const algs = metadata.token_endpoint_auth_signing_alg_values_supported;
  if (Array.isArray(algs) && !algs.includes("ES256")) return undefined;
  const endpoints = [
    metadata.pushed_authorization_request_endpoint,
    metadata.token_endpoint,
    metadata.revocation_endpoint,
  ].flatMap((value) => {
    if (typeof value !== "string") return [];
    try {
      return [new URL(value).href];
    } catch {
      return [];
    }
  });
  return { issuer: origin, endpoints };
}

/** 公開のホストからだけ取得する（SSRF 対策）。リダイレクトは追わない。 */
export const fetchAuthorizationServerMetadata: MetadataFetcher = async (origin) => {
  let response: Response;
  try {
    response = await safeFetch(`${origin}/.well-known/oauth-authorization-server`, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof PublicUrlError) throw invalidEndpoint(error.message);
    throw new ApiError(502, "AuthorizationServerUnavailable", "Could not reach the authorization server");
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status >= 500 || response.status === 429)
      throw new ApiError(502, "AuthorizationServerUnavailable", "The authorization server is unavailable");
    return undefined;
  }
  const text = await response.text();
  if (text.length > METADATA_MAX_BYTES) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function createClientAssertionSigner(
  options: ClientAssertionSignerOptions,
): ClientAssertionSigner {
  const { key, kid } = importClientPrivateKey(options.privateJwk);
  // loopback（http）のクライアントは confidential になれない。
  const allowed = new Set(options.clientOrigins.filter((origin) => origin.startsWith("https://")));
  const fetchMetadata = options.fetchMetadata ?? fetchAuthorizationServerMetadata;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { metadata: AuthorizationServerMetadata; expiresAt: number }>();

  async function metadataFor(origin: string): Promise<AuthorizationServerMetadata> {
    const cached = cache.get(origin);
    if (cached && cached.expiresAt > now()) return cached.metadata;
    const metadata = readMetadata(origin, await fetchMetadata(origin));
    if (!metadata) throw invalidEndpoint("No compatible authorization server at this origin");
    // 送り先は利用者の PDS の数だけあるが、無限に覚えない。
    if (cache.size >= METADATA_CACHE_LIMIT) cache.clear();
    cache.set(origin, { metadata, expiresAt: now() + METADATA_TTL_MS });
    return metadata;
  }

  return {
    async sign({ origin, endpoint }) {
      const clientId = clientIdFor(origin, allowed);
      const url = parseEndpoint(endpoint);
      const metadata = await metadataFor(url.origin);
      if (!metadata.endpoints.includes(url.href))
        throw invalidEndpoint("endpoint is not an endpoint of this authorization server");
      const issuedAt = Math.floor(now() / 1000);
      return {
        clientAssertionType: CLIENT_ASSERTION_TYPE,
        clientAssertion: signJwt(key, kid, {
          iss: clientId,
          sub: clientId,
          aud: metadata.issuer,
          jti: base64url(randomBytes(16)),
          iat: issuedAt,
          exp: issuedAt + ASSERTION_TTL_SECONDS,
        }),
      };
    },
  };
}
