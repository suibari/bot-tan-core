import { db, nagiActors, nagiRegistrations } from "@bsky-affirmative-bot/database";
import type { AccountInactiveStatus } from "@bsky-affirmative-bot/nagi-lexicon";
import { safeFetch } from "@bsky-affirmative-bot/shared-configs/ssrf";
import { and, eq, ne } from "drizzle-orm";
import { config } from "../config.js";
import { deleteAccountData } from "../services/deleteAccountData.js";
import { resolveAccountHost, type AccountHost } from "../util/pds.js";

/**
 * アカウントの削除・停止・凍結を AppView に反映する（#330）。
 *
 * 判断の正本は、いま DID ドキュメントが指している PDS の `com.atproto.sync.getRepoStatus`。
 * Jetstream の `#account` イベントはきっかけに使うだけで、中身は信じない。
 *
 * - PDS を移した人の旧 PDS は deactivated や deleted を出す。今の PDS に聞けば取り違えない。
 * - リレー（Bluesky）だけが止めた凍結は PDS の状態に出ないので、Nagi では隠さない（オーナー決定）。
 *
 * 反映のしかた（2026-12-18 オーナー決定）:
 * - deleted：裏が取れたら即座に退会と同じ削除（deleteAccountData）。猶予は置かない。
 * - deactivated / takendown / suspended：消さずに `nagi.actors.status` を変えて表示を止める。
 * - botたんは対象外（リレーでの凍結で Nagi 全体が止まるのを避ける）。
 */

/** 表示を止める状態。`nagi.actors.status` にこのまま入る。 */
export const INACTIVE_ACCOUNT_STATUSES = [
  "deactivated",
  "takendown",
  "suspended",
] as const satisfies readonly AccountInactiveStatus[];

const isInactiveStatus = (value: unknown): value is AccountInactiveStatus =>
  (INACTIVE_ACCOUNT_STATUSES as readonly unknown[]).includes(value);

export type AccountState =
  | { kind: "active"; pds: URL }
  | { kind: "inactive"; status: AccountInactiveStatus; pds: URL }
  /** 戻らないことが確かめられた。データを消してよい。 */
  | { kind: "deleted"; reason: string }
  /** 確かめられなかった。何も変えない（次の確認に任せる）。 */
  | { kind: "unknown"; reason: string };

/** getRepoStatus のエラー名のうち、状態を表すもの。古い PDS はエラーで返すことがある。 */
const ERROR_STATES: Record<string, AccountInactiveStatus | "deleted"> = {
  RepoNotFound: "deleted",
  RepoDeactivated: "deactivated",
  RepoTakendown: "takendown",
  RepoSuspended: "suspended",
};

/**
 * getRepoStatus の応答を状態へ読み替える。
 *
 * 「削除」は、PDS が明示的に `status: deleted` か `RepoNotFound` を返したときだけ。
 * 404 の HTML や 5xx・未知の状態（desynchronized・throttled など）は unknown に倒す。
 */
export function classifyRepoStatus(
  pds: URL,
  httpStatus: number,
  body: unknown,
): AccountState {
  const value = (body ?? {}) as {
    active?: unknown;
    status?: unknown;
    error?: unknown;
  };
  if (httpStatus >= 200 && httpStatus < 300) {
    if (value.active === true) return { kind: "active", pds };
    if (value.status === "deleted")
      return { kind: "deleted", reason: "getRepoStatus: deleted" };
    if (isInactiveStatus(value.status))
      return { kind: "inactive", status: value.status, pds };
    return {
      kind: "unknown",
      reason: `getRepoStatus: inactive with status ${String(value.status)}`,
    };
  }
  const state =
    typeof value.error === "string" ? ERROR_STATES[value.error] : undefined;
  if (state === "deleted")
    return { kind: "deleted", reason: `getRepoStatus: ${value.error}` };
  if (state) return { kind: "inactive", status: state, pds };
  return {
    kind: "unknown",
    reason: `getRepoStatus: HTTP ${httpStatus} ${String(value.error ?? "")}`.trim(),
  };
}

const REPO_STATUS_TIMEOUT_MS = 10_000;

export async function fetchRepoStatus(
  pds: URL,
  did: string,
  fetchImpl: typeof safeFetch = safeFetch,
): Promise<AccountState> {
  const url = new URL("/xrpc/com.atproto.sync.getRepoStatus", pds);
  url.searchParams.set("did", did);
  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(REPO_STATUS_TIMEOUT_MS),
    });
    const body = await response.json().catch(() => ({}));
    return classifyRepoStatus(pds, response.status, body);
  } catch (error) {
    return {
      kind: "unknown",
      reason: `getRepoStatus: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export type AccountStatusDeps = {
  resolveHost: (did: string) => Promise<AccountHost>;
  fetchRepoStatus: (pds: URL, did: string) => Promise<AccountState>;
};

const defaultCheckDeps: AccountStatusDeps = {
  resolveHost: resolveAccountHost,
  fetchRepoStatus: (pds, did) => fetchRepoStatus(pds, did),
};

/** いまの DID ドキュメントが指す PDS で、アカウントの状態を確かめる。 */
export async function checkAccountStatus(
  did: string,
  deps: AccountStatusDeps = defaultCheckDeps,
): Promise<AccountState> {
  const host = await deps.resolveHost(did);
  if (host.kind === "gone") return { kind: "deleted", reason: host.reason };
  if (host.kind === "unknown")
    return { kind: "unknown", reason: `did: ${host.reason}` };
  return deps.fetchRepoStatus(host.pds, did);
}

export type AccountStateOutcome = "deleted" | "inactive" | "active" | "skipped";

const pdsUrlText = (pds: URL) => pds.href.replace(/\/$/, "");

/**
 * 確かめた状態を AppView に反映する。
 *
 * 呼び出し側で withDidLock を握らないこと。削除（deleteAccountData）が同じ鍵を取り直すので、
 * プロセス内の列で自分を待って止まる。
 */
export async function applyAccountState(
  did: string,
  state: AccountState,
  deps: { deleteAccountData: (did: string) => Promise<unknown> } = {
    deleteAccountData,
  },
): Promise<AccountStateOutcome> {
  if (did === config.botDid) return "skipped";
  switch (state.kind) {
    case "deleted":
      await deps.deleteAccountData(did);
      console.log("[INFO][ACCOUNT_STATUS] Removed data of a deleted account", {
        did,
        reason: state.reason,
      });
      return "deleted";
    case "inactive": {
      // actors の行がまだ無い人でも状態は残す。handle は解決ワーカーがすぐ埋め直せるよう、
      // resolved_at を古くしておく。
      const changed = await db
        .insert(nagiActors)
        .values({
          did,
          handle: did,
          pdsUrl: pdsUrlText(state.pds),
          status: state.status,
          resolvedAt: new Date(0),
        })
        .onConflictDoUpdate({
          target: nagiActors.did,
          set: { status: state.status },
          setWhere: ne(nagiActors.status, state.status),
        })
        .returning({ did: nagiActors.did });
      if (changed.length)
        console.log("[INFO][ACCOUNT_STATUS] Hid an inactive account", {
          did,
          status: state.status,
        });
      return "inactive";
    }
    case "active": {
      const changed = await db
        .update(nagiActors)
        .set({ status: "active" })
        .where(and(eq(nagiActors.did, did), ne(nagiActors.status, "active")))
        .returning({ did: nagiActors.did });
      if (changed.length)
        console.log("[INFO][ACCOUNT_STATUS] Account is active again", { did });
      return "active";
    }
    case "unknown":
      console.warn("[WARN][ACCOUNT_STATUS] Could not confirm account status", {
        did,
        reason: state.reason,
      });
      return "skipped";
  }
}

/** 確かめて反映する。botたんは PDS にも問い合わせない。 */
export async function syncAccountStatus(
  did: string,
  deps: AccountStatusDeps = defaultCheckDeps,
): Promise<AccountStateOutcome> {
  if (did === config.botDid) return "skipped";
  return applyAccountState(did, await checkAccountStatus(did, deps));
}

async function loadRegisteredDids(): Promise<Set<string>> {
  const rows = await db
    .select({ did: nagiRegistrations.did })
    .from(nagiRegistrations);
  return new Set(rows.map((row) => row.did));
}

/**
 * `#account` イベントのうち、扱う DID（Nagi の利用者）だけを通す判定。
 *
 * `#account` は wantedCollections で絞れず、ネットワーク全体から届く。1件ずつ DB を引くと
 * 取り込みの列を詰まらせるので、登録者の集合をメモリに置いて間隔ごとに読み直す。
 * 読み直しに失敗したら前の集合のまま進める（取りこぼしは定期の確認が拾う）。
 */
export function createAccountEventFilter({
  load = loadRegisteredDids,
  ttlMs = 60_000,
  now = Date.now,
}: {
  load?: () => Promise<Set<string>>;
  ttlMs?: number;
  now?: () => number;
} = {}) {
  let dids = new Set<string>();
  let loadedAt = Number.NEGATIVE_INFINITY;
  let loading: Promise<void> | undefined;
  const refresh = () =>
    (loading ??= load()
      .then((next) => {
        dids = next;
      })
      .catch((error) => {
        console.error(
          "[ERROR][ACCOUNT_STATUS] Failed to load registered DIDs:",
          error,
        );
      })
      .finally(() => {
        loadedAt = now();
        loading = undefined;
      }));
  return async (did: unknown): Promise<boolean> => {
    if (typeof did !== "string" || did === config.botDid) return false;
    if (now() - loadedAt >= ttlMs) await refresh();
    return dids.has(did);
  };
}

/** Jetstream の `#account` イベントか。 */
export const isAccountEvent = (evt: unknown): boolean =>
  (evt as { kind?: unknown } | null)?.kind === "account";
