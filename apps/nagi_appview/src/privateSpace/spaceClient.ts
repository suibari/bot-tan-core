import { IdResolver } from "@atproto/identity";
import { P256Keypair } from "@atproto/crypto";
import { jsonToLex } from "@atproto/lex-json";
import {
  COMMIT_MAC_PROFILE,
  createSpaceSigHeaders,
  encapsulate,
  formatMacRequest,
  spaceHostAud,
  verifyCommit,
  verifyRepoStarFull,
  verifySpaceToken,
  type SpaceCommit,
  type VerifiedRecord,
} from "@atproto/space";
import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import { config } from "../config.js";

/**
 * 本人の PDS にある personalspace を、syncer として読むための最小のクライアント。
 * 署名・MAC・STAR の検証は @atproto/space に任せ、ここは HTTP と DID 解決だけを持つ。
 *
 * personalspace では space host と repo host が同じ（本人の PDS）なので、
 * 認可（authorizeSpaceSync）も読み取り（getRepo）も同じ PDS に投げる。
 *
 * PDS の URL は本人の DID ドキュメントが決める（＝本人が任意に向けられる）ので、
 * 本番では SSRF ガード付きの safeFetch を使う。開発・試験だけローカルの PDS を許す。
 */

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_REPO_BYTES = 32 * 1024 * 1024;

const resolver = new IdResolver(config.plcUrl ? { plcUrl: config.plcUrl } : {});
const fetcher: typeof fetch = config.privateSpaceAllowInsecure
  ? fetch
  : (input, init) => safeFetch(input as string | URL, init);

/**
 * credential を結び付ける鍵。プロセスごとに作り直す。
 *
 * credential は最長1時間で切れ、更新には本人の delegation token が要る（AppView だけでは延ばせない）。
 * 再起動で鍵を失っても、次にクライアントが開いたときに取り直すだけなので、秘密を持ち回らない。
 */
let credentialKey: Promise<P256Keypair> | undefined;
const getCredentialKey = () => (credentialKey ??= P256Keypair.create({ exportable: false }));

export class SpaceRequestError extends Error {
  constructor(
    public method: string,
    public status: number,
    public error: string | undefined,
    message: string,
  ) {
    super(`${method} ${status} ${error ?? ""} ${message}`.trim());
  }
  /** 再試行で直りうるか（PDS の一時的な失敗・タイムアウト）。 */
  get retryable() {
    return this.status === 0 || this.status >= 500 || this.error === "UpstreamFailure";
  }
}

export type SpaceTarget = {
  did: string;
  space: string;
  pdsUrl: URL;
  /** 本人の #atproto_kem（did:key）。MAC の鍵交換に使う。 */
  kemKey: string;
};

type DidDocument = {
  verificationMethod?: { id: string; publicKeyMultibase?: string }[];
  service?: { id: string; serviceEndpoint: unknown }[];
};

const findById = <T extends { id: string }>(list: T[] | undefined, did: string, id: string) =>
  list?.find((entry) => entry.id === `#${id}` || entry.id === `${did}#${id}`);

/** DID ドキュメントから PDS と KEM 鍵を引く。KEM 鍵が無い PDS は Spaces 未対応として扱う。 */
export async function resolveSpaceTarget(did: string, space: string): Promise<SpaceTarget> {
  const doc = (await resolver.did.resolve(did, true)) as DidDocument | null;
  if (!doc) throw new SpaceRequestError("resolve", 404, "DidNotFound", did);
  const pds = findById(doc.service, did, "atproto_pds")?.serviceEndpoint;
  if (typeof pds !== "string")
    throw new SpaceRequestError("resolve", 404, "PdsNotFound", did);
  const pdsUrl = new URL(pds);
  if (pdsUrl.protocol !== "https:" && !config.privateSpaceAllowInsecure)
    throw new SpaceRequestError("resolve", 400, "InsecurePds", pds);
  const kem = findById(doc.verificationMethod, did, "atproto_kem")?.publicKeyMultibase;
  if (!kem) throw new SpaceRequestError("resolve", 409, "KemKeyNotPublished", did);
  return { did, space, pdsUrl, kemKey: `did:key:${kem}` };
}

async function call(
  target: SpaceTarget,
  method: string,
  init: { query?: Record<string, string>; body?: unknown; headers?: Record<string, string> },
): Promise<Response> {
  const url = new URL(`/xrpc/${method}`, target.pdsUrl);
  for (const [key, value] of Object.entries(init.query ?? {})) url.searchParams.set(key, value);
  let response: Response;
  try {
    response = await fetcher(url, {
      method: init.body !== undefined ? "POST" : "GET",
      headers: {
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new SpaceRequestError(method, 0, undefined, String(error));
  }
  if (!response.ok) {
    const body = await readJson(response).catch(() => undefined);
    const error = typeof body?.error === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(body.error)
      ? body.error
      : undefined;
    throw new SpaceRequestError(method, response.status, error, "PDS request failed");
  }
  return response;
}

export async function readSpaceBody(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get("content-length")) > limit)
      throw new Error("Space response exceeds size limit");
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Space response exceeds size limit");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(new TextDecoder().decode(await readSpaceBody(response, MAX_JSON_BYTES)));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Space response");
  return value as Record<string, unknown>;
}

export type SpaceNotify = { endpoint: string; token: string };
export type SpaceCredential = { credential: string; expiresAt: Date };

/**
 * delegation token を space credential に換える。notify を渡すと、credential の期限まで
 * 更新の通知を受ける登録も行う（期限で切れるので、受け渡しのたびに登録し直す）。
 *
 * token の発行者は既定で space の持ち主。memberspace ではメンバーも発行できるので、
 * 呼び出した本人を issuerDid に渡す（credential の発行者は常に space の持ち主）。
 */
export async function authorizeSync(
  target: SpaceTarget,
  delegationToken: string,
  notify?: SpaceNotify,
  issuerDid: string = target.did,
): Promise<SpaceCredential> {
  const keypair = await getCredentialKey();
  const signingKeyOf = (expected: string) => (iss: string, forceRefresh: boolean) => {
    if (iss !== expected) throw new Error("Space token issuer must match the account");
    return resolver.did.resolveAtprotoKey(iss, forceRefresh);
  };
  const getSigningKey = signingKeyOf(target.did);
  try {
    await verifySpaceToken("delegation", delegationToken, {
      getSigningKey: signingKeyOf(issuerDid),
      aud: spaceHostAud(target.did as `did:${string}`),
      sub: target.space,
    });
  } catch {
    throw new SpaceRequestError("authorizeSpaceSync", 400, "InvalidDelegationToken", "Delegation could not be verified");
  }
  const response = await call(target, "com.atproto.space.authorizeSpaceSync", {
    body: {
      space: target.space,
      credentialKey: keypair.did(),
      delegationToken,
      ...(notify ? { notify } : {}),
    },
  });
  try {
    const { credential } = await readJson(response);
    if (typeof credential !== "string") throw new Error("Missing Space credential");
    const { payload } = await verifySpaceToken("credential", credential, {
      getSigningKey,
      sub: target.space,
    });
    if (payload.cnf.kid !== keypair.did()) throw new Error("Space credential key does not match");
    return { credential, expiresAt: new Date(payload.exp * 1000) };
  } catch {
    throw new SpaceRequestError("authorizeSpaceSync", 502, "InvalidCredential", "Credential could not be verified");
  }
}

/**
 * space が消えたかどうか。authorizeSpaceSync は認可より先に削除を確かめるので、
 * delegation token なしで呼んで SpaceDeleted が返るかを見る（通知の #spaceDeleted は
 * token 以外に認証が無いので、それだけを信じてコピーを消さない）。
 */
export async function isSpaceDeleted(target: SpaceTarget): Promise<boolean> {
  const keypair = await getCredentialKey();
  try {
    await call(target, "com.atproto.space.authorizeSpaceSync", {
      body: { space: target.space, credentialKey: keypair.did() },
    });
    return false;
  } catch (error) {
    if (error instanceof SpaceRequestError && error.error === "SpaceDeleted") return true;
    if (error instanceof SpaceRequestError && !error.retryable) return false;
    throw error;
  }
}

async function sigHeaders(credential: string, audience: string) {
  const keypair = await getCredentialKey();
  const { headers } = await createSpaceSigHeaders({
    authorization: `Atproto-Space-Credential ${credential}`,
    audience: audience as `did:${string}`,
    keypair,
  });
  return headers;
}

/** repo を持つ PDS へ読みに行くヘッダ。署名の audience と MAC の鍵は repo の持ち主のもの。 */
async function readHeaders(target: SpaceTarget, credential: string) {
  const encapsulation = await encapsulate(target.kemKey as `did:${string}`);
  const headers = await sigHeaders(credential, target.did);
  return {
    encapsulation,
    headers: {
      ...headers,
      "accept-signature": formatMacRequest(COMMIT_MAC_PROFILE, encapsulation.keyShare),
    },
  };
}

const verifyParams = (target: SpaceTarget) => ({
  space: target.space as `at:space/${string}`,
  repo: target.did as `did:${string}`,
});

export type SpaceWriter = { repo: string; removed: boolean };

/**
 * memberspace の書き手の一覧（space の持ち主の PDS に問い合わせる）。外されたメンバーは
 * removed として返る。メンバー以外も自分の repo に書けてしまうので、取り込む repo はここで決める。
 */
export async function listWriters(target: SpaceTarget, credential: string): Promise<SpaceWriter[]> {
  const writers: SpaceWriter[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const response = await call(target, "com.atproto.space.listWriters", {
      query: { space: target.space, ...(cursor ? { cursor } : {}) },
      headers: await sigHeaders(credential, target.did),
    });
    const body = await readJson(response);
    for (const entry of Array.isArray(body.repos) ? body.repos : []) {
      const repo = (entry as { repo?: unknown }).repo;
      const type = (entry as { $type?: unknown }).$type;
      if (typeof repo !== "string" || !repo.startsWith("did:")) continue;
      if (type === "com.atproto.space.defs#repoWrite") writers.push({ repo, removed: false });
      else if (type === "com.atproto.space.defs#repoRemoved") writers.push({ repo, removed: true });
    }
    cursor = typeof body.cursor === "string" && body.cursor ? body.cursor : undefined;
    if (!cursor) break;
  }
  return writers;
}

/** 本人の space repo の最新 commit（MAC を検証済み）。rev が変わっていなければ getRepo を省ける。 */
/**
 * space repo は本人が最初にレコードを書いたときに作られる。移行の時点で非公開データが1件も無い人は
 * repo がまだ無く、PDS は RepoNotFound を返す。これは「空の space」として扱う。
 */
const isRepoNotFound = (error: unknown) =>
  error instanceof SpaceRequestError && error.error === "RepoNotFound";

/** 最新の commit（MAC を検証済み）。space repo がまだ無ければ null。 */
export async function fetchLatestCommit(
  target: SpaceTarget,
  credential: string,
): Promise<SpaceCommit | null> {
  const { encapsulation, headers } = await readHeaders(target, credential);
  let response: Response;
  try {
    response = await call(target, "com.atproto.space.getLatestCommit", {
      query: { space: target.space, repo: target.did },
      headers,
    });
  } catch (error) {
    if (isRepoNotFound(error)) return null;
    throw error;
  }
  const body = await readJson(response);
  const commit = jsonToLex(body.commit as never) as unknown as SpaceCommit;
  verifyCommit(commit, { ...verifyParams(target), ...encapsulation, headers: response.headers });
  return commit;
}

/**
 * 本人の space repo を丸ごと取って検証する。Nagi の非公開データは1人あたり多くても数百件なので、
 * 差分（listRepoOps）は追わず、毎回この一括取得で置き換える。commit の MAC と、
 * 全レコードの集合ハッシュ（LtHash）が commit と一致することを verifyRepoStarFull が確かめる。
 */
export async function fetchRepo(
  target: SpaceTarget,
  credential: string,
): Promise<{ commit: SpaceCommit | null; records: VerifiedRecord[] }> {
  const { encapsulation, headers } = await readHeaders(target, credential);
  let response: Response;
  try {
    response = await call(target, "com.atproto.space.getRepo", {
      query: { space: target.space, repo: target.did },
      headers,
    });
  } catch (error) {
    // space repo がまだ無い＝空。照合と取り込みは空の一覧で進める。
    if (isRepoNotFound(error)) return { commit: null, records: [] };
    throw error;
  }
  const body = await readSpaceBody(response, MAX_REPO_BYTES);
  return verifyRepoStarFull([body], {
    ...verifyParams(target),
    ...encapsulation,
    headers: response.headers,
  });
}
