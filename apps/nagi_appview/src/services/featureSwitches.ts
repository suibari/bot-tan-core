import {
  db,
  disabledBotFeatures,
  isActivityAnalysisPaused,
  isNagiRegistered,
  nagiPrivateSpaces,
  setActivityAnalysisEnabled,
  setBotFeatureEnabled,
  setBusinessCardEnabled,
  type BotFeatureSwitch,
} from "@bsky-affirmative-bot/database";
import {
  NAGI_FEATURE_SWITCHES,
  type FeatureSwitches,
  type NagiFeatureSwitch,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { eq } from "drizzle-orm";
import { withPrivateSpaceLock } from "../ingest/didLock.js";
import { ApiError } from "../middleware/errors.js";
import { loadPrivateStorage, settingsInSpace, storageMode } from "../privateSpace/guard.js";
import { cancelBlueskyMoodImport } from "./blueskyMoodImport.js";
import { closeHomeDigest } from "./homeDigest/store.js";

/**
 * 本人が止められる botたんの機能（getPreferences / putPreferences の featureSwitches）。
 *
 * 保存先はキーごとに違ってよい。ここに読み書きを1つずつ登録し、preferences.ts は
 * この表だけを見る。新しいスイッチ（#406 など）は NAGI_FEATURE_SWITCHES とこの表に足す。
 *
 * 設定を本人の space へ移した人（#421）は、space が正本で、表は同期コピーになる。space から
 * 取り込むときも、切り替わったスイッチだけをここの write に通す（privateSpace/settings.ts）。
 * 止める・再開するときの後始末（名刺を隠す・引き継ぎを取り消す）が、どちらの経路でも1回ずつ走るようにするため。
 */
type FeatureSwitchStore = {
  /** off は botたんの自動機能の止めている集合（1回の問い合わせで全キー分を引いておく）。 */
  read(did: string, off: ReadonlySet<BotFeatureSwitch>): Promise<boolean>;
  /** 変わったら true。 */
  write(did: string, enabled: boolean, now: Date): Promise<boolean>;
};

/** 正本は affirmative_bot.feature_opt_outs（#405、database の botFeatureSwitches.ts）。 */
const botFeature = (feature: BotFeatureSwitch): FeatureSwitchStore => ({
  read: async (_did, off) => !off.has(feature),
  write: (did, enabled, now) => setBotFeatureEnabled(did, feature, enabled, now),
});

/** アクティビティ解析を止めたときの後始末。space から取り込んで止まったときも同じものを通す。 */
export async function afterActivityAnalysisPaused(did: string, now: Date): Promise<void> {
  // 途中の Bluesky からの引き継ぎは何も残さずに止める（完了分は残す）。
  await cancelBlueskyMoodImport(did, now);
}

const STORES: Record<NagiFeatureSwitch, FeatureSwitchStore> = {
  // 正本は nagi.activity_analysis_pauses（止めていた期間）。#407。
  activityAnalysis: {
    read: async (did) => !(await isActivityAnalysisPaused(did)),
    write: async (did, enabled, now) => {
      // Nagi の利用登録が無い DID は解析の対象ではない。期間の行も足さない（台帳259）。
      // putPreferences 自体は署名だけで通るので、ここで登録（nagi.registrations）を見る。
      if (!(await isNagiRegistered(did))) return false;
      const changed = await setActivityAnalysisEnabled(did, enabled, now);
      if (changed && !enabled) await afterActivityAnalysisPaused(did, now);
      return changed;
    },
  },
  // 止めたら、判定待ち・描画待ちの贈り物も投稿しない（nagi_bot_server の nagiDrawing.ts が都度確かめる）。
  drawingGift: botFeature("drawingGift"),
  // 絵文字の候補（suggestEmojis）も一緒に止まる。
  postAssist: botFeature("postAssist"),
  autoReaction: botFeature("autoReaction"),
  // 過去の選曲・コメントは消さない。
  radio: botFeature("radio"),
  spacesBadge: botFeature("spacesBadge"),
  // Bluesky の投稿にも効く（DID 単位）。
  videoSelection: botFeature("videoSelection"),
  // おるすばんbotたん（#423）。止めたら開いている要約を消す。「わかった」の位置は残す。
  homeDigest: {
    read: async (_did, off) => !off.has("homeDigest"),
    write: async (did, enabled, now) => {
      const changed = await setBotFeatureEnabled(did, "homeDigest", enabled, now);
      if (changed && !enabled) await closeHomeDigest(did);
      return changed;
    },
  },
  // 名刺（#406）。止めると今の名刺も出さなくなり、候補は捨てる。再開すると候補を作り直す
  // （前の名刺は戻さない）。切り替えは database の businessCard.ts。
  businessCard: {
    read: async (_did, off) => !off.has("businessCard"),
    write: async (did, enabled, now) => {
      // スイッチの保存は #405 と同じく誰でも。候補づくり（フィード読み＋LLM）は Nagi の利用者だけ（台帳258）。
      const regenerate = enabled && (await isNagiRegistered(did));
      return setBusinessCardEnabled(did, enabled, now, { regenerate });
    },
  },
};

/** botたんの自動機能を1つ切り替える。space からの取り込み（privateSpace/settings.ts）が使う。 */
export const writeBotFeatureSwitch = (
  did: string,
  feature: BotFeatureSwitch,
  enabled: boolean,
  now: Date,
) => STORES[feature].write(did, enabled, now);

const isFeatureSwitch = (key: string): key is NagiFeatureSwitch =>
  (NAGI_FEATURE_SWITCHES as readonly string[]).includes(key);

/** 送られた featureSwitches を検める。送ったキーだけを返す。知らないキー・真偽値以外は 400。 */
export function parseFeatureSwitches(input: unknown): Partial<FeatureSwitches> | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ApiError(400, "invalid_request", "Invalid featureSwitches");
  const result: Partial<FeatureSwitches> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isFeatureSwitch(key) || typeof value !== "boolean")
      throw new ApiError(400, "invalid_request", `Invalid featureSwitches.${key}`);
    result[key] = value;
  }
  return result;
}

/**
 * 設定を space へ移した人からの featureSwitches を、書き込みを始める前に検める（#421）。
 *
 * 正本は space なので、ON にする（再開する）のは space への書き込みだけで受け付ける（409）。
 * OFF にするのは受け付ける。クライアントが space へ書けなかったとき（PDS の不調など）の逃げ道で、
 * 「止める」は押した瞬間に効く必要があるため。
 */
export async function assertFeatureSwitchesWritable(
  did: string,
  input: Partial<FeatureSwitches> | undefined,
): Promise<void> {
  if (!input || !Object.values(input).some((enabled) => enabled === true)) return;
  if (settingsInSpace(await loadPrivateStorage(did)))
    throw new ApiError(409, "moved_to_private_space", "Feature switches are stored in your PDS");
}

/** 本人の全スイッチ。既定はすべて ON。 */
export async function getFeatureSwitches(did: string): Promise<FeatureSwitches> {
  const off = await disabledBotFeatures(did);
  const entries = await Promise.all(
    NAGI_FEATURE_SWITCHES.map(async (key) => [key, await STORES[key].read(did, off)] as const),
  );
  return Object.fromEntries(entries) as FeatureSwitches;
}

export async function putFeatureSwitches(
  did: string,
  input: Partial<FeatureSwitches>,
  now: Date = new Date(),
): Promise<void> {
  const keys = NAGI_FEATURE_SWITCHES.filter((key) => input[key] !== undefined);
  if (!keys.length) return;
  const writeAll = async () => {
    for (const key of keys) await STORES[key].write(did, input[key]!, now);
  };
  if (storageMode(await loadPrivateStorage(did)) === "appview") return writeAll();
  // 移行中・移行済みの人は、取り込みと照合（sync.ts）と同じ鍵で直列にする。照合で表を読んでから
  // 正本を切り替えるまでの間に止めた分が、space に無いまま正本が切り替わって消えないようにするため。
  await withPrivateSpaceLock(did, async () => {
    const row = await loadPrivateStorage(did);
    if (!settingsInSpace(row)) return writeAll();
    // 設定を space へ移した人の OFF（assertFeatureSwitchesWritable で ON は弾いてある）。
    // 止めたキーを「space に反映されるまで止めた状態を優先する」印に残す（privateSpace/settings.ts）。
    const pending = { ...row!.pendingFeatureOffs };
    for (const key of keys) {
      if (input[key] !== false) continue;
      if (await STORES[key].write(did, false, now)) pending[key] = now.toISOString();
    }
    await db
      .update(nagiPrivateSpaces)
      .set({ pendingFeatureOffs: pending })
      .where(eq(nagiPrivateSpaces.did, did));
  });
}
