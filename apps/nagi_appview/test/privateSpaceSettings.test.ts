import assert from "node:assert/strict";
import { test } from "node:test";

// botたんの自動機能の ON/OFF とアクティビティ解析の停止期間を space へ移す（#421）。DB を使わない部分。
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/unused";
process.env.NAGI_BOT_DID ??= "did:plc:testbot";

const { ACTIVITY_ANALYSIS_PAUSE_LIMIT, BOT_FEATURE_SWITCHES, normalizeActivityAnalysisPauses } =
  await import("@bsky-affirmative-bot/database");
const { NAGI_FEATURE_SWITCHES, NAGI_PRIVATE } = await import("@bsky-affirmative-bot/nagi-lexicon");
const {
  InvalidPrivateRecord,
  isPrivateSettingsRecord,
  parsePrivateSpaceRecord,
  toPrivateSettingsRecords,
  toPrivateSpaceRecords,
} = await import("../src/privateSpace/records.js");
const { activityAnalysisPauseRkey } = await import("../src/privateSpace/rkeys.js");
const { desiredSettings } = await import("../src/privateSpace/settings.js");
const { diffSnapshots, isSameSnapshot } = await import("../src/privateSpace/compare.js");

const OWNER = "did:plc:settings-owner";
const ctx = { ownerDid: OWNER, botDid: "did:plc:testbot" };
const at = (iso: string) => new Date(iso);
const period = (start: string, end: string | null) => ({
  startedAt: at(start),
  endedAt: end === null ? null : at(end),
});
const parse = (collection: string, rkey: string, value: Record<string, unknown>) =>
  parsePrivateSpaceRecord(collection, rkey, value, ctx);
const switchRecord = (feature: string, enabled: boolean, updatedAt: string) =>
  parse(NAGI_PRIVATE.featureSwitch, feature, { enabled, updatedAt });
const pauseRecord = (startedAt: string, endedAt?: string) =>
  parse(NAGI_PRIVATE.activityAnalysisPause, activityAnalysisPauseRkey(at(startedAt)), {
    startedAt,
    ...(endedAt ? { endedAt } : {}),
  });

test("スイッチのレコードで持つのは activityAnalysis 以外の全部（spacesBadge・videoSelection を含む）", () => {
  assert.deepEqual(
    [...BOT_FEATURE_SWITCHES].sort(),
    NAGI_FEATURE_SWITCHES.filter((key) => key !== "activityAnalysis").sort(),
  );
});

test("停止期間は重なる・隣り合うものを1つにまとめ、終わっていない期間が後ろを飲み込む", () => {
  const { periods, bundled } = normalizeActivityAnalysisPauses([
    period("2026-12-05T00:00:00Z", "2026-12-06T00:00:00Z"),
    period("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"),
    // 隣り合う（終わりと次の始まりが同じ）
    period("2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"),
    // 重なる
    period("2026-12-05T12:00:00Z", "2026-12-07T00:00:00Z"),
    period("2026-12-10T00:00:00Z", null),
    period("2026-12-11T00:00:00Z", "2026-12-12T00:00:00Z"),
  ]);
  assert.equal(bundled, 0);
  assert.deepEqual(periods, [
    period("2026-12-01T00:00:00Z", "2026-12-03T00:00:00Z"),
    period("2026-12-05T00:00:00Z", "2026-12-07T00:00:00Z"),
    period("2026-12-10T00:00:00Z", null),
  ]);
});

test("停止期間が上限を超えたら、落とさずに古い側から1つに束ねる（材料が戻る方向に倒れない）", () => {
  const many = Array.from({ length: ACTIVITY_ANALYSIS_PAUSE_LIMIT + 2 }, (_, i) => {
    const start = Date.UTC(2026, 0, 1) + i * 86_400_000;
    return { startedAt: new Date(start), endedAt: new Date(start + 3_600_000) };
  });
  const { periods, bundled } = normalizeActivityAnalysisPauses(many);
  assert.equal(periods.length, ACTIVITY_ANALYSIS_PAUSE_LIMIT);
  assert.equal(bundled, 3);
  // 古い3つを、最初の始まりから3つ目の終わりまでの1つにする。
  assert.deepEqual(periods[0], { startedAt: many[0]!.startedAt, endedAt: many[2]!.endedAt });
  assert.deepEqual(periods.slice(1), many.slice(3));
  // 元の期間はどれも、整えた後のどこかに含まれている。
  for (const original of many)
    assert.ok(
      periods.some(
        (p) => p.startedAt <= original.startedAt && (p.endedAt === null || p.endedAt >= original.endedAt),
      ),
    );
});

test("スイッチのレコードは名前を rkey にし、activityAnalysis と知らない名前は取り込まない", () => {
  assert.deepEqual(switchRecord("radio", false, "2026-12-24T00:00:00.000Z"), {
    kind: "featureSwitch",
    feature: "radio",
    enabled: false,
    updatedAt: at("2026-12-24T00:00:00.000Z"),
  });
  for (const rkey of ["activityAnalysis", "unknownSwitch"])
    assert.throws(() => switchRecord(rkey, false, "2026-12-24T00:00:00Z"), InvalidPrivateRecord);
  assert.throws(
    () => parse(NAGI_PRIVATE.featureSwitch, "radio", { enabled: "no", updatedAt: "2026-12-24T00:00:00Z" }),
    InvalidPrivateRecord,
  );
});

test("停止期間のレコードは rkey を問わず取り込み、終わりが始まりより前のものだけ拒む", () => {
  assert.deepEqual(
    parse(NAGI_PRIVATE.activityAnalysisPause, "edited-by-hand", {
      startedAt: "2026-12-01T00:00:00Z",
    }),
    { kind: "activityAnalysisPause", startedAt: at("2026-12-01T00:00:00Z"), endedAt: null },
  );
  assert.throws(
    () => pauseRecord("2026-12-02T00:00:00Z", "2026-12-01T00:00:00Z"),
    InvalidPrivateRecord,
  );
});

test("設定の書き出しは止めているスイッチと全期間だけで、読み戻すと照合が一致する", () => {
  const rows = {
    featureOptOuts: [
      { did: OWNER, feature: "videoSelection", created_at: at("2026-12-20T00:00:00Z") },
      { did: OWNER, feature: "spacesBadge", created_at: at("2026-12-21T00:00:00Z") },
      // 知らない値は書き出さない（CHECK が無いので表には入りうる）。
      { did: OWNER, feature: "retired", created_at: at("2026-12-21T00:00:00Z") },
    ],
    activityAnalysisPauses: [
      { did: OWNER, startedAt: at("2026-12-01T00:00:00Z"), endedAt: at("2026-12-02T00:00:00Z") },
      { did: OWNER, startedAt: at("2026-12-10T00:00:00Z"), endedAt: null },
    ],
  };
  const writes = toPrivateSettingsRecords(rows);
  assert.deepEqual(
    writes.map((write) => [write.collection, write.rkey]),
    [
      [NAGI_PRIVATE.featureSwitch, "videoSelection"],
      [NAGI_PRIVATE.featureSwitch, "spacesBadge"],
      [NAGI_PRIVATE.activityAnalysisPause, activityAnalysisPauseRkey(at("2026-12-01T00:00:00Z"))],
      [NAGI_PRIVATE.activityAnalysisPause, activityAnalysisPauseRkey(at("2026-12-10T00:00:00Z"))],
    ],
  );
  assert.deepEqual(writes[3]!.value, {
    $type: NAGI_PRIVATE.activityAnalysisPause,
    startedAt: "2026-12-10T00:00:00.000Z",
  });
  const parsed = writes.map((write) => parse(write.collection, write.rkey, write.value));
  assert.ok(parsed.every(isPrivateSettingsRecord));
  assert.ok(isSameSnapshot(diffSnapshots(parsed, [...parsed].reverse())));
  // 移行の書き出し（全データ）にも入る。
  const all = toPrivateSpaceRecords({
    mutes: [],
    privateListMembers: [],
    bookmarkFolders: [],
    bookmarks: [],
    drafts: [],
    ...rows,
  });
  assert.equal(all.length, writes.length);
  // space で ON に戻した（止めたスイッチのレコードが消えた）ら、照合は食い違う。
  const diff = diffSnapshots(parsed, parsed.slice(1));
  assert.deepEqual(diff.missing, ["featureSwitch:videoSelection"]);
});

test("space のスイッチは、受け付けた OFF より新しい記録があるときだけ従う", () => {
  const pending = { radio: "2026-12-24T10:00:00.000Z", postAssist: "2026-12-24T10:00:00.000Z" };
  const desired = desiredSettings(
    [
      // 受け付けた OFF より前に ON にした記録：同期の失敗中の OFF を優先する。
      switchRecord("radio", true, "2026-12-24T09:00:00.000Z"),
      // 後から ON にした記録（別の端末で再開した）：space に従う。
      switchRecord("postAssist", true, "2026-12-24T11:00:00.000Z"),
      switchRecord("autoReaction", false, "2026-12-01T00:00:00.000Z"),
      switchRecord("drawingGift", true, "2026-12-01T00:00:00.000Z"),
    ],
    pending,
  );
  assert.deepEqual([...desired.off].sort(), ["autoReaction", "radio"]);
  assert.deepEqual(desired.pending, { radio: "2026-12-24T10:00:00.000Z" });
});

test("受け付けたアクティビティ解析の OFF は、その時刻を含む期間が space に入るまで止めたまま", () => {
  const pending = { activityAnalysis: "2026-12-24T10:00:00.000Z" };
  // space に無い：その時刻から止めている期間を足す。
  const missing = desiredSettings([pauseRecord("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z")], pending);
  assert.deepEqual(missing.periods, [
    period("2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"),
    period("2026-12-24T10:00:00.000Z", null),
  ]);
  assert.deepEqual(missing.pending, pending);
  // space に入った（その後に再開した）：space の期間に従い、印を消す。
  const reflected = desiredSettings(
    [pauseRecord("2026-12-24T10:00:00.000Z", "2026-12-24T12:00:00.000Z")],
    pending,
  );
  assert.deepEqual(reflected.periods, [period("2026-12-24T10:00:00.000Z", "2026-12-24T12:00:00.000Z")]);
  assert.deepEqual(reflected.pending, {});
});

test("本人が space で停止期間を消す・縮めると、そのとおりにする", () => {
  const shrunk = desiredSettings([pauseRecord("2026-12-01T00:00:00Z", "2026-12-01T06:00:00Z")], {});
  assert.deepEqual(shrunk.periods, [period("2026-12-01T00:00:00Z", "2026-12-01T06:00:00Z")]);
  assert.deepEqual(desiredSettings([], {}).periods, []);
});
