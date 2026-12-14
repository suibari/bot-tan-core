import {
  db,
  nagiListSpaces,
  nagiPosts,
  nagiPrivateListMembers,
  nagiReactions,
} from "@bsky-affirmative-bot/database";
import {
  NAGI,
  nagiListRecordUri,
  nagiListSpaceUri,
  parseNagiListRecordUri,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { lexToJson } from "@atproto/lex-json";
import type { VerifiedRecord } from "@atproto/space";
import { and, eq, like } from "drizzle-orm";
import { applyMutation } from "../ingest/applyMutation.js";
import { withDidLock } from "../ingest/didLock.js";
import { ApiError } from "../middleware/errors.js";
import {
  authorizeSync,
  fetchRepo,
  listWriters,
  resolveSpaceTarget,
  SpaceRequestError,
} from "./spaceClient.js";

/**
 * リスト限定投稿の space の取り込み（API-27）。
 *
 * space は持ち主1人に1つの memberspace。持ち主の投稿と、メンバーの返信・リアクションが
 * 書き手それぞれの repo に入る。credential は持ち主の PDS が発行し、メンバーの delegation token
 * からでも取れる。取り込みは書いた直後とスレッドを開いたときの受け渡しだけで行い、
 * credential は持ち回らない（通知の登録もしない）。
 *
 * - 読む repo は listWriters が返す現在の書き手だけ。メンバー以外も自分の repo に書けてしまうため。
 * - 外されたメンバー（repoRemoved）は新しく取り込まず、取り込み済みの行は残す（残ったメンバーには
 *   見え続ける。外された本人には API-28 の絞り込みで見えない）。
 * - 画像は未対応。/api/blob は公開でキャッシュされるので、認可付きの配信口を別に作る必要がある。
 */

const MAX_DELEGATION_TOKEN_LENGTH = 8192;
const COLLECTIONS = [NAGI.post, NAGI.reaction] as const;

type ListRecord = {
  writer: string;
  collection: (typeof COLLECTIONS)[number];
  rkey: string;
  cid: string;
  value: Record<string, unknown>;
};

const describe = (error: unknown) =>
  error instanceof SpaceRequestError ? error.message : String(error);

/** 取り込み済みの行（URI → cid）。書き手ごとの差分を取るため。 */
async function existingRows(spaceUri: string): Promise<Map<string, string>> {
  const prefix = `${spaceUri}/%`;
  const [posts, reactions] = await Promise.all([
    db
      .select({ uri: nagiPosts.uri, cid: nagiPosts.cid })
      .from(nagiPosts)
      .where(and(eq(nagiPosts.listOnly, true), like(nagiPosts.uri, prefix))),
    db
      .select({ uri: nagiReactions.uri, cid: nagiReactions.cid })
      .from(nagiReactions)
      .where(like(nagiReactions.uri, prefix)),
  ]);
  return new Map([...posts, ...reactions].map((row) => [row.uri, row.cid]));
}

const event = (
  record: Pick<ListRecord, "writer" | "collection" | "rkey"> & Partial<ListRecord>,
  operation: "update" | "delete",
) => ({
  did: record.writer,
  time_us: Date.now() * 1_000,
  commit: {
    operation,
    collection: record.collection,
    rkey: record.rkey,
    ...(operation === "update" ? { cid: record.cid, record: record.value } : {}),
  },
});

function toListRecords(writer: string, records: VerifiedRecord[]): ListRecord[] {
  return records.flatMap((record) => {
    const collection = COLLECTIONS.find((c) => c === record.collection);
    if (!collection) return [];
    // STAR の値は CID や blob が lex のオブジェクトなので、JSON の形へそろえてから渡す。
    const value = lexToJson(record.record as never) as Record<string, unknown>;
    if (!value || typeof value !== "object" || value.$type !== collection) return [];
    return [{ writer, collection, rkey: record.rkey, cid: String(record.cid), value }];
  });
}

/** ルート（持ち主の投稿）→ 返信 → リアクションの順に流す。返信の検証がルートの行を見るため。 */
const applyOrder = (record: ListRecord, ownerDid: string) =>
  record.collection === NAGI.reaction ? 2 : record.writer === ownerDid && !record.value.reply ? 0 : 1;

async function canRequest(ownerDid: string, callerDid: string) {
  if (callerDid === ownerDid) return true;
  const [row] = await db
    .select({ memberDid: nagiPrivateListMembers.memberDid })
    .from(nagiPrivateListMembers)
    .where(
      and(
        eq(nagiPrivateListMembers.ownerDid, ownerDid),
        eq(nagiPrivateListMembers.memberDid, callerDid),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export type ListSyncOutcome = "synced" | "failed";

export async function syncListSpace(
  callerDid: string,
  space: unknown,
  delegationToken: unknown,
): Promise<{ outcome: ListSyncOutcome; syncedAt?: string }> {
  if (
    typeof delegationToken !== "string" ||
    !delegationToken ||
    delegationToken.length > MAX_DELEGATION_TOKEN_LENGTH
  )
    throw new ApiError(400, "invalid_request", "delegationToken is required");
  const ownerDid = typeof space === "string" ? spaceOwner(space) : undefined;
  if (!ownerDid) throw new ApiError(400, "invalid_request", "space must be a list space");
  // 読めない人には、space があるかどうかも分からないようにする（API-28）。
  if (!(await canRequest(ownerDid, callerDid)))
    throw new ApiError(400, "space_authorization_failed", "Space could not be authorized");
  const spaceUri = nagiListSpaceUri(ownerDid);
  return withDidLock(`list-space:${ownerDid}`, () =>
    syncLocked(ownerDid, spaceUri, callerDid, delegationToken),
  );
}

/** space の URI から持ち主を取る。リスト space そのものの URI だけを受け付ける。 */
function spaceOwner(space: string): string | undefined {
  const owner = space.split("/")[1];
  return owner && space === nagiListSpaceUri(owner) ? owner : undefined;
}

async function syncLocked(
  ownerDid: string,
  spaceUri: string,
  callerDid: string,
  delegationToken: string,
): Promise<{ outcome: ListSyncOutcome; syncedAt?: string }> {
  let credential: string;
  let ownerTarget;
  try {
    ownerTarget = await resolveSpaceTarget(ownerDid, spaceUri);
    ({ credential } = await authorizeSync(ownerTarget, delegationToken, undefined, callerDid));
  } catch (error) {
    if (error instanceof SpaceRequestError)
      throw new ApiError(
        error.retryable ? 502 : 400,
        error.retryable ? "upstream_unavailable" : "space_authorization_failed",
        error.message,
      );
    throw error;
  }
  const errors: string[] = [];
  let skipped = 0;
  try {
    const writers = await listWriters(ownerTarget, credential);
    const active = new Set(writers.filter((w) => !w.removed).map((w) => w.repo));
    active.add(ownerDid);
    const existing = await existingRows(spaceUri);
    const fetched: ListRecord[] = [];
    const fetchedWriters = new Set<string>();
    for (const writer of active) {
      try {
        const target = await resolveSpaceTarget(writer, spaceUri);
        const { records } = await fetchRepo(target, credential);
        const list = toListRecords(writer, records);
        skipped += records.length - list.length;
        fetched.push(...list);
        fetchedWriters.add(writer);
      } catch (error) {
        // 1人の PDS が落ちていても、ほかの人の分は取り込む。この人の行は消さずに残す。
        errors.push(`${writer}: ${describe(error)}`);
      }
    }
    const wanted = new Map(
      fetched.map((record) => [
        nagiListRecordUri(ownerDid, record.writer, record.collection, record.rkey),
        record,
      ]),
    );
    for (const uri of existing.keys()) {
      if (wanted.has(uri)) continue;
      const parsed = parseNagiListRecordUri(uri);
      if (!parsed || !fetchedWriters.has(parsed.writerDid)) continue;
      const collection = COLLECTIONS.find((c) => c === parsed.collection);
      if (!collection) continue;
      await withDidLock(parsed.writerDid, () =>
        applyMutation(
          event({ writer: parsed.writerDid, collection, rkey: parsed.rkey }, "delete"),
          { spaceRecordUri: uri, listOwnerDid: ownerDid },
        ),
      );
    }
    const ordered = [...wanted].sort(
      ([, a], [, b]) => applyOrder(a, ownerDid) - applyOrder(b, ownerDid),
    );
    for (const [uri, record] of ordered) {
      if (existing.get(uri) === record.cid) continue;
      await withDidLock(record.writer, () =>
        applyMutation(event(record, "update"), {
          spaceRecordUri: uri,
          listOwnerDid: ownerDid,
          emitPush: true,
        }),
      );
    }
  } catch (error) {
    errors.push(describe(error));
    console.error(`[ERROR][LIST_SPACE] sync failed for ${ownerDid}:`, describe(error));
  }
  const failed = errors.length > 0;
  const now = new Date();
  await db
    .insert(nagiListSpaces)
    .values({
      ownerDid,
      spaceUri,
      syncedAt: failed ? null : now,
      lastError: failed ? errors.join("; ").slice(0, 500) : null,
      skippedRecords: skipped,
    })
    .onConflictDoUpdate({
      target: nagiListSpaces.ownerDid,
      set: {
        ...(failed ? {} : { syncedAt: now }),
        lastError: failed ? errors.join("; ").slice(0, 500) : null,
        skippedRecords: skipped,
      },
    });
  return failed ? { outcome: "failed" } : { outcome: "synced", syncedAt: now.toISOString() };
}
