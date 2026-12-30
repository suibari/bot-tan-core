import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  MISSING_REPO_CHECK_MS,
  MissingRepoWatch,
} from "../src/ingest/missingRepos.js";
import {
  isPermanentListFailure,
  isRepoMissing,
  XrpcError,
} from "../src/ingest/xrpcError.js";

const DID = "did:plc:missing";
const missing = () =>
  new XrpcError("x", 400, "InvalidRequest", `Could not find repo: ${DID}`);
const fail = (error: unknown) => async () => {
  throw error;
};

const logs = (t: TestContext) => ({
  warn: t.mock.method(console, "warn", () => {}).mock,
  info: t.mock.method(console, "log", () => {}).mock,
});

test("repo 不在と、1コレクションだけの 400 と、一時的な失敗を分ける", () => {
  assert.equal(isRepoMissing(missing()), true);
  assert.equal(isPermanentListFailure(missing()), false);
  assert.equal(isRepoMissing(new XrpcError("x", 404, "RepoNotFound")), true);

  const bridgy = new XrpcError("x", 400, "InvalidRequest", "tags too long");
  assert.equal(isRepoMissing(bridgy), false);
  assert.equal(isPermanentListFailure(bridgy), true);

  const down = new XrpcError("x", 502, "InternalServerError", "Could not find repo");
  assert.equal(isRepoMissing(down), false);
  assert.equal(isPermanentListFailure(down), false);
});

test("停止中は1時間に1回だけ通し、警告は検知時の1回だけ", async (t) => {
  const { warn, info } = logs(t);
  const watch = new MissingRepoWatch();
  const t0 = 1_000_000;
  assert.equal(watch.claim(DID, t0), true);
  assert.equal(await watch.run(DID, fail(missing()), t0), "halted");
  assert.equal(warn.callCount(), 1);

  let checks = 0;
  // 5秒ごとの tick を3時間ぶん回す。
  for (let now = t0; now <= t0 + 3 * MISSING_REPO_CHECK_MS; now += 5_000) {
    if (!watch.claim(DID, now)) {
      assert.deepEqual(watch.due(now), []);
      continue;
    }
    checks++;
    assert.equal(await watch.run(DID, fail(missing()), now), "halted");
  }
  assert.equal(checks, 3);
  assert.equal(warn.callCount(), 1);
  assert.equal(info.callCount(), 0);
  assert.equal(watch.claim("did:plc:other", t0), true);
});

test("停止中の確認が一時的な失敗なら、停止のまま黙って次を待つ", async (t) => {
  const { warn } = logs(t);
  const watch = new MissingRepoWatch();
  await watch.run(DID, fail(missing()), 0);
  assert.equal(watch.claim(DID, MISSING_REPO_CHECK_MS), true);
  assert.equal(
    await watch.run(DID, fail(new XrpcError("down", 502)), MISSING_REPO_CHECK_MS),
    "halted",
  );
  assert.equal(watch.claim(DID, MISSING_REPO_CHECK_MS + 5_000), false);
  assert.equal(warn.callCount(), 1);
});

test("復活したら1回だけログを出し、通常の巡回に戻る", async (t) => {
  const { info } = logs(t);
  const watch = new MissingRepoWatch();
  const back = async (available: () => void) => available();
  await watch.run(DID, fail(missing()), 0);
  assert.equal(watch.claim(DID, MISSING_REPO_CHECK_MS), true);
  assert.equal(await watch.run(DID, back), "reconciled");
  assert.equal(info.callCount(), 1);
  assert.equal(watch.isHalted(DID), false);
  assert.equal(watch.claim(DID, MISSING_REPO_CHECK_MS + 5_000), true);
  await watch.run(DID, back);
  assert.equal(info.callCount(), 1);
});

test("復活を確かめた後の失敗と、停止していない DID の失敗は、通常の再試行に回す", async (t) => {
  logs(t);
  const watch = new MissingRepoWatch();
  const down = new XrpcError("down", 502);
  await assert.rejects(watch.run(DID, fail(down)), down);
  assert.equal(watch.isHalted(DID), false);

  await watch.run(DID, fail(missing()), 0);
  await assert.rejects(
    watch.run(DID, async (available) => {
      available();
      throw down;
    }),
    down,
  );
  assert.equal(watch.isHalted(DID), false);
});
