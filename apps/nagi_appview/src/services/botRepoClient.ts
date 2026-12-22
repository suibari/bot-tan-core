/**
 * botたんの PDS（リポジトリ）へ書くための小さなクライアント。
 * お知らせのレコード（announcementRecords.ts）と絵文字の解説レコード（emojiExplanationPublisher.ts）が使う。
 * パスワードは NAGI_BOT_APP_PASSWORD。ログ・例外の文にパスワードとトークンを出さない。
 */

export class XrpcError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly error: string | undefined,
  ) {
    super(`${method}: ${status} ${error ?? ""}`.trim());
  }
}

/** XRPC を1回呼ぶ。RecordNotFound は undefined。それ以外の失敗は XrpcError。 */
export async function xrpc(
  pds: string,
  method: string,
  { query, body, token }: { query?: Record<string, string>; body?: object; token?: string } = {},
): Promise<any> {
  const response = await fetch(
    `${pds.replace(/\/$/, "")}/xrpc/${method}${query ? `?${new URLSearchParams(query)}` : ""}`,
    {
      method: body ? "POST" : "GET",
      headers: {
        ...(body && { "content-type": "application/json" }),
        ...(token && { authorization: `Bearer ${token}` }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    },
  );
  const data: any = await response.json().catch(() => ({}));
  if (response.ok) return data;
  if (data.error === "RecordNotFound") return undefined;
  throw new XrpcError(method, response.status, typeof data.error === "string" ? data.error : undefined);
}

/** DID ドキュメントから PDS の URL を引く（plc.directory か did:web）。 */
export async function findPds(did: string): Promise<string> {
  const response = await fetch(
    did.startsWith("did:web:")
      ? `https://${did.slice("did:web:".length)}/.well-known/did.json`
      : `https://plc.directory/${did}`,
    { signal: AbortSignal.timeout(30_000) },
  );
  if (!response.ok) throw new Error(`DID document を読めません（${response.status}）`);
  const { service }: any = await response.json();
  const endpoint = service?.find(({ id }: { id: string }) => id.endsWith("#atproto_pds"));
  if (!endpoint) throw new Error("PDS が見つかりません");
  return endpoint.serviceEndpoint;
}

export type RepoRecordRef = { uri: string; cid: string };
export type ListedRecord = { uri: string; cid: string; value: unknown };

/** 期限切れ・無効のトークンを示すエラー名。作り直して1回だけやり直す。 */
const AUTH_ERRORS = new Set(["ExpiredToken", "InvalidToken", "AuthenticationRequired"]);

/**
 * botたんのリポジトリへ書くクライアント。セッションはプロセスで使い回し、期限が切れたら作り直す
 * （書くたびに createSession しない。PDS のログイン回数の上限に当たらないため）。
 */
export class BotRepoClient {
  private pds: string | undefined;
  private token: string | undefined;

  constructor(
    private readonly options: {
      did: string;
      password: string;
      /** 試験用。既定は DID ドキュメントから引く。 */
      pds?: string;
    },
  ) {
    this.pds = options.pds;
  }

  get did(): string {
    return this.options.did;
  }

  private async endpoint(): Promise<string> {
    this.pds ??= await findPds(this.options.did);
    return this.pds;
  }

  private async login(): Promise<string> {
    const session = await xrpc(await this.endpoint(), "com.atproto.server.createSession", {
      body: { identifier: this.options.did, password: this.options.password },
    });
    this.token = session.accessJwt as string;
    return this.token;
  }

  private async authed(method: string, body: object): Promise<any> {
    const pds = await this.endpoint();
    const token = this.token ?? (await this.login());
    try {
      return await xrpc(pds, method, { body, token });
    } catch (error) {
      if (!(error instanceof XrpcError) || !(error.status === 401 || AUTH_ERRORS.has(error.error ?? ""))) throw error;
      this.token = undefined;
      return xrpc(pds, method, { body, token: await this.login() });
    }
  }

  async putRecord(collection: string, rkey: string, record: object): Promise<RepoRecordRef> {
    const written = await this.authed("com.atproto.repo.putRecord", {
      repo: this.options.did,
      collection,
      rkey,
      record,
      validate: false,
    });
    return { uri: written.uri, cid: written.cid };
  }

  /** 無いレコードを消しても成功として扱う（冪等）。 */
  async deleteRecord(collection: string, rkey: string): Promise<void> {
    await this.authed("com.atproto.repo.deleteRecord", { repo: this.options.did, collection, rkey });
  }

  /** collection の全件を読む（認証不要）。 */
  async listAllRecords(collection: string): Promise<ListedRecord[]> {
    const pds = await this.endpoint();
    const records: ListedRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await xrpc(pds, "com.atproto.repo.listRecords", {
        query: { repo: this.options.did, collection, limit: "100", ...(cursor ? { cursor } : {}) },
      });
      const items: ListedRecord[] = page?.records ?? [];
      records.push(...items);
      cursor = items.length && typeof page?.cursor === "string" ? page.cursor : undefined;
    } while (cursor);
    return records;
  }
}
