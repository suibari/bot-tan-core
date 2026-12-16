import assert from "node:assert/strict";
import test from "node:test";
import { NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { RateLimitStats } from "../src/middleware/rateLimitStats.js";

const PREFIX = "[INFO][RATE_LIMIT] ";
const parse = (line: string) => {
  assert.ok(line.startsWith(PREFIX));
  return JSON.parse(line.slice(PREFIX.length));
};
const general = (key: string, nsid: string, verified = true) => ({
  bucket: "general" as const,
  key,
  verified,
  path: `/${nsid}`,
});

test("summarizes 429s per anonymized viewer and endpoint in one line", () => {
  const lines: string[] = [];
  const stats = new RateLimitStats((line) => lines.push(line));
  stats.record(general("192.0.2.1", NAGI.getProfile, false));
  stats.record(general("did:plc:alice", NAGI.getTimeline));
  stats.record(general("did:plc:alice", NAGI.getTimeline));
  stats.record(general("did:plc:alice", NAGI.getProfile));
  stats.flush();

  assert.equal(lines.length, 1);
  const summary = parse(lines[0]!);
  assert.equal(summary.total, 4);
  assert.equal(summary.verifiedViewers, 1);
  assert.equal(summary.ipViewers, 1);
  assert.deepEqual(summary.buckets, { general: 4 });
  assert.deepEqual(summary.endpoints, { [NAGI.getTimeline]: 2, [NAGI.getProfile]: 2 });
  assert.deepEqual(
    summary.top.map(({ by, count }: { by: string; count: number }) => ({ by, count })),
    [{ by: "did", count: 3 }, { by: "ip", count: 1 }],
  );
  assert.match(summary.top[0].viewer, /^[0-9a-f]{12}$/);
});

test("never logs the DID, the IP or an unknown path", () => {
  const lines: string[] = [];
  const stats = new RateLimitStats((line) => lines.push(line));
  stats.record(general("did:plc:alice", "did:plc:alice\n[ERROR] forged"));
  stats.record(general("192.0.2.1", NAGI.getTimeline, false));
  stats.flush();
  assert.doesNotMatch(lines[0]!, /alice|192\.0\.2\.1|forged|\n/);
  assert.equal(parse(lines[0]!).endpoints.other, 1);
});

test("the anonymized ID differs between processes", () => {
  const ids = [0, 1].map(() => {
    let line = "";
    const stats = new RateLimitStats((value) => (line = value));
    stats.record(general("did:plc:alice", NAGI.getTimeline));
    stats.flush();
    return parse(line).top[0].viewer;
  });
  assert.notEqual(ids[0], ids[1]);
});

test("logs nothing without 429s and starts over after each summary", async () => {
  const lines: string[] = [];
  let logged = () => {};
  const done = new Promise<void>((resolve) => (logged = resolve));
  const stats = new RateLimitStats((line) => {
    lines.push(line);
    logged();
  }, 10);
  stats.flush();
  assert.equal(lines.length, 0);
  stats.record(general("did:plc:alice", NAGI.getTimeline));
  // 集計の timer は unref なので、待つ間は別の timer でプロセスを保つ。
  const keepAlive = setTimeout(() => {}, 5_000);
  await done;
  clearTimeout(keepAlive);
  assert.equal(parse(lines[0]!).total, 1);
  stats.flush();
  assert.equal(lines.length, 1);
});

test("bounds the number of viewers and the size of the line", () => {
  const lines: string[] = [];
  const stats = new RateLimitStats((line) => lines.push(line));
  for (let i = 0; i < 1_005; i++) stats.record(general(`ip${i}`, NAGI.getTimeline, false));
  stats.flush();
  const summary = parse(lines[0]!);
  assert.equal(summary.total, 1_005);
  assert.equal(summary.ipViewers, 1_000);
  assert.equal(summary.untracked, 5);
  assert.equal(summary.top.length, 10);
});
