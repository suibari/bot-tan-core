/**
 * サブスクライバーを手動で登録する。
 *
 *   pnpm subscriber:add <did-or-handle>
 *   npm run subscriber:add -- <did-or-handle>
 *
 * 引数は DID（did:plc / did:web）か Bluesky のハンドル（先頭の @ は付いていてよい）。
 * ハンドルは com.atproto.identity.resolveHandle で DID に解決する。
 *
 * discord_id は NULL、status は 'active' で入れる。後で本人が Discord の登録チャンネルに
 * 投稿すると discord_id だけが紐付き、status はそのまま残る（apps/discord_bot）。
 * 同じ DID の行が既にあれば何も書き換えず、いまの status / discord_id を表示して終える。
 *
 * 接続先は .env の DATABASE_URL。起動時に「Connecting to Postgres: ...」で表示される。
 */
import { pathToFileURL } from "node:url";
import { fetchPlcDocument } from "../packages/shared-configs/src/config/plcDirectory.js";
import type { SubscriberRegistration } from "../packages/database/src/subscriberRegistration.js";

/** discord_bot と同じ解決先。bsky.social の PDS は他の PDS のハンドルも解決できる。 */
export const RESOLVE_HANDLE_SERVICE = "https://bsky.social";

const HANDLE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const DID_PLC = /^did:plc:[a-z2-7]{24}$/;
const DID_WEB = /^did:web:[a-z0-9.-]+(%3a[0-9]+)?$/i;

export type SubscriberTarget =
  | { kind: "did"; did: string }
  | { kind: "handle"; handle: string };

export interface SubscriberIdentity {
  did: string;
  /** 解決できなかったときは null。DID 指定のときは DID ドキュメントの alsoKnownAs から取る。 */
  handle: string | null;
}

export function parseSubscriberTarget(input: string | undefined): SubscriberTarget {
  const value = (input ?? "").trim().replace(/^@/, "");
  if (!value) throw new Error("Usage: pnpm subscriber:add <did-or-handle>");
  if (value.startsWith("did:")) {
    if (DID_PLC.test(value) || DID_WEB.test(value)) return { kind: "did", did: value };
    throw new Error(`Invalid DID: ${value}`);
  }
  const handle = value.toLowerCase();
  if (!HANDLE.test(handle)) throw new Error(`Invalid handle: ${value}`);
  return { kind: "handle", handle };
}

/** did:web の DID ドキュメントの URL（パス付きの did:web は受け付けない）。 */
export function didWebDocumentUrl(did: string): string {
  if (!DID_WEB.test(did)) throw new Error(`${did} is not a did:web`);
  return `https://${decodeURIComponent(did.slice("did:web:".length))}/.well-known/did.json`;
}

export interface IdentityFetchers {
  /** XRPC / did:web の取得。 */
  fetch: (url: string) => Promise<Response>;
  /** did:plc の DID ドキュメントの取得。 */
  fetchPlc: (did: string) => Promise<Response>;
}

const defaultFetchers: IdentityFetchers = {
  fetch: (url) => fetch(url, { signal: AbortSignal.timeout(10_000) }),
  fetchPlc: (did) => fetchPlcDocument(did),
};

async function readJson(response: Response, what: string): Promise<any> {
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`${what} failed: HTTP ${response.status} ${body.slice(0, 200)}`.trim());
  }
  return response.json();
}

function handleFromDidDocument(doc: any): string | null {
  const aka: unknown = Array.isArray(doc?.alsoKnownAs)
    ? doc.alsoKnownAs.find((value: unknown) => typeof value === "string" && value.startsWith("at://"))
    : undefined;
  return typeof aka === "string" ? aka.slice("at://".length) : null;
}

/**
 * ハンドルは DID に解決し、DID はそのアカウントが実在することを DID ドキュメントで確かめる。
 * 打ち間違えた DID をそのまま登録しないため、DID ドキュメントが取れなければ失敗にする。
 */
export async function resolveSubscriberIdentity(
  target: SubscriberTarget,
  fetchers: IdentityFetchers = defaultFetchers,
): Promise<SubscriberIdentity> {
  if (target.kind === "handle") {
    const url = new URL("/xrpc/com.atproto.identity.resolveHandle", RESOLVE_HANDLE_SERVICE);
    url.searchParams.set("handle", target.handle);
    const data = await readJson(await fetchers.fetch(url.href), `resolveHandle(${target.handle})`);
    const did = typeof data?.did === "string" ? data.did : "";
    if (!DID_PLC.test(did) && !DID_WEB.test(did)) {
      throw new Error(`resolveHandle(${target.handle}) returned an unexpected DID: ${did || "(none)"}`);
    }
    return { did, handle: target.handle };
  }

  const { did } = target;
  const response = DID_PLC.test(did)
    ? await fetchers.fetchPlc(did)
    : await fetchers.fetch(didWebDocumentUrl(did));
  const doc = await readJson(response, `DID document for ${did}`);
  if (doc?.id !== did) throw new Error(`DID document id mismatch: expected ${did}, got ${doc?.id}`);
  return { did, handle: handleFromDidDocument(doc) };
}

export function formatRegistration(identity: SubscriberIdentity, result: SubscriberRegistration): string[] {
  const { subscriber } = result;
  return [
    result.created
      ? "Registered a new subscriber."
      : "Subscriber already exists. Nothing was changed.",
    `  did:        ${subscriber.did}`,
    `  handle:     ${identity.handle ? `@${identity.handle}` : "(unknown)"}`,
    `  status:     ${subscriber.status}`,
    `  discord_id: ${subscriber.discordId ?? "(none)"}`,
  ];
}

async function main() {
  const target = parseSubscriberTarget(process.argv.slice(2).find((arg) => arg !== "--"));
  const identity = await resolveSubscriberIdentity(target);
  if (target.kind === "handle") console.log(`Resolved @${target.handle} -> ${identity.did}`);

  // DB 接続は引数と解決が通ってから開く（使い方の誤りで DB に触らない）。
  const database = await import("../packages/database/src/subscriberRegistration.js");
  const { client } = await import("../packages/database/src/db.js");
  try {
    const result = await database.registerSubscriberIfAbsent(identity.did);
    for (const line of formatRegistration(identity, result)) console.log(line);
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`[ERROR][SUBSCRIBER] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
