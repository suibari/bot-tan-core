/**
 * アカウントの削除・停止・凍結の棚卸し（#330）。
 *
 * Jetstream の #account を取り込む前から消えていたアカウントは、AppView に投稿とプロフィールが
 * 残っている。ここではそれを一覧にする。**既定は表示だけで、DB を書き換えない。**
 *
 * 判定は取り込みと同じ checkAccountStatus（いま DID ドキュメントが指す PDS の getRepoStatus）。
 * リレーだけの凍結は出ない。botたんは対象外。
 *
 * 使い方:
 *   pnpm --filter nagi-appview account-status:audit                  # 状態が active 以外の人を一覧（既定）
 *   ... --all                                                        # active の人も出す
 *   ... --json                                                       # JSON で出す
 *   ... --dids-file dids.txt                                         # 候補を DB ではなくファイルから（1行1 DID）。DB を読まない
 *   ... --apply --dids did:plc:aaa,did:plc:bbb                       # オーナーが了承した DID だけ反映する
 *
 * --apply は --dids に挙げた DID しか触らない。反映の直前にもう一度確かめ、そのときも
 * deleted なら退会と同じ削除（deleteAccountData）、停止・凍結なら表示を止める、active なら戻す。
 * 確かめられなかった（unknown）DID は何もしない。
 */
import { client, db } from "@bsky-affirmative-bot/database";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { config } from "../src/config.js";
import {
  applyAccountState,
  checkAccountStatus,
  type AccountState,
} from "../src/ingest/accountStatus.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const apply = flag("--apply");
const showAll = flag("--all");
const asJson = flag("--json");
const didsFile = option("--dids-file");
const approvedDids = (option("--dids") ?? "")
  .split(",")
  .map((did) => did.trim())
  .filter(Boolean);
const CONCURRENCY = 4;
const DID = /^did:(plc:[a-z2-7]+|web:[a-zA-Z0-9.:%_-]+)$/;

type Candidate = {
  did: string;
  handle: string | null;
  status: string | null;
  registered: boolean | null;
  hasProfile: boolean | null;
  posts: number | null;
};

async function candidatesFromDb(): Promise<Candidate[]> {
  const rows = (await db.execute(sql`
    select d.did,
      a.handle,
      a.status,
      exists (select 1 from nagi.registrations r where r.did = d.did) as registered,
      exists (select 1 from nagi.profiles p where p.did = d.did) as has_profile,
      (select count(*) from nagi.posts p where p.did = d.did and p.deleted_at is null)::int as posts
    from (
      select did from nagi.registrations
      union
      select did from nagi.profiles
      union
      select did from nagi.posts where deleted_at is null
    ) d
    left join nagi.actors a on a.did = d.did
    where d.did <> ${config.botDid}
    order by d.did
  `)) as unknown as Array<{
    did: string;
    handle: string | null;
    status: string | null;
    registered: boolean;
    has_profile: boolean;
    posts: number;
  }>;
  return rows.map((row) => ({
    did: row.did,
    handle: row.handle,
    status: row.status,
    registered: row.registered,
    hasProfile: row.has_profile,
    posts: row.posts,
  }));
}

function candidatesFromFile(path: string): Candidate[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.split("\t")[0]?.trim() ?? "")
    .filter((did) => DID.test(did) && did !== config.botDid)
    .map((did) => ({
      did,
      handle: null,
      status: null,
      registered: null,
      hasProfile: null,
      posts: null,
    }));
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index]);
      }
    }),
  );
  return results;
}

const describe = (state: AccountState) =>
  state.kind === "inactive"
    ? state.status
    : state.kind === "deleted" || state.kind === "unknown"
      ? `${state.kind} (${state.reason})`
      : state.kind;

async function audit() {
  const candidates = didsFile ? candidatesFromFile(didsFile) : await candidatesFromDb();
  const checked = await mapLimit(candidates, CONCURRENCY, async (candidate) => ({
    ...candidate,
    state: await checkAccountStatus(candidate.did),
  }));
  const shown = showAll
    ? checked
    : checked.filter(({ state, status }) => state.kind !== "active" || (status !== null && status !== "active"));
  const summary = {
    checked: checked.length,
    active: checked.filter(({ state }) => state.kind === "active").length,
    inactive: checked.filter(({ state }) => state.kind === "inactive").length,
    deleted: checked.filter(({ state }) => state.kind === "deleted").length,
    unknown: checked.filter(({ state }) => state.kind === "unknown").length,
  };
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          summary,
          accounts: shown.map(({ state, ...rest }) => ({
            ...rest,
            state: state.kind,
            ...(state.kind === "inactive" ? { accountStatus: state.status } : {}),
            ...(state.kind === "deleted" || state.kind === "unknown" ? { reason: state.reason } : {}),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log(["did", "handle", "actors.status", "registered", "profile", "posts", "checked"].join("\t"));
  for (const row of shown)
    console.log(
      [
        row.did,
        row.handle ?? "-",
        row.status ?? "-",
        row.registered ?? "-",
        row.hasProfile ?? "-",
        row.posts ?? "-",
        describe(row.state),
      ].join("\t"),
    );
  console.log("");
  console.log("summary", JSON.stringify(summary));
  console.log("（表示のみ。DB は変更していません）");
}

async function applyApproved() {
  if (!approvedDids.length)
    throw new Error("--apply には、了承済みの DID を --dids で渡してください");
  for (const did of approvedDids) {
    if (!DID.test(did) || did === config.botDid) {
      console.log(`${did}\tskipped (invalid or bot)`);
      continue;
    }
    const state = await checkAccountStatus(did);
    const outcome = await applyAccountState(did, state);
    console.log(`${did}\t${describe(state)}\t${outcome}`);
  }
}

(apply ? applyApproved() : audit())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await client.end();
  });
