import { startWorkerLoop } from "@bsky-affirmative-bot/bot-runtime";
import { db, nagiEmojiExplanationRecords, nagiEmojis } from "@bsky-affirmative-bot/database";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { eq, inArray } from "drizzle-orm";
import { config } from "../config.js";
import { BotRepoClient } from "../services/botRepoClient.js";
import { emojiExplanationSource } from "../services/emojiExplanationSource.js";
import { botWriteWatch } from "./botWriteWatch.js";
import { ensurePdsRecord } from "./reconcileRepo.js";
import {
  appendExplanationHistory,
  desiredEmojiExplanations,
  type DesiredExplanation,
} from "../services/emojiExplanationRecords.js";

/**
 * 絵文字の解説の写しを botたんの PDS に置く調整ワーカー（bot-tan-core #384、docs/emoji-explanation-records.md 4節）。
 *
 * - PDS の com.suibari.nagi.emojiExplanation へ書くのはここだけ。生成・承認・取り下げ・判定・画像の差し替え・
 *   アカウント状態の各経路は DB を変えるだけで、ここが DB の「あるべき状態」（desiredEmojiExplanations）と
 *   「書いた印」（nagi.emoji_explanation_records）の違う絵文字だけを1件ずつ putRecord / deleteRecord する。
 * - 消すほうを先に処理する（外に出してはいけない解説を残す時間を短くする）。
 * - 書き込みは1件ずつ WRITE_SPACING_MS あける。初回の約721件は十数分かかる。putRecord / deleteRecord は
 *   冪等なので、途中で落ちても次の tick でやり直せる。停止のときは待たずに抜ける（stopEmojiExplanationPublisher）。
 * - 公開漏れの監視：AUDIT_INTERVAL_MS ごとに PDS の全件を listRecords で読み、あるべき状態と突き合わせる。
 *   あるべきでないレコードは警告して消す。件数は heartbeat に載せる（emojiExplanationRecordStats）。
 *   ログに解説の本文と DID は出さない。
 * - あるべき状態の作り元は「公開したい解説」（desired_*、#385）。正本が pds のときは、ここで書いたレコードを
 *   取り込んだときに公開の列が書かれる（ingest/emojiExplanationIngest.ts）。
 * - 書いた・消した直後に ensurePdsRecord で取り込み、Jetstream を待たずに反映する（AGENTS.md「Nagi AppView への
 *   取り込み経路」）。書いたときは botWriteWatch.expect も登録する（Jetstream の遅れの物差し）。
 * - 公開の履歴へ足すのは、正本が db のときだけここ。pds のときは取り込みが足す（同じレコードを二重に数えない）。
 */

/** tick の間隔。前の tick が終わるまで次は起きない（startWorkerLoop）。即時起動の口は無いが、利用者は待っていない（写しなので）。 */
const INTERVAL_MS = 15_000;
/** 1 tick で書く上限。WRITE_SPACING_MS と掛けて約30秒で tick を区切り、停止や監視を割り込ませる。 */
const MAX_WRITES_PER_TICK = 30;
/** 書き込みの間隔（目安は1秒に1件）。 */
export const WRITE_SPACING_MS = 1_000;
/** 公開漏れの監視の間隔。 */
export const AUDIT_INTERVAL_MS = 60 * 60_000;

const LOG = "EMOJI_EXPLANATION_RECORD";

export type EmojiExplanationRecordStats = {
  /** あるべきでないのに PDS にある（公開漏れ）。0 でなければ警告し、消しにかかる。 */
  unexpected: number;
  /** あるべきなのに PDS に無い。 */
  missing: number;
  /** PDS にあるが中身（cid）があるべき状態と違う（書き遅れ）。 */
  stale: number;
  checkedAt: string;
};

let latestStats: EmojiExplanationRecordStats | undefined;
let lastAuditAt = 0;
let stopped = false;

/** nagi-appview のハートビートに載せる、直近の公開漏れの監視の件数。監視する前は空。 */
export const emojiExplanationRecordStats = (): { emojiExplanationRecords?: EmojiExplanationRecordStats } =>
  latestStats ? { emojiExplanationRecords: latestStats } : {};

/** 停止のときに呼ぶ。処理中の tick は次の1件の手前で抜ける（待たない）。 */
export function stopEmojiExplanationPublisher(): void {
  stopped = true;
}

/** 試験用。 */
export function resetEmojiExplanationPublisher(): void {
  latestStats = undefined;
  lastAuditAt = 0;
  stopped = false;
}

export type PublisherDeps = {
  client: Pick<BotRepoClient, "putRecord" | "deleteRecord" | "listAllRecords">;
  /**
   * 書いた・消した直後の取り込み（cid は書いたときだけ）。startEmojiExplanationPublisher が ensureBotWrite を渡す。
   * 失敗しても調整は止めない（Jetstream と照合が後で拾う）。
   */
  ensure?: (rkey: string, cid?: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

type Mark = { emojiUri: string; rkey: string; recordCid: string };

export type PublishPlan = {
  /** 消すもの（印があるのに、あるべき状態に無い）。 */
  deletes: Mark[];
  /** 書くもの（あるべき状態があるのに、印が無いか cid が違う）。 */
  puts: DesiredExplanation[];
};

/** 印とあるべき状態の差（4節の状態の表）。消すほうを先に並べる。 */
export function planEmojiExplanationWrites(
  desired: ReadonlyMap<string, DesiredExplanation>,
  marks: readonly Mark[],
): PublishPlan {
  const marked = new Map(marks.map((mark) => [mark.emojiUri, mark]));
  return {
    deletes: marks.filter((mark) => !desired.has(mark.emojiUri)),
    puts: [...desired.values()].filter((item) => marked.get(item.emojiUri)?.recordCid !== item.cid),
  };
}

/**
 * 書いた直後に、印を更新し、公開の履歴へ足す。履歴は、書いた中身が今もあるべき状態のときだけ足す
 * （書いている間に取り下げられた版を、取り下げの印なしで履歴に残さない）。絵文字の行を FOR UPDATE で読むので、
 * 取り下げ（同じ行を更新し、同じトランザクションで履歴に印を付ける）とは前後どちらかに並ぶ。
 */
async function recordPut(item: DesiredExplanation, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx
      .insert(nagiEmojiExplanationRecords)
      .values({ emojiUri: item.emojiUri, rkey: item.rkey, recordCid: item.cid, writtenAt: now })
      .onConflictDoUpdate({
        target: nagiEmojiExplanationRecords.emojiUri,
        set: { rkey: item.rkey, recordCid: item.cid, writtenAt: now },
      });
    await tx.select({ uri: nagiEmojis.uri }).from(nagiEmojis).where(eq(nagiEmojis.uri, item.emojiUri)).for("update");
    // 正本が pds のときは、取り込み（emojiExplanationIngest.ts）が履歴に足す。
    if (emojiExplanationSource() === "pds") return false;
    const current = (await desiredEmojiExplanations(tx, [item.emojiUri])).get(item.emojiUri);
    if (current?.cid !== item.cid) return false;
    return appendExplanationHistory(tx, {
      emojiUri: item.emojiUri,
      recordCid: item.cid,
      subjectCid: item.subjectCid,
      short: item.short,
      long: item.long,
      now,
    });
  });
}

/**
 * 1 tick 分の調整。消す → 書く の順に、最大 MAX_WRITES_PER_TICK 件。処理した件数を返す。
 * 1件の失敗（PDS が止まっているなど）でこの tick を終える。次の tick でやり直す。
 */
export async function publishEmojiExplanations(deps: PublisherDeps): Promise<number> {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => new Date());
  const [desired, marks] = await Promise.all([
    desiredEmojiExplanations(),
    db
      .select({
        emojiUri: nagiEmojiExplanationRecords.emojiUri,
        rkey: nagiEmojiExplanationRecords.rkey,
        recordCid: nagiEmojiExplanationRecords.recordCid,
      })
      .from(nagiEmojiExplanationRecords),
  ]);
  const plan = planEmojiExplanationWrites(desired, marks);
  const work: Array<{ kind: "delete"; mark: Mark } | { kind: "put"; item: DesiredExplanation }> = [
    ...plan.deletes.map((mark) => ({ kind: "delete" as const, mark })),
    ...plan.puts.map((item) => ({ kind: "put" as const, item })),
  ].slice(0, MAX_WRITES_PER_TICK);
  let done = 0;
  for (const job of work) {
    if (stopped) break;
    if (done > 0) await sleep(WRITE_SPACING_MS);
    if (stopped) break;
    if (job.kind === "delete") {
      await deps.client.deleteRecord(NAGI.emojiExplanation, job.mark.rkey);
      await db
        .delete(nagiEmojiExplanationRecords)
        .where(eq(nagiEmojiExplanationRecords.emojiUri, job.mark.emojiUri));
      await ensureQuietly(deps, job.mark.rkey);
    } else {
      // tick の初めに読んだ状態から、書く直前までに取り下げ・判定の変更が入っていたら書かない（次の tick に任せる）。
      const fresh = (await desiredEmojiExplanations(db, [job.item.emojiUri])).get(job.item.emojiUri);
      if (fresh?.cid !== job.item.cid) continue;
      const written = await deps.client.putRecord(NAGI.emojiExplanation, job.item.rkey, job.item.record);
      if (written.cid !== job.item.cid)
        // 中身から計算した cid と PDS の cid が違う（エンコードの違い）。印は計算した cid で付ける
        // （PDS の cid で付けると、毎回「違う」と判定して書き直し続けるため）。
        console.warn(`[WARN][${LOG}] record cid differs from the computed cid`, { rkey: job.item.rkey });
      await recordPut(job.item, now());
      await ensureQuietly(deps, job.item.rkey, written.cid);
    }
    done++;
  }
  if (done) console.info(`[${LOG}] synced`, { done, deletes: plan.deletes.length, puts: plan.puts.length });
  return done;
}

async function ensureQuietly(deps: PublisherDeps, rkey: string, cid?: string): Promise<void> {
  if (!deps.ensure) return;
  try {
    await deps.ensure(rkey, cid);
  } catch (error) {
    console.warn(`[WARN][${LOG}] ensure after write failed; Jetstream or reconcile will pick it up`, {
      rkey,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 書いた・消したレコードを Jetstream を待たずに取り込む（/internal/bot-records/ensure と同じ扱い）。
 * 書いたときは、Jetstream から届くはずの目印として botWriteWatch にも登録する。
 */
export async function ensureBotWrite(rkey: string, cid?: string): Promise<void> {
  const uri = `at://${config.botDid}/${NAGI.emojiExplanation}/${rkey}`;
  if (cid) botWriteWatch.expect(uri, cid);
  await ensurePdsRecord(config.botDid, NAGI.emojiExplanation, rkey);
}

export type RecordComparison = {
  /** あるべきでないのに PDS にある rkey。 */
  unexpected: string[];
  /** あるべきなのに PDS に無い。 */
  missing: DesiredExplanation[];
  /** PDS にあるが cid が違う。 */
  stale: DesiredExplanation[];
  /** 一致している件数。 */
  matched: number;
};

/** PDS の全件（listRecords）とあるべき状態の突き合わせ。監視と突き合わせのスクリプトが使う。 */
export function compareEmojiExplanationRecords(
  desired: ReadonlyMap<string, DesiredExplanation>,
  records: ReadonlyArray<{ uri: string; cid: string }>,
): RecordComparison {
  const byRkey = new Map([...desired.values()].map((item) => [item.rkey, item]));
  const present = new Map<string, string>();
  for (const record of records) present.set(record.uri.slice(record.uri.lastIndexOf("/") + 1), record.cid);
  const items = [...byRkey.values()];
  const stale = items.filter((item) => present.has(item.rkey) && present.get(item.rkey) !== item.cid);
  return {
    unexpected: [...present.keys()].filter((rkey) => !byRkey.has(rkey)),
    missing: items.filter((item) => !present.has(item.rkey)),
    stale,
    matched: items.filter((item) => present.get(item.rkey) === item.cid).length,
  };
}

export type AuditResult = EmojiExplanationRecordStats & {
  /** 公開漏れとして消した rkey。 */
  deleted: string[];
};

/**
 * 公開漏れの監視（4節）。PDS の全件を読み、あるべき状態と突き合わせる。
 * - あるべきでないのにある：警告して、すぐ消す（印も外す）。印を信じず、PDS 側を数える。
 * - あるべきなのに無い・中身が違う：印を外し、次の調整で書き直させる。
 */
export async function auditEmojiExplanationRecords(deps: PublisherDeps): Promise<AuditResult> {
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => new Date());
  const [records, desired] = await Promise.all([
    deps.client.listAllRecords(NAGI.emojiExplanation),
    desiredEmojiExplanations(),
  ]);
  const { unexpected, missing, stale } = compareEmojiExplanationRecords(desired, records);
  if (unexpected.length)
    console.warn(`[WARN][${LOG}] records that must not be public were found on the PDS; deleting`, {
      count: unexpected.length,
    });
  const deleted: string[] = [];
  for (const rkey of unexpected) {
    if (stopped) break;
    if (deleted.length) await sleep(WRITE_SPACING_MS);
    await deps.client.deleteRecord(NAGI.emojiExplanation, rkey);
    await db.delete(nagiEmojiExplanationRecords).where(eq(nagiEmojiExplanationRecords.rkey, rkey));
    deleted.push(rkey);
  }
  const rewrite = [...missing, ...stale].map((item) => item.emojiUri);
  if (rewrite.length)
    await db.delete(nagiEmojiExplanationRecords).where(inArray(nagiEmojiExplanationRecords.emojiUri, rewrite));

  latestStats = {
    unexpected: unexpected.length,
    missing: missing.length,
    stale: stale.length,
    checkedAt: now().toISOString(),
  };
  if (missing.length || stale.length)
    console.info(`[${LOG}] audit`, { missing: missing.length, stale: stale.length });
  return { ...latestStats, deleted };
}

/** 1 tick：監視の時刻なら先に監視し、それから調整する。同じ tick の中で順に行うので、両者は重ならない。 */
export async function emojiExplanationPublisherTick(deps: PublisherDeps): Promise<void> {
  const now = (deps.now ?? (() => new Date()))().getTime();
  if (now - lastAuditAt >= AUDIT_INTERVAL_MS) {
    lastAuditAt = now;
    await auditEmojiExplanationRecords(deps);
  }
  if (stopped) return;
  await publishEmojiExplanations(deps);
}

/** 設定から起動するかを決める。無効・パスワードなしは理由を返す。 */
export function publisherStartProblem(env: NodeJS.ProcessEnv, botDid: string): string | undefined {
  if (env.NAGI_EMOJI_EXPLANATION_RECORDS?.trim() !== "true")
    return "disabled (NAGI_EMOJI_EXPLANATION_RECORDS is not true)";
  if (!botDid) return "disabled (NAGI_BOT_DID is not set)";
  if (!env.NAGI_BOT_APP_PASSWORD) return "disabled (NAGI_BOT_APP_PASSWORD is not set)";
  return undefined;
}

/**
 * indexer だけで起動する（API 側で起動しない、docs/nagi-appview-split.md）。
 * NAGI_EMOJI_EXPLANATION_RECORDS=true のときだけ動く（段階1を戻すときは false にする）。
 * パスワードが無ければ、警告を1回だけ出して起動しない。
 */
export function startEmojiExplanationPublisher(
  { env = process.env, botDid }: { env?: NodeJS.ProcessEnv; botDid: string },
): NodeJS.Timeout | undefined {
  const problem = publisherStartProblem(env, botDid);
  if (problem) {
    if (problem.includes("PASSWORD") || problem.includes("BOT_DID")) console.warn(`[WARN][${LOG}] ${problem}`);
    else console.info(`[${LOG}] ${problem}`);
    return undefined;
  }
  stopped = false;
  const client = new BotRepoClient({ did: botDid, password: env.NAGI_BOT_APP_PASSWORD! });
  const timer = startWorkerLoop({
    name: LOG,
    intervalMs: INTERVAL_MS,
    immediate: true,
    tick: () => emojiExplanationPublisherTick({ client, ensure: ensureBotWrite }),
  });
  timer.unref();
  return timer;
}
