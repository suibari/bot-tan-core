import { createSideClient } from "@bsky-affirmative-bot/database";
import { config } from "../config.js";

const tails = new Map<string, Promise<void>>();

/** プロセス内で同じ鍵を直列化する。 */
async function withLocalLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  tails.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/**
 * advisory lock の名前空間（2引数形式の1つ目）。ほかの箇所が使う1引数の
 * `pg_advisory_xact_lock(hashtext(did))` とは鍵の空間が別なので、ぶつからない。
 */
const LOCK_NAMESPACE = 274;
const NOT_LOCKED = Symbol("not locked");

type LockSql = ReturnType<typeof createSideClient>;
let lockClient: LockSql | undefined;
/**
 * 鍵を握っている間はトランザクションを開けたままにするので、本体の接続プールとは分ける。
 * 本体と同じプールだと、鍵の持ち主が接続を使い切ったときに task の中のクエリが
 * 接続を待ち続けて詰まる。
 */
const lockSql = () =>
  (lockClient ??= createSideClient({ max: 8, idle_timeout: 30 }));

/**
 * プロセスをまたいで同じ鍵を直列化する（#274）。
 *
 * トランザクション内の advisory lock なので、task が終わるか投げるか、接続が切れれば
 * 必ず外れる。待つ側は接続を握ったまま待たず、手放して間を置いてから取り直す。
 * task の中の書き込みは本体の接続で行い、このトランザクションには乗せない。
 */
export async function withAdvisoryLock<T>(
  key: string,
  task: () => Promise<T>,
  sql: LockSql = lockSql(),
): Promise<T> {
  for (let waitMs = 20; ; waitMs = Math.min(waitMs * 2, 500)) {
    const result = (await sql.begin(async (tx) => {
      // postgres.js の型で TransactionSql がタグ付きテンプレートとして呼べないので unsafe を使う。
      // 値はパラメータで渡す。
      const [row] = (await tx.unsafe(
        "select pg_try_advisory_xact_lock($1, hashtext($2)) as locked",
        [LOCK_NAMESPACE, key],
      )) as unknown as Array<{ locked: boolean }>;
      if (!row?.locked) return NOT_LOCKED;
      return { value: await task() };
    })) as unknown as typeof NOT_LOCKED | { value: T };
    if (result !== NOT_LOCKED) return result.value;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

/** 停止時にロック用の接続を閉じる。 */
export async function closeDidLocks(): Promise<void> {
  const sql = lockClient;
  lockClient = undefined;
  await sql?.end({ timeout: 1 });
}

/**
 * 同一 DID の Jetstream・照合・即時修復だけを直列化する。
 *
 * API と indexer を分けたプロセス（role=api / indexer、#274）では、取り込み（indexer）と
 * API の即時修復（ensurePdsRecord など）が別プロセスで同じ DID を触るので、Postgres の
 * advisory lock でも直列化する。1プロセス（role=all）ではプロセス内の列だけで足りる。
 */
export async function withDidLock<T>(
  did: string,
  task: () => Promise<T>,
): Promise<T> {
  return withLocalLock(did, () =>
    config.role === "all" ? task() : withAdvisoryLock(did, task),
  );
}

/** Space の認可・同期・失効を同じ DID で直列化する。取り込み用の DID ロックより先に取る。 */
export function withPrivateSpaceLock<T>(did: string, task: () => Promise<T>): Promise<T> {
  return withDidLock(`private-space:${did}`, task);
}
