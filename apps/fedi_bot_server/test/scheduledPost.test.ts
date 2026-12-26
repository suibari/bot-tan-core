import assert from "node:assert/strict";
import test from "node:test";
import { publishFediScheduledPost } from "../src/scheduledPost.js";

test("定期ポストを public で出し、ノート ID を uri と cid の両方で返す", async () => {
  const posted: string[] = [];
  const outcome = await publishFediScheduledPost(
    { kind: "morning", text: "おはよう @bob\n\n#全肯定質問コーナー" },
    {
      createPublicNote: async (text) => {
        posted.push(text);
        return "note-1";
      },
    },
  );
  assert.deepEqual(outcome, { status: 200, body: { uri: "note-1", cid: "note-1" } });
  // ハッシュタグは残し、メンションは無効にする
  assert.deepEqual(posted, ["おはよう ＠bob\n\n#全肯定質問コーナー"]);
});

test("ひとりごと・本文なしは受け付けない", async () => {
  const deps = { createPublicNote: async () => "never" };
  assert.equal((await publishFediScheduledPost({ kind: "monologue", text: "x" }, deps)).status, 400);
  assert.equal((await publishFediScheduledPost({ kind: "morning", text: "  " }, deps)).status, 400);
  assert.equal((await publishFediScheduledPost({}, deps)).status, 400);
});

test("ドライランでは仮の ID を返す", async () => {
  const outcome = await publishFediScheduledPost(
    { kind: "good-night", text: "おやすみ" },
    { createPublicNote: async () => undefined, now: () => 42 },
  );
  assert.deepEqual(outcome, { status: 200, body: { uri: "dry-run-42", cid: "dry-run-42" } });
});

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);
const sprite = {
  dataBase64: png.toString("base64"),
  mimeType: "image/png",
  width: 1200,
  height: 675,
  alt: "いまの全肯定botたんのドット絵。起きた",
};
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(4)]);
const nightVideo = { uri: "at://did:plc:bot/app.bsky.feed.post/3video", cid: "post-cid" };

function recorder(overrides: Partial<Parameters<typeof publishFediScheduledPost>[1]> = {}) {
  const calls: string[] = [];
  const uploads: any[] = [];
  const notes: { text: string; fileIds?: string[] }[] = [];
  const deps: Parameters<typeof publishFediScheduledPost>[1] = {
    uploadFile: async (file) => {
      calls.push("upload");
      uploads.push(file);
      return { id: "file-1" };
    },
    fetchNightVideo: async (video) => {
      calls.push(`fetch:${video.uri}`);
      return { data: mp4, mimeType: "video/mp4", alt: "夜の動画" };
    },
    createPublicNote: async (text, fileIds) => {
      calls.push("note");
      notes.push({ text, ...(fileIds ? { fileIds } : {}) });
      return "note-1";
    },
    now: () => 7,
    ...overrides,
  };
  return { deps, calls, uploads, notes };
}

for (const kind of ["morning", "whimsical"] as const) {
  test(`${kind}：画像を先にドライブへ上げ、その fileIds を付けて public で出す`, async () => {
    const { deps, calls, uploads, notes } = recorder();
    const outcome = await publishFediScheduledPost({ kind, text: "おはよう", image: sprite, nightVideo }, deps);
    assert.deepEqual(outcome, { status: 200, body: { uri: "note-1", cid: "note-1" } });
    // おはよう・気まぐれには動画を付けない
    assert.deepEqual(calls, ["upload", "note"]);
    assert.deepEqual(uploads, [{
      data: png, name: `bottan-${kind}-7.png`, mimeType: "image/png", comment: sprite.alt,
    }]);
    assert.deepEqual(notes, [{ text: "おはよう", fileIds: ["file-1"] }]);
  });
}

test("アップロードに失敗しても本文だけで出す", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { deps, notes } = recorder({ uploadFile: async () => { throw new Error("drive full"); } });
  const outcome = await publishFediScheduledPost({ kind: "morning", text: "おはよう", image: sprite }, deps);
  assert.equal(outcome.status, 200);
  assert.deepEqual(notes, [{ text: "おはよう" }]);
});

test("ドライランでは上げずに本文だけ（仮の ID）", async () => {
  const { deps, notes } = recorder({ uploadFile: async () => undefined, createPublicNote: async (text, fileIds) => {
    notes.push({ text, ...(fileIds ? { fileIds } : {}) });
    return undefined;
  } });
  const outcome = await publishFediScheduledPost({ kind: "whimsical", text: "やあ", image: sprite }, deps);
  assert.deepEqual(outcome, { status: 200, body: { uri: "dry-run-7", cid: "dry-run-7" } });
  assert.deepEqual(notes, [{ text: "やあ" }]);
});

test("形式・署名・大きさが合わない画像は上げずに本文だけで出す", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const image of [
    { ...sprite, mimeType: "image/svg+xml" },
    { ...sprite, dataBase64: Buffer.from("<svg/>").toString("base64") },
    { ...sprite, mimeType: "image/jpeg" },
    { ...sprite, dataBase64: Buffer.concat([png, Buffer.alloc(1_500_000)]).toString("base64") },
    { ...sprite, dataBase64: "not base64!!" },
    "string",
  ]) {
    const { deps, calls } = recorder();
    assert.equal((await publishFediScheduledPost({ kind: "morning", text: "おはよう", image }, deps)).status, 200);
    assert.deepEqual(calls, ["note"]);
  }
});

/** 上げた順に file-1, file-2… を返す recorder */
function numberedRecorder(overrides: Partial<Parameters<typeof publishFediScheduledPost>[1]> = {}) {
  let n = 0;
  const r = recorder(overrides);
  const base = r.deps.uploadFile!;
  if (!overrides.uploadFile) {
    r.deps.uploadFile = async (file) => {
      await base(file);
      return { id: `file-${++n}` };
    };
  }
  return r;
}

const nightUpload = {
  data: mp4, name: "bottan-night-7.mp4", mimeType: "video/mp4", comment: "夜の動画", timeoutMs: 300_000,
};
const sleepSpriteUpload = { data: png, name: "bottan-good-night-7.png", mimeType: "image/png", comment: sprite.alt };

test("おやすみ：いまのbotたんの1枚絵（寝姿）→ 夜の動画の順に上げ、その順で fileIds を付けて出す", async () => {
  const { deps, calls, uploads, notes } = numberedRecorder();
  const outcome = await publishFediScheduledPost(
    { kind: "good-night", text: "おやすみ", nightVideo, image: sprite },
    deps,
  );
  assert.equal(outcome.status, 200);
  assert.deepEqual(calls, ["upload", `fetch:${nightVideo.uri}`, "upload", "note"]);
  assert.deepEqual(uploads, [sleepSpriteUpload, nightUpload]);
  assert.deepEqual(notes, [{ text: "おやすみ", fileIds: ["file-1", "file-2"] }]);
});

test("おやすみ：絵の無い日は動画だけ、動画の無い日は絵だけ", async () => {
  const videoOnly = numberedRecorder();
  await publishFediScheduledPost({ kind: "good-night", text: "おやすみ", nightVideo }, videoOnly.deps);
  assert.deepEqual(videoOnly.uploads, [nightUpload]);
  assert.deepEqual(videoOnly.notes, [{ text: "おやすみ", fileIds: ["file-1"] }]);

  const imageOnly = numberedRecorder();
  await publishFediScheduledPost({ kind: "good-night", text: "おやすみ", image: sprite }, imageOnly.deps);
  assert.deepEqual(imageOnly.calls, ["upload", "note"]);
  assert.deepEqual(imageOnly.uploads, [sleepSpriteUpload]);
  assert.deepEqual(imageOnly.notes, [{ text: "おやすみ", fileIds: ["file-1"] }]);
});

test("おやすみ：動画を取れない・上げられない日は絵だけ、絵が不正・上げられない日は動画だけで出す", async (t) => {
  t.mock.method(console, "warn", () => {});
  const fetchFails = numberedRecorder({ fetchNightVideo: async () => { throw new Error("not in the bot's repo"); } });
  await publishFediScheduledPost({ kind: "good-night", text: "おやすみ", nightVideo, image: sprite }, fetchFails.deps);
  assert.deepEqual(fetchFails.calls, ["upload", "note"]);
  assert.deepEqual(fetchFails.notes, [{ text: "おやすみ", fileIds: ["file-1"] }]);

  // 動画のアップロードだけが落ちる
  const videoUploadFails = recorder({
    uploadFile: async (file) => {
      if (file.mimeType === "video/mp4") throw new Error("too large");
      return { id: "image-id" };
    },
  });
  await publishFediScheduledPost({ kind: "good-night", text: "おやすみ", nightVideo, image: sprite }, videoUploadFails.deps);
  assert.deepEqual(videoUploadFails.notes, [{ text: "おやすみ", fileIds: ["image-id"] }]);

  // 絵のアップロードだけが落ちる
  const imageUploadFails = recorder({
    uploadFile: async (file) => {
      if (file.mimeType !== "video/mp4") throw new Error("drive full");
      return { id: "video-id" };
    },
  });
  await publishFediScheduledPost({ kind: "good-night", text: "おやすみ", nightVideo, image: sprite }, imageUploadFails.deps);
  assert.deepEqual(imageUploadFails.notes, [{ text: "おやすみ", fileIds: ["video-id"] }]);

  // 絵が不正（SVG）なら上げずに動画だけ
  const badImage = numberedRecorder();
  await publishFediScheduledPost(
    { kind: "good-night", text: "おやすみ", nightVideo, image: { ...sprite, mimeType: "image/svg+xml" } },
    badImage.deps,
  );
  assert.deepEqual(badImage.uploads, [nightUpload]);
  assert.deepEqual(badImage.notes, [{ text: "おやすみ", fileIds: ["file-1"] }]);
});

test("おやすみ：絵も動画も上げられない日・どちらも無い日は本文だけで public に出す", async (t) => {
  t.mock.method(console, "warn", () => {});
  const allFail = recorder({ uploadFile: async () => { throw new Error("drive full"); } });
  await publishFediScheduledPost({ kind: "good-night", text: "おやすみ", nightVideo, image: sprite }, allFail.deps);
  assert.deepEqual(allFail.notes, [{ text: "おやすみ" }]);

  const fetchFails = recorder({ fetchNightVideo: async () => { throw new Error("gone") } });
  await publishFediScheduledPost({ kind: "good-night", text: "おやすみ", nightVideo }, fetchFails.deps);
  assert.deepEqual(fetchFails.calls, ["note"]);
  assert.deepEqual(fetchFails.notes, [{ text: "おやすみ" }]);

  // 動画の無い日はそもそも取りに行かない
  const none = recorder();
  await publishFediScheduledPost({ kind: "good-night", text: "おやすみ" }, none.deps);
  assert.deepEqual(none.calls, ["note"]);
});

test("ドライラン：おやすみでも上げずに本文だけ（仮の ID）", async () => {
  const { deps, notes } = recorder({
    uploadFile: async () => undefined,
    createPublicNote: async (text, fileIds) => {
      notes.push({ text, ...(fileIds ? { fileIds } : {}) });
      return undefined;
    },
  });
  const outcome = await publishFediScheduledPost({ kind: "good-night", text: "おやすみ", nightVideo, image: sprite }, deps);
  assert.deepEqual(outcome, { status: 200, body: { uri: "dry-run-7", cid: "dry-run-7" } });
  assert.deepEqual(notes, [{ text: "おやすみ" }]);
});

test("本番の配線：アップロードとノートを同じ列に並べ、添付の有無にかかわらず public で出す", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { scheduledPostDeps } = await import("../src/scheduledPost.js");
  const order: string[] = [];
  const created: any[] = [];
  const queue = {
    enqueueAndWait: async <T>(label: string, run: () => Promise<T>) => {
      order.push(label);
      return run();
    },
  };
  for (const uploadOk of [true, false]) {
    const api = {
      uploadFile: async () => {
        if (!uploadOk) throw new Error("drive full");
        return { id: "file-9" };
      },
      createNote: async (input: any) => {
        created.push(input);
        return { createdNote: { id: "note-9" } };
      },
    };
    await publishFediScheduledPost(
      { kind: "morning", text: "おはよう", image: sprite },
      scheduledPostDeps({ api: api as any, queue: queue as any, botDid: "did:plc:bot" }),
    );
  }
  assert.deepEqual(order, ["scheduled media", "scheduled post", "scheduled media", "scheduled post"]);
  assert.deepEqual(created, [
    { text: "おはよう", visibility: "public", fileIds: ["file-9"] },
    { text: "おはよう", visibility: "public" },
  ]);
});
