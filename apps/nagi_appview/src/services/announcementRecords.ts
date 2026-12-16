import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import {
  announcementRecord,
  announcementSubject,
  type Announcement,
} from "./announcementCatalog.js";

async function call(
  pds: string,
  method: string,
  { query, body, token }: { query?: Record<string, string>; body?: object; token?: string } = {},
): Promise<any> {
  const response = await fetch(
    `${pds}/xrpc/${method}${query ? `?${new URLSearchParams(query)}` : ""}`,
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
  throw new Error(`${method}: ${response.status} ${data.error ?? ""}`);
}

async function findPds(did: string): Promise<string> {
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

/**
 * リアクション対象のレコードのうち、まだ無いものを botたんの PDS に置く（クライアント仕様 UI-21）。
 * デプロイのたびに走る。あるレコードには触れず、全部あればログインもしない。
 * 置いた id を返す。
 */
export async function placeAnnouncementRecords(
  items: readonly Announcement[],
  { botDid, password, now = Date.now() }: { botDid: string; password?: string; now?: number },
): Promise<string[]> {
  const targets = items.filter((item) => !item.withdrawn && now < Date.parse(item.expiresAt));
  const placed: string[] = [];
  if (!targets.length) return placed;
  const pds = await findPds(botDid);
  let token: string | undefined;
  for (const item of targets) {
    const target = { repo: botDid, collection: NAGI.announcement, rkey: item.id };
    let record = await call(pds, "com.atproto.repo.getRecord", { query: target });
    if (!record) {
      if (!password) throw new Error("NAGI_BOT_APP_PASSWORD がありません");
      token ??= (
        await call(pds, "com.atproto.server.createSession", {
          body: { identifier: botDid, password },
        })
      ).accessJwt as string;
      record = await call(pds, "com.atproto.repo.putRecord", {
        token,
        body: { ...target, record: announcementRecord(item), validate: false, swapRecord: null },
      });
      placed.push(item.id);
    }
    if (record?.cid !== (await announcementSubject(item, botDid)).cid)
      throw new Error(`${item.id}: PDS のレコードが、配信している参照と違います`);
  }
  return placed;
}
