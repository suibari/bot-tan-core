import {
  BOT_FEATURE_SWITCHES,
  db,
  disabledBotFeatures,
  isNagiRegistered,
  nagiPrivateSpaces,
  normalizeActivityAnalysisPauses,
  replaceActivityAnalysisPauses,
  type ActivityAnalysisPausePeriod,
  type BotFeatureSwitch,
} from "@bsky-affirmative-bot/database";
import { eq } from "drizzle-orm";
import {
  afterActivityAnalysisPaused,
  writeBotFeatureSwitch,
} from "../services/featureSwitches.js";
import { loadPrivateStorage, settingsInSpace, type StorageRow } from "./guard.js";
import type { ParsedPrivateRecord } from "./records.js";

/**
 * space の設定（botたんの自動機能の ON/OFF とアクティビティ解析の停止期間、#421）を AppView の表へ取り込む。
 *
 * ほかの非公開データ（apply.ts）と違い、表を丸ごと置き換えない。切り替わったスイッチだけを、設定画面と同じ
 * 書き込み（services/featureSwitches.ts）に通す。名刺を隠す・候補を作り直す・引き継ぎを取り消すといった
 * 後始末が、取り込みのたびに重なったり、space 経由の切り替えで漏れたりしないようにするため。
 *
 * bot 側の判定は今までどおり表（feature_opt_outs・activity_analysis_pauses）を見るので変えない。
 */

type Of<K extends ParsedPrivateRecord["kind"]> = Extract<ParsedPrivateRecord, { kind: K }>;

export type DesiredSettings = {
  /** 止めている botたんの自動機能。 */
  off: Set<BotFeatureSwitch>;
  /** 整えた停止期間（normalizeActivityAnalysisPauses 済み）。 */
  periods: ActivityAnalysisPausePeriod[];
  /** 上限を超えて古い側から束ねた期間の数。 */
  bundled: number;
  /** まだ space に反映されていない、AppView が受け付けた OFF。 */
  pending: Record<string, string>;
};

const covers = (period: ActivityAnalysisPausePeriod, at: number) =>
  period.startedAt.getTime() <= at && (period.endedAt === null || period.endedAt.getTime() > at);

/**
 * space のレコードと、受け付けた OFF（pending）から、表のあるべき姿を決める。
 *
 * 受け付けた OFF は、space にその時刻以降の記録が入るまで優先する（同期に失敗している間に止めた分を、
 * 古い space の中身で ON に戻さない）。
 * - スイッチ：そのスイッチのレコードの updatedAt が受け付けた時刻以降なら、space の値に従う。
 * - アクティビティ解析：受け付けた時刻を含む停止期間が space にあれば、space の期間に従う。
 *   無ければ、その時刻から止めている期間を足す。
 */
export function desiredSettings(
  records: readonly ParsedPrivateRecord[],
  pending: Readonly<Record<string, string>>,
): DesiredSettings {
  const switches = new Map(
    records
      .filter((record): record is Of<"featureSwitch"> => record.kind === "featureSwitch")
      .map((record) => [record.feature, record]),
  );
  const off = new Set<BotFeatureSwitch>();
  const remaining: Record<string, string> = {};
  for (const feature of BOT_FEATURE_SWITCHES) {
    const record = switches.get(feature);
    const acceptedAt = pending[feature] ? Date.parse(pending[feature]) : Number.NaN;
    if (!Number.isNaN(acceptedAt) && !(record && record.updatedAt.getTime() >= acceptedAt)) {
      off.add(feature);
      remaining[feature] = pending[feature]!;
      continue;
    }
    if (record && !record.enabled) off.add(feature);
  }
  const periods: ActivityAnalysisPausePeriod[] = records
    .filter((record): record is Of<"activityAnalysisPause"> => record.kind === "activityAnalysisPause")
    .map(({ startedAt, endedAt }) => ({ startedAt, endedAt }));
  const pausedAt = pending.activityAnalysis ? Date.parse(pending.activityAnalysis) : Number.NaN;
  if (!Number.isNaN(pausedAt) && !periods.some((period) => covers(period, pausedAt))) {
    periods.push({ startedAt: new Date(pausedAt), endedAt: null });
    remaining.activityAnalysis = pending.activityAnalysis!;
  }
  const normalized = normalizeActivityAnalysisPauses(periods);
  return { off, periods: normalized.periods, bundled: normalized.bundled, pending: remaining };
}

/**
 * 1人ぶんの space の設定を表へ取り込む。取り込み（sync.ts）の、同じ人の直列化の中から呼ぶ。
 * 保存先が変わっていたら何もしない（取り込みの途中で Nagi に戻した人を書き換えない）。
 */
export async function applySpaceSettings(
  expected: StorageRow,
  records: readonly ParsedPrivateRecord[],
  now: Date = new Date(),
): Promise<{ switched: number; pausesChanged: boolean } | undefined> {
  const { did } = expected;
  const row = await loadPrivateStorage(did);
  if (
    !row ||
    !settingsInSpace(row) ||
    row.changedAt.getTime() !== expected.changedAt.getTime() ||
    row.settingsMovedAt?.getTime() !== expected.settingsMovedAt?.getTime()
  )
    return undefined;
  const desired = desiredSettings(records, row.pendingFeatureOffs ?? {});

  let switched = 0;
  const off = await disabledBotFeatures(did);
  for (const feature of BOT_FEATURE_SWITCHES) {
    const enabled = !desired.off.has(feature);
    if (enabled === !off.has(feature)) continue;
    if (await writeBotFeatureSwitch(did, feature, enabled, now)) switched++;
  }

  // 設定画面と同じく、Nagi の利用登録が無い DID には期間の行を足さない（台帳259）。
  const pauses = (await isNagiRegistered(did))
    ? await replaceActivityAnalysisPauses(did, desired.periods)
    : { changed: false, wasPaused: false, isPaused: false };
  if (!pauses.wasPaused && pauses.isPaused) await afterActivityAnalysisPaused(did, now);

  await db
    .update(nagiPrivateSpaces)
    .set({ pendingFeatureOffs: desired.pending, bundledPausePeriods: desired.bundled })
    .where(eq(nagiPrivateSpaces.did, did));
  return { switched, pausesChanged: pauses.changed };
}
