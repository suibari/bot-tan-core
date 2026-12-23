import assert from "node:assert/strict";
import test from "node:test";
import { VideoSelectionFeature, videoSelectionReply } from "../src/features/VideoSelectionFeature.js";
import { detectFeatureIntentsByKeyword, featureIntentCandidates, type FeatureIntent } from "../src/features/featureIntent.js";

const called = (text: string) => ({ text, isReplyOrMentionToMe: true, isCommunityMember: false });

const event = (text: string, langs = ["ja"]) =>
  ({
    did: "did:plc:alice",
    commit: { cid: "bafy", collection: "app.bsky.feed.post", rkey: "3abc", record: { text, langs, createdAt: "" } },
  }) as any;

const context = (...intents: FeatureIntent[]) =>
  ({ featureIntents: async () => ({ detector: "regex", intents: new Set(intents) }) }) as any;

function harness() {
  const order: string[] = [];
  const settings: Array<[string, boolean]> = [];
  const replies: string[] = [];
  const feature = new VideoSelectionFeature({
    setEnabled: async (did, enabled) => {
      order.push("set");
      settings.push([did, enabled]);
    },
    reply: (async (_event: any, options: any) => {
      await options.beforePublish?.();
      order.push("reply");
      replies.push(options.generateText);
      return true;
    }) as any,
  });
  return { feature, order, settings, replies };
}

test("動画選出の依頼文: 呼ばれていればコミュニティ外でも候補になる。止める語と戻す語は重ならない", () => {
  assert.deepEqual([...detectFeatureIntentsByKeyword(called("botたん、動画に選ばないで")).intents], ["video_selection_off"]);
  assert.deepEqual([...detectFeatureIntentsByKeyword(called("やっぱり動画に選んでいいよ")).intents], ["video_selection_on"]);
  assert.deepEqual(
    [...detectFeatureIntentsByKeyword({ ...called("動画に選ばないで"), isReplyOrMentionToMe: false }).intents],
    [],
  );
  const candidates = featureIntentCandidates(called("わたしの投稿は紹介しないでほしいな"));
  assert.ok(candidates.includes("video_selection_off"));
  assert.ok(candidates.includes("video_selection_on"));
});

test("止める依頼で設定を OFF にしてから返事をする", async () => {
  const { feature, order, settings, replies } = harness();
  assert.equal(await feature.shouldHandle(event("動画に選ばないで"), {} as any, context("video_selection_off")), true);
  await feature.handle(event("動画に選ばないで"), {} as any, context("video_selection_off"));
  assert.deepEqual(settings, [["did:plc:alice", false]]);
  assert.deepEqual(order, ["set", "reply"]);
  assert.equal(replies[0], videoSelectionReply(false, "日本語"));
  assert.match(replies[0], /Nagi の投稿も同じ/);
});

test("戻す依頼で ON にする。両方の語があれば止めるほうを優先する", async () => {
  const on = harness();
  await on.feature.handle(event("feature me in videos", ["en"]), {} as any, context("video_selection_on"));
  assert.deepEqual(on.settings, [["did:plc:alice", true]]);
  assert.equal(on.replies[0], videoSelectionReply(true, "English"));

  const both = harness();
  await both.feature.handle(event("…"), {} as any, context("video_selection_on", "video_selection_off"));
  assert.deepEqual(both.settings, [["did:plc:alice", false]]);
});

test("ほかの依頼では動かない", async () => {
  const { feature } = harness();
  assert.equal(await feature.shouldHandle(event("占って"), {} as any, context("fortune")), false);
});
