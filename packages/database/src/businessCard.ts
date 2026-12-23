import { and, count, eq, isNull, like, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "./db.js";
import { botFeatureEnabledFor, isBotFeatureEnabled } from "./botFeatureSwitches.js";
import { feature_opt_outs } from "./schema.js";
import {
  nagiActorAnalyses,
  nagiActorCardCandidates,
  nagiAnalysisJobs,
  nagiNotifications,
  nagiPosts,
  nagiProfiles,
} from "./nagiSchema.js";

/**
 * 名刺の承認フローと ON/OFF（#406）。判定と書き込みはこのファイルだけに置く。
 *
 * - 自動の分析は候補（nagi.actor_card_candidates、1人1件）へ書く。公開する名刺
 *   （nagi.actor_analyses）は、本人が「これにする」を選んだときだけ変わる。
 * - 「名刺を非表示にする」（＝スイッチ OFF）で、今の名刺も出さなくなる（withdrawn_at）。行は消さない。
 * - スイッチを ON に戻しても、前の名刺は出さない。新しい候補を作り、選ばれるまで空のまま。
 * - OFF の人には候補を作らない。
 *
 * スイッチの正本は affirmative_bot.feature_opt_outs の businessCard（#405 と同じ表）。
 */

const analyses = nagiActorAnalyses;
const candidates = nagiActorCardCandidates;
type DidRef = AnyPgColumn | SQL | SQLWrapper;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** applyMutation の初回発火と同じ件数。これ未満なら Nagi の投稿では分析しない。 */
export const BUSINESS_CARD_FIRST_NAGI_POSTS = 10;

/** 候補・名刺の中身（actor_analyses と同じ列）。 */
export type BusinessCardContent = {
  analysisJa: string;
  analysisEn: string;
  taglineJa: string | null;
  taglineEn: string | null;
  tagsJa: string[] | null;
  tagsEn: string[] | null;
  source: string;
  postCountAt: number | null;
  model: string | null;
  promptVersion: string | null;
};

export type BusinessCardCandidateRow = typeof candidates.$inferSelect;

/** 名刺を ON にしているか（行が無ければ ON）。 */
export function isBusinessCardEnabled(did: string): Promise<boolean> {
  return isBotFeatureEnabled(did, "businessCard");
}

/**
 * 公開してよい名刺の行の条件（actor_analyses を引くときに and へ入れる）。
 * 非表示にした名刺（withdrawn_at）と、スイッチを OFF にしている人の名刺を外す。
 */
export function publishedBusinessCard(did: DidRef = analyses.did): SQL {
  return and(isNull(analyses.withdrawnAt), botFeatureEnabledFor(did, "businessCard"))!;
}

/** いまの候補（無ければ undefined）。OFF の人には返さない。 */
export async function getBusinessCardCandidate(
  did: string,
): Promise<BusinessCardCandidateRow | undefined> {
  const [row] = await db
    .select()
    .from(candidates)
    .where(and(eq(candidates.did, did), botFeatureEnabledFor(candidates.did, "businessCard")))
    .limit(1);
  return row;
}

/** 候補の通知の reasonUri。候補の id で切るので、置き換わった候補の通知と取り違えない。 */
export const businessCardCandidateReasonUri = (did: string, candidateId: string) =>
  `at://${did}/card-candidate/${candidateId}`;

/** 通知の reasonUri から候補の id を取り出す（形が違えば undefined）。 */
export function businessCardCandidateIdOf(reasonUri: string): string | undefined {
  const match = /^at:\/\/[^/]+\/card-candidate\/([0-9a-f-]{36})$/.exec(reasonUri);
  return match?.[1];
}

const removeCandidateNotifications = (tx: Tx, did: string) =>
  tx
    .delete(nagiNotifications)
    .where(and(eq(nagiNotifications.recipientDid, did), eq(nagiNotifications.type, "cardCandidate")));

// 人物検索の埋め込みはひとこと（analysisJa）を含むので、公開する名刺が変わったら作り直させる。
const resetProfileEmbedding = (tx: Tx, did: string) =>
  tx.update(nagiProfiles).set({ embedding: null }).where(eq(nagiProfiles.did, did));

const lockCard = (tx: Tx, did: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`business_card:${did}`}))`);

/**
 * 新しい候補を保存する。前の候補は置き換える（最新1件だけ）。
 * OFF の人には保存せず undefined を返す。前の候補の通知はここで消す（新しい通知は AppView が作る）。
 */
export async function saveBusinessCardCandidate(
  did: string,
  content: BusinessCardContent,
  now: Date = new Date(),
): Promise<{ id: string; createdAt: Date } | undefined> {
  return db.transaction(async (tx) => {
    await lockCard(tx, did);
    // 生成のあいだに「名刺を非表示にする」を選んだ人には残さない（ロックの中で確かめる）。
    const [optOut] = await tx
      .select({ did: feature_opt_outs.did })
      .from(feature_opt_outs)
      .where(and(eq(feature_opt_outs.did, did), eq(feature_opt_outs.feature, "businessCard")))
      .limit(1);
    if (optOut) return undefined;
    const id = crypto.randomUUID();
    await tx
      .insert(candidates)
      .values({ did, id, ...content, createdAt: now })
      .onConflictDoUpdate({ target: candidates.did, set: { id, ...content, createdAt: now } });
    await removeCandidateNotifications(tx, did);
    return { id, createdAt: now };
  });
}

export type AcceptBusinessCardResult = "accepted" | "replaced";

/**
 * 「これにする」。見ていた候補（candidateId）がいまの候補と同じときだけ、名刺として公開する。
 * 置き換わっていたら何もしないで "replaced" を返す（見ていない中身を公開しない）。
 */
export async function acceptBusinessCardCandidate(
  did: string,
  candidateId: string,
  now: Date = new Date(),
): Promise<AcceptBusinessCardResult> {
  return db.transaction(async (tx) => {
    await lockCard(tx, did);
    const [candidate] = await tx
      .select()
      .from(candidates)
      .where(and(eq(candidates.did, did), eq(candidates.id, candidateId)))
      .limit(1);
    if (!candidate) return "replaced";
    const content: BusinessCardContent = {
      analysisJa: candidate.analysisJa,
      analysisEn: candidate.analysisEn,
      taglineJa: candidate.taglineJa,
      taglineEn: candidate.taglineEn,
      tagsJa: candidate.tagsJa,
      tagsEn: candidate.tagsEn,
      source: candidate.source,
      postCountAt: candidate.postCountAt,
      model: candidate.model,
      promptVersion: candidate.promptVersion,
    };
    await tx
      .insert(analyses)
      .values({ did, ...content, updatedAt: now, withdrawnAt: null })
      .onConflictDoUpdate({
        target: analyses.did,
        set: { ...content, updatedAt: now, withdrawnAt: null },
      });
    // 候補が残っている＝ON のはずだが、選んだこと自体を ON の意思として扱う。
    await tx
      .delete(feature_opt_outs)
      .where(and(eq(feature_opt_outs.did, did), eq(feature_opt_outs.feature, "businessCard")));
    await tx.delete(candidates).where(eq(candidates.did, did));
    await removeCandidateNotifications(tx, did);
    await resetProfileEmbedding(tx, did);
    return "accepted";
  });
}

/**
 * 名刺の ON/OFF。すでにその状態なら何もしない。変わったら true。
 *
 * - OFF：今の名刺を出さなくする（withdrawn_at。行は残す）。候補とその通知は捨てる。
 * - ON：候補を作り直すジョブを積む。前の名刺は戻さない（withdrawn_at はそのまま）。
 *   regenerate: false のときはスイッチだけ戻し、ジョブを積まない（Nagi の利用登録が無い DID。
 *   呼び出し側が isNagiRegistered で決める）。
 *
 * 本人の設定（putPreferences）からだけ呼ぶ。
 */
export async function setBusinessCardEnabled(
  did: string,
  enabled: boolean,
  now: Date = new Date(),
  { regenerate = true }: { regenerate?: boolean } = {},
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockCard(tx, did);
    if (!enabled) {
      const inserted = await tx
        .insert(feature_opt_outs)
        .values({ did, feature: "businessCard", created_at: now })
        .onConflictDoNothing({ target: [feature_opt_outs.did, feature_opt_outs.feature] })
        .returning({ did: feature_opt_outs.did });
      // すでに OFF でも、出したままの名刺が残っていれば隠す（取りこぼしの回収）。
      const withdrawn = await tx
        .update(analyses)
        .set({ withdrawnAt: now })
        .where(and(eq(analyses.did, did), isNull(analyses.withdrawnAt)))
        .returning({ did: analyses.did });
      await tx.delete(candidates).where(eq(candidates.did, did));
      await removeCandidateNotifications(tx, did);
      if (withdrawn.length) await resetProfileEmbedding(tx, did);
      return inserted.length > 0;
    }
    const removed = await tx
      .delete(feature_opt_outs)
      .where(and(eq(feature_opt_outs.did, did), eq(feature_opt_outs.feature, "businessCard")))
      .returning({ did: feature_opt_outs.did });
    if (!removed.length) return false;
    if (regenerate) await enqueueBusinessCardRegeneration(tx, did, now);
    return true;
  });
}

/** 再開のジョブの id は `<did>#resume#<時刻>`。 */
const RESUME_JOB_INFIX = "#resume#";
const escapeLike = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`);

/**
 * 再開したときの候補づくり。Nagi の投稿が初回発火の件数に達していれば Nagi の投稿で、
 * 足りなければ Bluesky の投稿で分析する（登録時と同じ）。
 */
async function enqueueBusinessCardRegeneration(tx: Tx, did: string, now: Date) {
  // まだ掴まれていない再開のジョブがあれば、それで足りる（台帳258）。OFF→ON を何度繰り返しても
  // 待っている再開のジョブは1件まで。材料はジョブを掴んだときに集めるので、古いジョブでも中身は新しい。
  // 処理中（processing）のジョブは数えない。OFF のうちに掴まれて「止めている」で飛ばされたかもしれず、
  // それに相乗りすると、ON に戻した人に候補が作られない。ロック（lockCard）の中なので同時の ON でも1件。
  const [waiting] = await tx
    .select({ id: nagiAnalysisJobs.id })
    .from(nagiAnalysisJobs)
    .where(
      and(
        eq(nagiAnalysisJobs.did, did),
        eq(nagiAnalysisJobs.state, "pending"),
        like(nagiAnalysisJobs.id, `${escapeLike(did)}${RESUME_JOB_INFIX}%`),
      ),
    )
    .limit(1);
  if (waiting) return;
  const [counted] = await tx
    .select({ value: count() })
    .from(nagiPosts)
    .where(and(eq(nagiPosts.did, did), isNull(nagiPosts.deletedAt)));
  const postCount = counted?.value ?? 0;
  const nagi = postCount >= BUSINESS_CARD_FIRST_NAGI_POSTS;
  await tx
    .insert(nagiAnalysisJobs)
    .values({
      // 冪等キーは時刻で分ける（済んだ再開のジョブの行と別にするため）。積み増しは上で止めている。
      id: `${did}${RESUME_JOB_INFIX}${now.getTime()}`,
      did,
      source: nagi ? "nagi" : "bluesky",
      postCountAt: nagi ? postCount : null,
      nextAttemptAt: now,
    })
    .onConflictDoNothing();
}

/** 候補か名刺（非表示にしたものも含む）があるか。自動の発火で二重に作らないための判定。 */
export async function hasBusinessCardOrCandidate(
  did: string,
  executor: Pick<typeof db, "select"> = db,
): Promise<boolean> {
  const [card] = await executor
    .select({ did: analyses.did })
    .from(analyses)
    .where(eq(analyses.did, did))
    .limit(1);
  if (card) return true;
  const [candidate] = await executor
    .select({ did: candidates.did })
    .from(candidates)
    .where(eq(candidates.did, did))
    .limit(1);
  return candidate !== undefined;
}
