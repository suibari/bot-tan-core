import { db, nagiPrivateSpaces } from "@bsky-affirmative-bot/database";
import type {
  CompletePrivateSpaceMigrationView,
  PrivateSpaceStatusView,
} from "@bsky-affirmative-bot/nagi-lexicon";
import type { VerifiedRecord } from "@atproto/space";
import { and, eq, isNotNull } from "drizzle-orm";
import { config } from "../config.js";
import { withPrivateSpaceLock } from "../ingest/didLock.js";
import { ApiError } from "../middleware/errors.js";
import { applySpaceSnapshot } from "./apply.js";
import { lexToJson } from "@atproto/lex-json";
import { diffSnapshots, isSameSnapshot } from "./compare.js";
import { loadPrivateStorage, settingsInSpace, storageMode, type StorageRow } from "./guard.js";
import {
  InvalidPrivateRecord,
  isPrivateSettingsRecord,
  parsePrivateSpaceRecord,
  toPrivateSettingsRecords,
  toPrivateSpaceRecords,
  type ParsedPrivateRecord,
} from "./records.js";
import { applySpaceSettings } from "./settings.js";
import { applySpaceReactions, type SpaceReaction } from "./reactions.js";
import { forgetSpaceSession, getSpaceSession, setSpaceSession } from "./sessions.js";
import {
  authorizeSync,
  fetchLatestCommit,
  fetchRepo,
  isSpaceDeleted,
  resolveSpaceTarget,
  SpaceRequestError,
  type SpaceNotify,
} from "./spaceClient.js";
import { loadPrivateRows, loadSettingsRows, SETTINGS_IN_APPVIEW, statusView } from "./storage.js";

/**
 * 本人の space から AppView のコピーへの取り込み。docs/atproto-spaces-migration.md 3.3 / 3.4。
 *
 * - credential は本人の delegation token と引き換えにしか取れない。クライアントが開いたとき・
 *   書いたときに syncPrivateSpace で受け渡してもらい、その場で取り込む（即時起動の口）。
 * - 通知（notifySpaceUpdate）はデータを持たない「取り込みのきっかけ」。credential があれば
 *   すぐ取り込み、切れていれば dirty にして次の受け渡しを待つ。
 * - 定期ワーカーは、通知の取り込みが失敗したときの回収だけを担う。
 */

const MAX_DELEGATION_TOKEN_LENGTH = 8192;

const parseContext = (did: string) => ({ ownerDid: did, botDid: config.botDid });

/** 通知の受け口。公開 URL が https のときだけ登録する（space host は http の宛先を呼ばない）。 */
function notifyFor(row: StorageRow): SpaceNotify | undefined {
  const endpoint = config.publicUrl;
  if (!endpoint.startsWith("https://") && !config.privateSpaceAllowInsecure) return undefined;
  return { endpoint, token: row.notifyToken };
}

/**
 * space のレコードを、移行で移したデータ（parsed）とリアクション（reactions）に分ける。
 * リアクションは AppView のテーブルから書き出したものではないので、移行の照合には含めない。
 */
function parseAll(did: string, records: VerifiedRecord[]) {
  const parsed: ParsedPrivateRecord[] = [];
  const reactions: SpaceReaction[] = [];
  let skipped = 0;
  for (const record of records) {
    try {
      // STAR から読んだ値は CID や blob が lex のオブジェクトになっている。JSON の形
      // （{ $link } など）へそろえてから検証し、そのまま DB の jsonb に入れられるようにする。
      const value = lexToJson(record.record as never);
      const result = parsePrivateSpaceRecord(record.collection, record.rkey, value, parseContext(did));
      if (result.kind === "reaction")
        reactions.push({ rkey: result.rkey, cid: String(record.cid), value: result.value });
      else parsed.push(result);
    } catch (error) {
      if (!(error instanceof InvalidPrivateRecord)) throw error;
      skipped++;
      console.warn(`[PRIVATE_SPACE] skipped record of ${did}: ${error.message}`);
    }
  }
  return { parsed, reactions, skipped };
}

const describe = (error: unknown) =>
  error instanceof SpaceRequestError ? error.message : String(error);

async function recordError(did: string, error: unknown) {
  await db
    .update(nagiPrivateSpaces)
    .set({ lastError: describe(error).slice(0, 500) })
    .where(eq(nagiPrivateSpaces.did, did));
}

/** 本人から受け取った delegation token を credential に換え、メモリに持つ。 */
async function handOff(did: string, delegationToken: unknown): Promise<void> {
  if (
    typeof delegationToken !== "string" ||
    !delegationToken ||
    delegationToken.length > MAX_DELEGATION_TOKEN_LENGTH
  )
    throw new ApiError(400, "invalid_request", "delegationToken is required");
  const row = await loadPrivateStorage(did);
  // Nagi に戻した人（行が残っていて保存先が appview）も受け付ける。space に書いたリアクションを
  // 取り消したときに取り込ませるため（API-13）。一度も移行していない人には space が無い。
  if (!row) throw new ApiError(409, "not_migrating", "Private data is not stored in your PDS");
  try {
    const target = await resolveSpaceTarget(did, row.spaceUri);
    const credential = await authorizeSync(target, delegationToken, notifyFor(row));
    setSpaceSession(did, { target, ...credential });
  } catch (error) {
    await recordError(did, error);
    if (error instanceof SpaceRequestError)
      throw new ApiError(
        error.retryable ? 502 : 400,
        error.retryable ? "upstream_unavailable" : "space_authorization_failed",
        error.message,
      );
    throw error;
  }
}

export type SyncOutcome = "synced" | "unchanged" | "no_credential" | "not_space" | "failed";

/**
 * 保存先が space なら全部を、Nagi に戻した人（appview）ならリアクションだけを取り込む。
 * 戻した人の移したデータは AppView のコピーが正本なので、space の中身で上書きしない。
 */
const syncScope = (row: StorageRow | undefined) => {
  if (!row) return undefined;
  const mode = storageMode(row);
  if (mode === "space") return "all" as const;
  if (mode === "appview") return "reactions" as const;
  return undefined;
};

/**
 * space を取り込んで AppView のコピーを置き換える。同じ人の取り込みは直列にする
 * （通知と受け渡しが同時に来ても、古い snapshot が新しいものを上書きしないように）。
 */
export async function syncNow(did: string): Promise<SyncOutcome> {
  return withPrivateSpaceLock(did, () => syncLocked(did));
}

async function syncLocked(did: string): Promise<SyncOutcome> {
  const row = await loadPrivateStorage(did);
  if (!row) return "not_space";
  const scope = syncScope(row);
  if (!scope) return "not_space";
  const session = getSpaceSession(did);
  if (!session) {
    await db.update(nagiPrivateSpaces).set({ dirtyAt: new Date() }).where(eq(nagiPrivateSpaces.did, did));
    return "no_credential";
  }
  try {
    const latest = await fetchLatestCommit(session.target, session.credential);
    // 受け付けた OFF（#421）が残っている間は、rev が同じでも読み直して解消できるか確かめる。
    const pendingOffs = settingsInSpace(row) && Object.keys(row.pendingFeatureOffs ?? {}).length > 0;
    if ((latest?.rev ?? null) === row.syncedRev && !pendingOffs) {
      await db
        .update(nagiPrivateSpaces)
        .set({ dirtyAt: null, syncedAt: new Date(), lastError: null })
        .where(eq(nagiPrivateSpaces.did, did));
      return "unchanged";
    }
    const { commit, records } = await fetchRepo(session.target, session.credential);
    if (latest && !commit)
      throw new Error("Space repository disappeared during sync");
    const { parsed, reactions, skipped } = parseAll(did, records);
    const result =
      scope === "all" ? await applySpaceSnapshot(row, parsed) : { applied: 0, skipped: 0 };
    if (!result) return "not_space";
    // 設定（#421）は、設定も space へ移し終えた人だけ取り込む。移し終えていない人の space には
    // 設定のレコードが無い（か古い）ので、読むと AppView の表で止めている機能が ON に戻ってしまう。
    if (scope === "all" && settingsInSpace(row)) await applySpaceSettings(row, parsed);
    await applySpaceReactions(did, reactions);
    await db
      .update(nagiPrivateSpaces)
      .set({
        syncedRev: commit?.rev ?? null,
        syncedAt: new Date(),
        dirtyAt: null,
        lastError: null,
        skippedRecords: skipped + result.skipped,
      })
      .where(eq(nagiPrivateSpaces.did, did));
    return "synced";
  } catch (error) {
    if (error instanceof SpaceRequestError && (error.status === 401 || error.status === 403))
      forgetSpaceSession(did);
    console.error(`[ERROR][PRIVATE_SPACE] sync failed for ${did}:`, describe(error));
    await db
      .update(nagiPrivateSpaces)
      .set({ dirtyAt: new Date(), lastError: describe(error).slice(0, 500) })
      .where(eq(nagiPrivateSpaces.did, did));
    return "failed";
  }
}

/**
 * クライアントからの受け渡し。開いたとき・復帰したとき・space に書いた直後に呼ばれる。
 * 移行済みならその場で取り込み、結果の状態を返す（クライアントはこれでコピーの鮮度を知る）。
 */
export async function syncPrivateSpace(
  did: string,
  delegationToken: unknown,
): Promise<PrivateSpaceStatusView & { outcome: SyncOutcome }> {
  return withPrivateSpaceLock(did, async () => {
    await handOff(did, delegationToken);
    const outcome = await syncLocked(did);
    return { ...statusView(await loadPrivateStorage(did)), outcome };
  });
}

/**
 * 移行の仕上げ。space に書かれた内容を読み戻し、AppView の行と同じなら正本を space へ切り替える。
 * 食い違えば移行中のまま、食い違いの件数を返す（クライアントは書き直して再試行するか、中断する）。
 */
export async function completePrivateSpaceMigration(
  did: string,
  delegationToken: unknown,
  scope: unknown = "all",
): Promise<CompletePrivateSpaceMigrationView> {
  if (scope === "settings") return completeSettingsMigration(did, delegationToken);
  if (scope !== "all" && scope !== undefined)
    throw new ApiError(400, "invalid_request", "Invalid scope");
  return withPrivateSpaceLock(did, async () => {
    if (storageMode(await loadPrivateStorage(did)) !== "migrating")
      throw new ApiError(409, "not_migrating", "Begin the migration first");
    await handOff(did, delegationToken);
    const session = getSpaceSession(did);
    if (!session)
      throw new ApiError(400, "space_authorization_failed", "Space credential expired");
    let fetched;
    try {
      fetched = await fetchRepo(session.target, session.credential);
    } catch (error) {
      await recordError(did, error);
      throw new ApiError(502, "upstream_unavailable", describe(error));
    }
    const fromSpace = parseAll(did, fetched.records);
    const expected = parseAll(did, toPrivateSpaceRecords(await loadPrivateRows(did)).map((write) => ({
      collection: write.collection,
      rkey: write.rkey,
      record: write.value,
    }) as unknown as VerifiedRecord));
    const diff = diffSnapshots(expected.parsed, fromSpace.parsed);
    const mismatched =
      diff.missing.length + diff.extra.length + diff.changed.length + fromSpace.skipped;
    if (!isSameSnapshot(diff) || fromSpace.skipped) {
      await db
        .update(nagiPrivateSpaces)
        .set({ lastError: `migration mismatch: ${JSON.stringify(diff).slice(0, 400)}` })
        .where(eq(nagiPrivateSpaces.did, did));
      return { ...statusView(await loadPrivateStorage(did)), mismatched };
    }
    const [updated] = await db
      .update(nagiPrivateSpaces)
      .set({
        storage: "space",
        changedAt: new Date(),
        syncedRev: fetched.commit?.rev ?? null,
        syncedAt: new Date(),
        dirtyAt: null,
        lastError: null,
        skippedRecords: 0,
        // 照合には設定（#421）も入っているので、設定の正本も一緒に space へ切り替える。
        ...SETTINGS_IN_APPVIEW,
        settingsMovedAt: new Date(),
      })
      .where(and(eq(nagiPrivateSpaces.did, did), eq(nagiPrivateSpaces.storage, "migrating")))
      .returning();
    return { ...statusView(updated ?? (await loadPrivateStorage(did))), mismatched: 0 };
  });
}

/**
 * 移行済みの人の、設定（#421）だけの移行の仕上げ。クライアントが AppView の表を書き出して space へ書いた後に呼ぶ。
 * space の設定を読み戻して表と照合し、一致すれば設定の正本を space へ切り替え、そのまま取り込む。
 *
 * 表の書き込み（putFeatureSwitches）は同じ鍵で直列になるので、照合してから切り替えるまでの間に止めた分が
 * space に無いまま切り替わることはない。照合の前に変わっていれば食い違いになり、書き直してもらう。
 */
async function completeSettingsMigration(
  did: string,
  delegationToken: unknown,
): Promise<CompletePrivateSpaceMigrationView> {
  return withPrivateSpaceLock(did, async () => {
    const row = await loadPrivateStorage(did);
    if (storageMode(row) !== "space" || settingsInSpace(row))
      throw new ApiError(409, "not_migrating", "Settings are not waiting to move");
    await handOff(did, delegationToken);
    const session = getSpaceSession(did);
    if (!session)
      throw new ApiError(400, "space_authorization_failed", "Space credential expired");
    let fetched;
    try {
      fetched = await fetchRepo(session.target, session.credential);
    } catch (error) {
      await recordError(did, error);
      throw new ApiError(502, "upstream_unavailable", describe(error));
    }
    const fromSpace = parseAll(did, fetched.records);
    const expected = parseAll(
      did,
      toPrivateSettingsRecords(await loadSettingsRows(did)).map(
        (write) =>
          ({ collection: write.collection, rkey: write.rkey, record: write.value }) as unknown as VerifiedRecord,
      ),
    );
    const diff = diffSnapshots(
      expected.parsed.filter(isPrivateSettingsRecord),
      fromSpace.parsed.filter(isPrivateSettingsRecord),
    );
    if (!isSameSnapshot(diff)) {
      await db
        .update(nagiPrivateSpaces)
        .set({ lastError: `settings mismatch: ${JSON.stringify(diff).slice(0, 400)}` })
        .where(eq(nagiPrivateSpaces.did, did));
      return {
        ...statusView(await loadPrivateStorage(did)),
        mismatched: diff.missing.length + diff.extra.length + diff.changed.length,
      };
    }
    await db
      .update(nagiPrivateSpaces)
      .set({ ...SETTINGS_IN_APPVIEW, settingsMovedAt: new Date(), lastError: null })
      .where(and(eq(nagiPrivateSpaces.did, did), eq(nagiPrivateSpaces.storage, "space")));
    // 書いた分で rev が進んでいるので、ここで取り込んでおく（停止期間の整理と束ねた数もここで決まる）。
    await syncLocked(did);
    return { ...statusView(await loadPrivateStorage(did)), mismatched: 0 };
  });
}

type NotifyBody = { space?: unknown; token?: unknown };

async function rowForNotice(body: NotifyBody): Promise<StorageRow | undefined> {
  if (typeof body.space !== "string" || typeof body.token !== "string") return undefined;
  const [row] = await db
    .select()
    .from(nagiPrivateSpaces)
    .where(and(eq(nagiPrivateSpaces.spaceUri, body.space), eq(nagiPrivateSpaces.notifyToken, body.token)))
    .limit(1);
  return row;
}

/** space host からの登録確認。自分が登録した (space, token) なら challenge をそのまま返す。 */
export async function confirmSpaceRegistration(body: NotifyBody & { challenge?: unknown }) {
  const row = await rowForNotice(body);
  if (!row || typeof body.challenge !== "string" || body.challenge.length > 512)
    throw new ApiError(400, "invalid_request", "Unknown registration");
  return { challenge: body.challenge };
}

/**
 * space host からの更新通知。データは載っておらず、認証も token だけなので、取り込みのきっかけ以上には
 * 信じない。space の削除通知も、space host に問い合わせて確かめてから扱う。
 */
export async function handleSpaceNotice(
  body: NotifyBody & { update?: { $type?: unknown; repo?: unknown } },
): Promise<void> {
  const row = await rowForNotice(body);
  if (!row) return;
  const type = body.update?.$type;
  if (type === "com.atproto.space.defs#repoWrite") {
    if (body.update?.repo !== row.did) return;
    if (storageMode(row) !== "space") return;
    await db.update(nagiPrivateSpaces).set({ dirtyAt: new Date() }).where(eq(nagiPrivateSpaces.did, row.did));
    if (getSpaceSession(row.did)) void syncNow(row.did);
    return;
  }
  if (type === "com.atproto.space.notifySpaceUpdate#spaceDeleted") {
    await withPrivateSpaceLock(row.did, async () => {
      if (!(await rowForNotice(body))) return;
      const target = await resolveSpaceTarget(row.did, row.spaceUri);
      if (!(await isSpaceDeleted(target))) return;
      // 本人が space を消した。AppView のコピーはそのまま正本に戻す。
      forgetSpaceSession(row.did);
      await applySpaceReactions(row.did, []);
      await db
        .update(nagiPrivateSpaces)
        .set({
          storage: "appview",
          changedAt: new Date(),
          syncedRev: null,
          dirtyAt: null,
          lastError: "space deleted",
          ...SETTINGS_IN_APPVIEW,
        })
        .where(eq(nagiPrivateSpaces.did, row.did));
    });
  }
  // repoRemoved（personalspace では本人以外の書き手はいない）と registrationExpired（次の受け渡しで
  // 登録し直す）は何もしない。
}

/** 回収用の定期処理。通知の取り込みに失敗した人のうち、credential がまだ有効な人だけを取り込み直す。 */
export async function privateSpaceTick(): Promise<void> {
  const rows = await db
    .select({ did: nagiPrivateSpaces.did })
    .from(nagiPrivateSpaces)
    .where(and(eq(nagiPrivateSpaces.storage, "space"), isNotNull(nagiPrivateSpaces.dirtyAt)));
  for (const { did } of rows) {
    if (getSpaceSession(did)) await syncNow(did);
  }
}
