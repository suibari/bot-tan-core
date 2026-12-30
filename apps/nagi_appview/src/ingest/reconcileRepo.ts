import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import {
  db,
  isNagiRegistered,
  nagiCardGets,
  nagiRadioShares,
  nagiOmikujiDraws,
  nagiChannels,
  nagiEmojiComments,
  nagiEmojis,
  nagiNews,
  nagiPosts,
  nagiProfiles,
  nagiReactions,
} from "@bsky-affirmative-bot/database";
import {
  BLUEMOJI_ITEM,
  NAGI,
  TRILINES,
  isTrilinesDiarySharedToNagi,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, like } from "drizzle-orm";
import { STANDARD_DOCUMENT } from "./standardDocument.js";
import { config } from "../config.js";
import { resolvePdsUrl } from "../util/pds.js";
import { applyMutation } from "./applyMutation.js";
import { withDidLock } from "./didLock.js";
import {
  isNormalizedBluemojiFormats,
  validateRecord,
} from "./validateRecord.js";
import {
  isPermanentListFailure,
  isRepoMissing,
  XrpcError,
} from "./xrpcError.js";

type RepoRecord = {
  uri: string;
  cid: string;
  value: unknown;
};

type LocalRecord = {
  cid?: string;
  active: boolean;
  tombstoned?: boolean;
};

type ReconcileStats = {
  created: number;
  updated: number;
  deleted: number;
  unchanged: number;
  invalid: number;
  /** PDS が一覧を返せず照合を飛ばしたコレクション数。 */
  skipped: number;
};

export type BluemojiAudit = {
  remote: number;
  compliant: number;
  invalid: number;
  upsert: number;
  remove: number;
};

class RecordNotFound extends Error {}

const USER_COLLECTIONS = [
  NAGI.profile,
  NAGI.channel,
  BLUEMOJI_ITEM,
  NAGI.post,
  // 旧世代の「Nagi post + standard.site コピー」を先に post として確定し、
  // 同じ rkey の document を二重索引しない。
  STANDARD_DOCUMENT,
  // TriLinesAt の3行日記。投稿形へ射影して posts に載せる。
  TRILINES.diary,
  NAGI.reaction,
  NAGI.news,
  NAGI.cardGet,
  // ラジオの公開。クライアントは putRecord 直後に ensureRecord を呼ぶ。
  NAGI.radio,
  // 初凪のおみくじの控え。クライアントは createRecord 直後に ensureRecord を呼ぶ。
  NAGI.omikuji,
  // ゼンカツの提出。クライアントは createRecord 直後に ensureRecord を呼び、
  // Jetstream の到着を待たずに記録へ反映させる。
  NAGI.zenkatsu,
  // えもじずかんのコメント。クライアントは createRecord 直後に ensureRecord を呼ぶ。
  NAGI.emojiExplanationComment,
] as const;

// 日記は PDS に置かない（AppView にだけある）ので、照合の対象にしない。
// 絵文字の解説は botたんのリポジトリのものだけを取り込む（#385）。
const BOT_COLLECTIONS = [...USER_COLLECTIONS, NAGI.news, NAGI.emojiExplanation] as const;

export const isReconcilableCollection = (
  did: string,
  collection: string,
): boolean => {
  const allowed: readonly string[] =
    did === config.botDid ? BOT_COLLECTIONS : USER_COLLECTIONS;
  return allowed.includes(collection);
};

const recordKey = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);

async function xrpc<T>(
  pds: URL,
  method: string,
  params: URLSearchParams,
): Promise<T> {
  const url = new URL(`/xrpc/${method}`, pds);
  url.search = params.toString();
  const response = await safeFetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const body = ((await response.json().catch(() => null)) ?? {}) as {
      error?: unknown;
      message?: unknown;
    };
    const name = typeof body.error === "string" ? body.error : undefined;
    const detail = typeof body.message === "string" ? body.message : undefined;
    const error = new XrpcError(
      `${method} failed (${response.status}): ${[name, detail?.slice(0, 300)].filter(Boolean).join(": ") || "unknown error"}`,
      response.status,
      name,
      detail,
    );
    // repo ごと無いのを「レコードが無い」と取り違えると、凍結された人の行を削除してしまう。
    if (
      method === "com.atproto.repo.getRecord" &&
      !isRepoMissing(error) &&
      (response.status === 404 ||
        name === "RecordNotFound" ||
        /record not found/i.test(detail ?? ""))
    ) {
      throw new RecordNotFound();
    }
    throw error;
  }
  return response.json() as Promise<T>;
}

async function listRecords(
  pds: URL,
  did: string,
  collection: string,
): Promise<RepoRecord[]> {
  const records: RepoRecord[] = [];
  let cursor: string | undefined;
  do {
    const params = new URLSearchParams({
      repo: did,
      collection,
      limit: "100",
    });
    if (cursor) params.set("cursor", cursor);
    const page = await xrpc<{ records: RepoRecord[]; cursor?: string }>(
      pds,
      "com.atproto.repo.listRecords",
      params,
    );
    records.push(...page.records);
    cursor = page.cursor;
  } while (cursor);
  return records;
}

async function getRecord(
  pds: URL,
  did: string,
  collection: string,
  rkey: string,
): Promise<RepoRecord> {
  return xrpc<RepoRecord>(
    pds,
    "com.atproto.repo.getRecord",
    new URLSearchParams({ repo: did, collection, rkey }),
  );
}

async function localRecords(
  did: string,
  collection: string,
): Promise<Map<string, LocalRecord>> {
  if (collection === NAGI.profile) {
    const rows = await db
      .select({ did: nagiProfiles.did })
      .from(nagiProfiles)
      .where(eq(nagiProfiles.did, did));
    return new Map(
      rows.map(
        () => [`at://${did}/${NAGI.profile}/self`, { active: true }] as const,
      ),
    );
  }
  if (
    collection === NAGI.post ||
    collection === STANDARD_DOCUMENT ||
    collection === TRILINES.diary
  ) {
    const rows = await db
      .select({
        uri: nagiPosts.uri,
        cid: nagiPosts.cid,
        deletedAt: nagiPosts.deletedAt,
      })
      .from(nagiPosts)
      // こっそり投稿は PDS に正本が無い。ここへ混ぜると listRecords に出てこない行として
      // 毎回「PDS から消えた」と判定され、reconcile のたびに全部消える。
      .where(and(eq(nagiPosts.did, did), eq(nagiPosts.appviewOnly, false),
        like(nagiPosts.uri, `at://${did}/${collection}/%`)));
    return new Map(
      rows.map((row) => [
        row.uri,
        {
          cid: row.cid,
          active: row.deletedAt === null,
          tombstoned: row.deletedAt !== null,
        },
      ]),
    );
  }
  if (collection === NAGI.reaction) {
    const rows = await db
      .select({ uri: nagiReactions.uri, cid: nagiReactions.cid })
      .from(nagiReactions)
      // 公開 repo と突き合わせる。非公開 space のリアクション（at:space/）は公開 repo に無いので、
      // ここに含めると消してしまう。
      .where(and(eq(nagiReactions.did, did), like(nagiReactions.uri, "at://%")));
    return new Map(
      rows.map((row) => [row.uri, { cid: row.cid, active: true }]),
    );
  }
  if (collection === NAGI.emojiExplanationComment) {
    const rows = await db
      .select({ uri: nagiEmojiComments.uri, cid: nagiEmojiComments.cid })
      .from(nagiEmojiComments)
      .where(eq(nagiEmojiComments.did, did));
    return new Map(
      rows.map((row) => [row.uri, { cid: row.cid, active: true }]),
    );
  }
  if (collection === NAGI.channel) {
    const rows = await db
      .select({
        uri: nagiChannels.uri,
        cid: nagiChannels.cid,
        deletedAt: nagiChannels.deletedAt,
      })
      .from(nagiChannels)
      .where(eq(nagiChannels.did, did));
    return new Map(
      rows.map((row) => [
        row.uri,
        {
          cid: row.cid,
          active: row.deletedAt === null,
          tombstoned: row.deletedAt !== null,
        },
      ]),
    );
  }
  if (collection === BLUEMOJI_ITEM) {
    const rows = await db
      .select({
        uri: nagiEmojis.uri,
        cid: nagiEmojis.cid,
        formats: nagiEmojis.formats,
      })
      .from(nagiEmojis)
      .where(eq(nagiEmojis.did, did));
    return new Map(
      rows.map((row) => [
        row.uri,
        { cid: row.cid, active: isNormalizedBluemojiFormats(row.formats) },
      ]),
    );
  }
  if (collection === NAGI.emojiExplanation) {
    // 取り込んで出典として覚えているレコード。PDS から消えていれば照合で削除として流し、外す。
    const rows = await db
      .select({ uri: nagiEmojis.explanationRecordUri, cid: nagiEmojis.explanationRecordCid })
      .from(nagiEmojis)
      .where(like(nagiEmojis.explanationRecordUri, `at://${did}/${collection}/%`));
    return new Map(
      rows
        .filter((row): row is { uri: string; cid: string } => row.uri !== null && row.cid !== null)
        .map((row) => [row.uri, { cid: row.cid, active: true }]),
    );
  }
  if (collection === NAGI.news) {
    const rows = await db
      .select({
        uri: nagiNews.uri,
        cid: nagiNews.cid,
        deletedAt: nagiNews.deletedAt,
      })
      .from(nagiNews)
      .where(eq(nagiNews.did, did));
    return new Map(
      rows.map((row) => [
        row.uri,
        {
          cid: row.cid,
          active: row.deletedAt === null,
          tombstoned: row.deletedAt !== null,
        },
      ]),
    );
  }
  if (collection === NAGI.omikuji) {
    const rows = await db
      .select({ uri: nagiOmikujiDraws.recordUri, cid: nagiOmikujiDraws.recordCid })
      .from(nagiOmikujiDraws)
      .where(eq(nagiOmikujiDraws.did, did));
    return new Map(
      rows
        .filter((row): row is { uri: string; cid: string } => row.uri !== null && row.cid !== null)
        .map((row) => [row.uri, { cid: row.cid, active: true, tombstoned: false }]),
    );
  }
  if (collection === NAGI.radio) {
    const rows = await db
      .select({
        uri: nagiRadioShares.uri,
        cid: nagiRadioShares.cid,
        deletedAt: nagiRadioShares.deletedAt,
      })
      .from(nagiRadioShares)
      .where(eq(nagiRadioShares.did, did));
    return new Map(
      rows.map((row) => [
        row.uri,
        {
          cid: row.cid,
          active: row.deletedAt === null,
          tombstoned: row.deletedAt !== null,
        },
      ]),
    );
  }
  if (collection === NAGI.cardGet) {
    const rows = await db
      .select({
        uri: nagiCardGets.uri,
        cid: nagiCardGets.cid,
        deletedAt: nagiCardGets.deletedAt,
      })
      .from(nagiCardGets)
      .where(eq(nagiCardGets.did, did));
    return new Map(
      rows.map((row) => [
        row.uri,
        {
          cid: row.cid,
          active: row.deletedAt === null,
          tombstoned: row.deletedAt !== null,
        },
      ]),
    );
  }
  return new Map();
}

const eventFor = (
  did: string,
  collection: string,
  operation: "create" | "update" | "delete",
  record: RepoRecord | { uri: string },
) => ({
  did,
  time_us: Date.now() * 1_000,
  commit: {
    operation,
    collection,
    rkey: recordKey(record.uri),
    ...("cid" in record ? { cid: record.cid, record: record.value } : {}),
  },
});

async function applyCurrentRecord(
  pds: URL,
  did: string,
  collection: string,
  uri: string,
): Promise<"upserted" | "deleted"> {
  return withDidLock(did, async () => {
    try {
      const current = await getRecord(pds, did, collection, recordKey(uri));
      if (!validateRecord(collection, current.value)) {
        await applyMutation(eventFor(did, collection, "delete", { uri }));
        return "deleted";
      }
      await applyMutation(eventFor(did, collection, "update", current), {
        reconcile: true,
      });
      return "upserted";
    } catch (error) {
      if (!(error instanceof RecordNotFound)) throw error;
      await applyMutation(eventFor(did, collection, "delete", { uri }));
      return "deleted";
    }
  });
}

/**
 * PDS の現在状態に AppView を合わせる。書き込み直後にクライアントから叩かれる経路で、
 * firehose を待たずに反映するために使う。
 *
 * 作成・更新だけでなく削除も扱えるよう、PDS にレコードが無い場合は例外にせず
 * `absent` を返して削除を適用する。firehose が死んでいる間、Nagi クライアント発の
 * 操作がこの経路だけで完結できるようにするため。
 */
export type EnsureResult =
  | { status: "present"; record: RepoRecord }
  | { status: "absent" };

export async function ensurePdsRecord(
  did: string,
  collection: string,
  rkey: string,
): Promise<EnsureResult> {
  if (!isReconcilableCollection(did, collection)) {
    throw new Error("Unsupported collection");
  }
  const pds = await resolvePdsUrl(did);
  return withDidLock(did, async () => {
    let current: RepoRecord;
    try {
      current = await getRecord(pds, did, collection, rkey);
    } catch (error) {
      if (!(error instanceof RecordNotFound)) throw error;
      await applyMutation(
        eventFor(did, collection, "delete", {
          uri: `at://${did}/${collection}/${rkey}`,
        }),
        { emitPush: true },
      );
      return { status: "absent" };
    }
    // Nagi への公開に同意していない3行日記は、PDS にあっても Nagi では「無い」扱い。
    // applyMutation（trilinesCommit）が delete として流す。
    if (
      collection === TRILINES.diary &&
      !isTrilinesDiarySharedToNagi(current.value)
    ) {
      await applyMutation(eventFor(did, collection, "update", current), {
        emitPush: true,
      });
      return { status: "absent" };
    }
    if (!validateRecord(collection, current.value)) {
      throw new Error("Record failed validation");
    }
    await applyMutation(eventFor(did, collection, "update", current), {
      emitPush: true,
    });
    return { status: "present", record: current };
  });
}

/**
 * 利用登録の無い DID は PDS を見ずに、AppView に残っている行を削除として流すだけにする。
 * 取り込みは登録の無い DID の作成・更新を捨てるので、PDS と突き合わせても何も入らない。
 * 導入前に入った行（Nagi を使っていない人の記事など）と、退会後に取り残された行をここで外す。
 */
async function removeUnregisteredRepo(
  did: string,
  onlyCollection: string | undefined,
  startedAt: number,
  signal: AbortSignal | undefined,
): Promise<ReconcileStats> {
  const stats: ReconcileStats = {
    created: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    invalid: 0,
    skipped: 0,
  };
  const collections = onlyCollection
    ? USER_COLLECTIONS.filter((collection) => collection === onlyCollection)
    : USER_COLLECTIONS;
  for (const collection of collections) {
    signal?.throwIfAborted();
    const local = await localRecords(did, collection);
    for (const [uri, localRecord] of local) {
      if (localRecord.tombstoned) {
        stats.unchanged++;
        continue;
      }
      signal?.throwIfAborted();
      await withDidLock(did, () =>
        applyMutation(eventFor(did, collection, "delete", { uri })),
      );
      stats.deleted++;
    }
  }
  if (stats.deleted)
    console.log("[INFO][reconcile] Removed records of unregistered repository", {
      did,
      ...stats,
      durationMs: Date.now() - startedAt,
    });
  return stats;
}

/**
 * `signal` は停止時の中断用。レコード1件の反映（applyMutation）の切れ目でだけ確かめるので、
 * 中断しても行が半端に書かれることはない。残りは次の巡回が拾う。
 *
 * PDS に repo が無いときは、残りのコレクションを叩かず、行にも触らずに投げる（isRepoMissing）。
 * `onRepoAvailable` は、repo があると分かった時点（最初のコレクションの応答）で1回呼ぶ。
 */
export async function reconcileRepo(
  did: string,
  onlyCollection?: string,
  options: { signal?: AbortSignal; onRepoAvailable?: () => void } = {},
): Promise<ReconcileStats> {
  const { signal } = options;
  let onRepoAvailable = options.onRepoAvailable;
  const repoAvailable = () => {
    onRepoAvailable?.();
    onRepoAvailable = undefined;
  };
  const startedAt = Date.now();
  if (did !== config.botDid && !(await isNagiRegistered(did)))
    return removeUnregisteredRepo(did, onlyCollection, startedAt, signal);
  const pds = await resolvePdsUrl(did);
  const allowed = did === config.botDid ? BOT_COLLECTIONS : USER_COLLECTIONS;
  const collections = onlyCollection
    ? allowed.filter((collection) => collection === onlyCollection)
    : allowed;
  if (onlyCollection && collections.length === 0)
    throw new Error(
      `Collection is not reconcilable for ${did}: ${onlyCollection}`,
    );

  const stats: ReconcileStats = {
    created: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    invalid: 0,
    skipped: 0,
  };

  for (const collection of collections) {
    signal?.throwIfAborted();
    let remote: RepoRecord[];
    let local: Awaited<ReturnType<typeof localRecords>>;
    try {
      [remote, local] = await Promise.all([
        listRecords(pds, did, collection),
        localRecords(did, collection),
      ]);
      repoAvailable();
    } catch (error) {
      if (!isPermanentListFailure(error)) throw error;
      repoAvailable();
      stats.skipped++;
      console.warn("[WARN][reconcile] Skipping collection the PDS cannot list", {
        did,
        collection,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const remoteUris = new Set(remote.map((record) => record.uri));

    // listRecords が全ページ成功した後にだけ、欠落候補を個別確認する。
    // PDS にないローカル行を先に外すことで、意味重複の最新レコードが削除された場合も
    // この sweep 内で PDS に残る次のレコードへ復帰できるようにする。
    for (const [uri, localRecord] of local) {
      if (remoteUris.has(uri)) continue;
      // 投稿・チャンネル・ニュースの削除済み投影を毎回 deleted に数え直さない。
      if (localRecord.tombstoned) {
        stats.unchanged++;
        continue;
      }
      signal?.throwIfAborted();
      const result = await applyCurrentRecord(pds, did, collection, uri);
      if (result === "deleted") stats.deleted++;
      else stats.updated++;
    }

    for (const record of remote) {
      const localRecord = local.get(record.uri);
      if (!validateRecord(collection, record.value)) {
        stats.invalid++;
        // PDSに規格外レコードが残る限り、未投影のものを毎回 delete 扱いしない。
        if (localRecord) {
          signal?.throwIfAborted();
          const result = await applyCurrentRecord(
            pds,
            did,
            collection,
            record.uri,
          );
          if (result === "deleted") stats.deleted++;
          else stats.updated++;
        }
        continue;
      }
      if (localRecord?.active && localRecord.cid === record.cid) {
        stats.unchanged++;
        continue;
      }
      signal?.throwIfAborted();
      const result = await applyCurrentRecord(pds, did, collection, record.uri);
      if (result === "deleted") stats.deleted++;
      else if (local.has(record.uri)) stats.updated++;
      else stats.created++;
    }
  }

  console.log("[INFO][reconcile] Repository reconciled", {
    did,
    collections,
    ...stats,
    durationMs: Date.now() - startedAt,
  });
  return stats;
}

/** 本番適用前に、Bluemoji 派生DBへ加わる変更数だけを読み取りで確認する。 */
export async function auditBluemojiRepo(did: string): Promise<BluemojiAudit> {
  const pds = await resolvePdsUrl(did);
  const [remote, local] = await Promise.all([
    listRecords(pds, did, BLUEMOJI_ITEM),
    localRecords(did, BLUEMOJI_ITEM),
  ]);
  const remoteUris = new Set(remote.map((record) => record.uri));
  let compliant = 0;
  let invalid = 0;
  let upsert = 0;
  let invalidLocal = 0;
  for (const record of remote) {
    if (!validateRecord(BLUEMOJI_ITEM, record.value)) {
      invalid++;
      if (local.has(record.uri)) invalidLocal++;
      continue;
    }
    compliant++;
    const current = local.get(record.uri);
    if (!current?.active || current.cid !== record.cid) upsert++;
  }
  return {
    remote: remote.length,
    compliant,
    invalid,
    upsert,
    remove:
      [...local.keys()].filter((uri) => !remoteUris.has(uri)).length +
      invalidLocal,
  };
}
