import { and, eq, inArray, notExists, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "./db.js";
import { feature_opt_outs } from "./schema.js";

/**
 * botたんの自動機能の ON/OFF（#405）。判定はこのファイルだけに置き、各経路はここの関数を通す。
 *
 * 正本は affirmative_bot.feature_opt_outs。行があれば止めている、無ければ ON（既定）。
 * 行が無い人（既存の全員・新規の全員）はすべて ON のまま。
 *
 * - drawingGift: プレゼントお絵描き（Nagi）。依頼のお絵描きは止めない。
 * - postAssist: おたすけbotたん（書きかけへのひとこと）と絵文字サジェスト。
 * - autoReaction: 最初の1件のリアクション（返信前・ゼンカツ総評後・ようこそ）。
 * - radio: botたんラジオ（自動選曲）。過去の選曲・コメントは残す。
 * - spacesBadge: ナビの Space に付く「開催中」の印。表示はクライアントが決める（保存だけ）。
 * - videoSelection: 夜の動画の紹介候補（bot-tan-youtuber）。Nagi と Bluesky の両方に効く。
 * - businessCard: 名刺（#406）。止めると候補を作らず、今の名刺も出さない。切り替えは businessCard.ts の
 *   setBusinessCardEnabled を通す（名刺を隠す・候補を作り直す処理が一緒に要る）。
 * - homeDigest: おるすばんbotたん（#423）。止めると要約を作らず、今の要約も消す。Push も止まる。
 *
 * 値は nagi-lexicon の NAGI_FEATURE_SWITCHES のキーと同じ文字列にしている
 * （activityAnalysis は別の表。activityAnalysis.ts）。
 */
export const BOT_FEATURE_SWITCHES = [
  "drawingGift",
  "postAssist",
  "autoReaction",
  "radio",
  "spacesBadge",
  "videoSelection",
  "businessCard",
  "homeDigest",
] as const;
export type BotFeatureSwitch = (typeof BOT_FEATURE_SWITCHES)[number];

/**
 * 全データ削除（Nagi の退会）で消す機能。動画選出は Bluesky にも効く設定で、Bluesky の依頼文からも
 * 切り替えられるので残す（消すと、Bluesky の投稿がまた動画の候補に入ってしまう）。
 */
export const NAGI_ONLY_BOT_FEATURE_SWITCHES: readonly BotFeatureSwitch[] = [
  "drawingGift",
  "postAssist",
  "autoReaction",
  "radio",
  "spacesBadge",
  "businessCard",
  "homeDigest",
];

const optOuts = feature_opt_outs;
type DidRef = AnyPgColumn | SQL | SQLWrapper;

/** 1人ぶん。ON なら true（行が無ければ ON）。 */
export async function isBotFeatureEnabled(did: string, feature: BotFeatureSwitch): Promise<boolean> {
  const [row] = await db
    .select({ did: optOuts.did })
    .from(optOuts)
    .where(and(eq(optOuts.did, did), eq(optOuts.feature, feature)))
    .limit(1);
  return row === undefined;
}

/** 1人ぶんの全スイッチ。止めている機能の集合。 */
export async function disabledBotFeatures(did: string): Promise<Set<BotFeatureSwitch>> {
  const rows = await db
    .select({ feature: optOuts.feature })
    .from(optOuts)
    .where(eq(optOuts.did, did));
  return new Set(
    rows.flatMap(({ feature }) =>
      (BOT_FEATURE_SWITCHES as readonly string[]).includes(feature) ? [feature as BotFeatureSwitch] : [],
    ),
  );
}

/** まとめて引く。その機能を止めている DID の集合。 */
export async function botFeatureDisabledDids(
  dids: readonly string[],
  feature: BotFeatureSwitch,
): Promise<Set<string>> {
  const unique = [...new Set(dids)];
  if (!unique.length) return new Set();
  const rows = await db
    .select({ did: optOuts.did })
    .from(optOuts)
    .where(and(inArray(optOuts.did, unique), eq(optOuts.feature, feature)));
  return new Set(rows.map((row) => row.did));
}

/** 一覧から止めている人を外すときに使う（相関サブクエリ）。 */
export function botFeatureEnabledFor(did: DidRef, feature: BotFeatureSwitch): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(optOuts)
      .where(and(eq(optOuts.did, did as AnyPgColumn), eq(optOuts.feature, feature))),
  );
}

/**
 * 切り替える。すでにその状態なら何もしない。変わったら true。
 * 本人の設定（Nagi の putPreferences・Bluesky の依頼文）からだけ呼ぶ。
 */
export async function setBotFeatureEnabled(
  did: string,
  feature: BotFeatureSwitch,
  enabled: boolean,
  now: Date = new Date(),
): Promise<boolean> {
  if (enabled) {
    const removed = await db
      .delete(optOuts)
      .where(and(eq(optOuts.did, did), eq(optOuts.feature, feature)))
      .returning({ did: optOuts.did });
    return removed.length > 0;
  }
  const inserted = await db
    .insert(optOuts)
    .values({ did, feature, created_at: now })
    .onConflictDoNothing({ target: [optOuts.did, optOuts.feature] })
    .returning({ did: optOuts.did });
  return inserted.length > 0;
}

/** 全データ削除（deleteAccountData）から呼ぶ。Nagi だけの機能の記録を消す。 */
export async function deleteNagiBotFeatureSwitches(did: string, executor: Pick<typeof db, "delete"> = db) {
  await executor
    .delete(optOuts)
    .where(and(eq(optOuts.did, did), inArray(optOuts.feature, [...NAGI_ONLY_BOT_FEATURE_SWITCHES])));
}
