import assert from "node:assert/strict";
import test from "node:test";
import { FollowerManager } from "../src/followers.js";
import type { MisskeyFollowing, MisskeyUserDetailed } from "../src/misskey/types.js";
import type { SendJob } from "../src/sendQueue.js";
import { BOT_ID, user } from "./helpers.js";

function setup(options: {
  stored?: string[];
  followers?: MisskeyFollowing[];
  users?: Record<string, MisskeyUserDetailed>;
  /** botたんが実際にフォローしている相手 */
  followedByBot?: string[];
  followingUnavailable?: boolean;
}) {
  const stored = new Set(options.stored ?? []);
  const calls: string[] = [];
  const jobs: SendJob[] = [];
  const manager = new FollowerManager({
    host: "misskey.io",
    botUserId: BOT_ID,
    queue: { enqueue: (job) => jobs.push(job) },
    store: {
      upsert: async (id) => {
        stored.add(id);
      },
      delete: async (id) => {
        stored.delete(id);
      },
      listIds: async () => [...stored],
    },
    api: {
      showUser: async (id) => {
        calls.push(`show ${id}`);
        return options.users?.[id] ?? user({ id, username: id });
      },
      listAllFollowers: async () => options.followers ?? [],
      listAllFollowing: async () => {
        if (options.followingUnavailable) throw new Error("following list unavailable");
        return (options.followedByBot ?? []).map((id) => ({ id: `g-${id}`, followeeId: id }));
      },
      follow: async (id) => {
        calls.push(`follow ${id}`);
      },
      unfollow: async (id) => {
        calls.push(`unfollow ${id}`);
      },
    },
  });
  const flush = async () => {
    for (const job of jobs.splice(0)) await job.run();
  };
  return { manager, stored, calls, flush };
}

const following = (follower: MisskeyUserDetailed): MisskeyFollowing => ({
  id: `f-${follower.id}`,
  followerId: follower.id,
  follower,
});

test("フォローされたらフォローを返して登録する", async () => {
  const { manager, stored, calls, flush } = setup({});
  await manager.onFollowed({ id: "alice", username: "alice", host: "example.com", name: null });
  await flush();
  assert.deepEqual(calls, ["show alice", "follow alice"]);
  assert.deepEqual([...stored], ["misskey.io:alice"]);
  assert.equal(manager.isFollower("alice"), true);
});

test("#nobot の人にはフォローを返さない", async () => {
  const { manager, stored, calls, flush } = setup({
    users: { carol: user({ id: "carol", username: "carol", description: "#nobot" }) },
  });
  await manager.onFollowed({ id: "carol", username: "carol", host: null, name: null });
  await flush();
  assert.deepEqual(calls, ["show carol"]);
  assert.equal(stored.size, 0);
});

test("同期: 外した人はフォローも登録も外し、取りこぼした人は迎える", async () => {
  const { manager, stored, calls, flush } = setup({
    stored: ["misskey.io:alice", "misskey.io:gone"],
    followers: [following(user({ id: "alice" })), following(user({ id: "dave", username: "dave" }))],
    followedByBot: ["alice", "gone"],
  });
  await manager.load();
  await manager.sync();
  await flush();
  assert.deepEqual([...stored].sort(), ["misskey.io:alice", "misskey.io:dave"]);
  assert.deepEqual(calls.sort(), ["follow dave", "unfollow gone"]);
  assert.equal(manager.isFollower("gone"), false);
});

test("同期: 後から #nobot を書いた人は外す", async () => {
  const { manager, stored, calls, flush } = setup({
    stored: ["misskey.io:alice"],
    followers: [following(user({ id: "alice", description: "もう bot はいいや #nobot" }))],
    followedByBot: ["alice"],
  });
  await manager.load();
  await manager.sync();
  await flush();
  assert.equal(stored.size, 0);
  assert.deepEqual(calls, ["unfollow alice"]);
});

test("同期: フォロワー一覧が空で返っても全員を外さない", async () => {
  const ids = ["a", "b", "c", "d", "e", "f"].map((id) => `misskey.io:${id}`);
  const { manager, stored, calls } = setup({ stored: ids, followers: [] });
  await manager.load();
  await manager.sync();
  assert.equal(stored.size, 6);
  assert.deepEqual(calls, []);
});

test("別サーバの登録は読み込まない", async () => {
  const { manager } = setup({ stored: ["misskey.io:alice", "example.com:bob"] });
  await manager.load();
  assert.equal(manager.count, 1);
});

test("同期: 登録済みでもフォローが届いていない人はフォローする（ドライラン明けの取りこぼし）", async () => {
  const { manager, calls, flush } = setup({
    stored: ["misskey.io:alice"],
    followers: [following(user({ id: "alice" }))],
    followedByBot: [],
  });
  await manager.load();
  await manager.sync();
  await flush();
  assert.deepEqual(calls, ["follow alice"]);
});

test("同期: 既にフォローしている人へはフォローを送り直さない", async () => {
  const { manager, calls, flush } = setup({
    stored: ["misskey.io:alice"],
    followers: [following(user({ id: "alice" }))],
    followedByBot: ["alice"],
  });
  await manager.load();
  await manager.sync();
  await flush();
  assert.deepEqual(calls, []);
});

test("同期: フォロー中一覧が取れなくても解除と新規登録を続ける", async () => {
  const { manager, stored, calls, flush } = setup({
    stored: ["misskey.io:alice", "misskey.io:gone", "misskey.io:carol"],
    followers: [
      following(user({ id: "alice" })),
      following(user({ id: "carol", description: "#nobot" })),
      following(user({ id: "dave" })),
    ],
    followingUnavailable: true,
  });
  await manager.load();
  await manager.sync();
  await flush();
  assert.deepEqual([...stored].sort(), ["misskey.io:alice", "misskey.io:dave"]);
  assert.deepEqual(calls, ["unfollow gone", "unfollow carol", "follow dave"]);
  assert.equal(manager.isFollower("gone"), false);
  assert.equal(manager.isFollower("carol"), false);
});

test("登録済みの人がフォローし直したら、改めてフォローを送る", async () => {
  const { manager, stored, calls, flush } = setup({ stored: ["misskey.io:alice"] });
  await manager.load();
  await manager.onFollowed({ id: "alice", username: "alice", host: null, name: null });
  await flush();
  assert.deepEqual(calls, ["show alice", "follow alice"]);
  assert.deepEqual([...stored], ["misskey.io:alice"]);
});
