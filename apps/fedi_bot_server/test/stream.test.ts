import assert from "node:assert/strict";
import test from "node:test";
import { MisskeyStream } from "../src/misskey/stream.js";

test("main チャンネルのリアクション通知だけを onReaction に渡す", () => {
  let reactions = 0;
  const stream = new MisskeyStream("https://misskey.example", "token", {
    onNote: () => {},
    onFollowed: () => {},
    onReconnect: () => {},
    onReaction: () => {
      reactions += 1;
    },
  });
  // 接続せずに受信処理だけを試す
  const dispatch = (body: unknown) =>
    (stream as unknown as { dispatch(raw: string): void }).dispatch(
      JSON.stringify({ type: "channel", body }),
    );
  dispatch({ id: "main", type: "notification", body: { type: "reaction", reaction: "👍" } });
  dispatch({ id: "main", type: "notification", body: { type: "follow" } });
  dispatch({ id: "home", type: "notification", body: { type: "reaction" } });
  assert.equal(reactions, 1);
});
