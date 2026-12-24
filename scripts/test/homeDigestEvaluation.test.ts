import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertStage,
  buildLinePrompt,
  buildOllamaRequestBody,
  conditionalWindows,
  factFlags,
  fixedWindows,
  groupFeatures,
  groupPosts,
  selectGroups,
  type EvalPost,
  type ExtractedData,
  type GroupFeatures,
  type Group,
} from "../homeDigest/core.mts";
import {
  authorActivityQuery,
  excludedCountsQuery,
  extractLinks,
  interactionQueries,
  setPausesTable,
  viewerQueries,
  windowPostsQuery,
} from "../homeDigest/extract.mts";
import {
  assertNoDateParams,
  assertOutsideRepo,
  DEFAULT_DIR,
  labelsFromInteractions,
  runWindow,
} from "../evaluateHomeDigest.mts";

/**
 * #423 ホームリスト要約の事前評価。評価の正しさに効くところ（段階の順番・こっそりの除外・
 * 「拾えた」の数え方・珍しい人の扱い・重い開示・Ollama の options）を固定する。
 * 例文はすべて合成。利用者の投稿を写さない。
 */

const H = 3_600_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (hours: number) => new Date(T0 + hours * H).toISOString();
let seq = 0;
const post = (did: string, hours: number, text: string, extra: Partial<EvalPost> = {}): EvalPost => ({
  uri: `at://${did}/com.suibari.nagi.post/${String(++seq).padStart(4, "0")}`,
  did,
  text,
  indexedAt: at(hours),
  createdAt: at(hours),
  replyRootUri: null,
  replyParentUri: null,
  quoteUri: null,
  images: 0,
  video: false,
  links: [],
  embedding: null,
  ...extra,
});
const notHeavy = () => false;
const grouping = { similarity: 0.6, maxGapMs: 6 * H, crossAuthorLinks: true, isHeavy: notHeavy };

test("3日固定窓: 14日を新しい側から3日ずつ切り、いちばん古い窓だけ短い", () => {
  const windows = fixedWindows(at(0), at(14 * 24));
  assert.equal(windows.length, 5);
  assert.equal(windows[0].start, at(0));
  assert.equal(windows[0].end, at(2 * 24));
  assert.equal(windows.at(-1)!.end, at(14 * 24));
  for (const [i, window] of windows.entries()) if (i) assert.equal(window.start, windows[i - 1].end);
});

test("条件窓: 3時間以上かつ未読1件以上、または未読10件以上で要約ができ、開いた時点で区切る", () => {
  // 1時間後に開いたが、3時間経っておらず未読も10件未満 → 要約はまだ無い（持ち越し）。
  // 5時間後に開いた → 条件を満たす。
  const opens = [at(1), at(5)];
  const posts = [at(0.5), at(2)];
  assert.deepEqual(
    conditionalWindows(at(0), at(24), opens, posts).map((w) => [w.start, w.end]),
    [[at(0), at(5)]],
  );
  // 10件たまれば3時間を待たない。
  const burst = Array.from({ length: 10 }, (_, i) => at(0.1 + i * 0.05));
  assert.equal(conditionalWindows(at(0), at(24), [at(1)], burst).length, 1);
  // 未読が無い区間は要約を作らず、わかったの位置だけ進む。
  assert.deepEqual(
    conditionalWindows(at(0), at(24), [at(4), at(10)], [at(5)]).map((w) => w.start),
    [at(4)],
  );
});

test("グルーピング: 同じ人の同じスレッドと、近い時間の似た話題は1つにまとめ、人はまたがない", () => {
  const a1 = post("did:a", 1, "アニメ1話の感想", { embedding: [1, 0, 0] });
  const a2 = post("did:a", 2, "アニメ2話の感想", { embedding: [0.9, 0.1, 0] });
  const a3 = post("did:a", 2.5, "続き", { replyRootUri: a1.uri, replyParentUri: a1.uri, embedding: [0, 1, 0] });
  const a4 = post("did:a", 30, "アニメ3話", { embedding: [1, 0, 0] }); // 間隔が空きすぎ
  const b1 = post("did:b", 1.5, "アニメの感想", { embedding: [1, 0, 0] }); // 別の人
  const groups = groupPosts([a1, a2, a3, a4, b1], grouping);
  const of = (uri: string) => groups.find((g) => g.postUris.includes(uri))!;
  assert.equal(of(a1.uri), of(a2.uri));
  assert.equal(of(a1.uri), of(a3.uri));
  assert.notEqual(of(a1.uri), of(a4.uri));
  assert.notEqual(of(a1.uri), of(b1.uri));
  assert.equal(of(a1.uri).representativeUri, a1.uri);
});

test("グルーピング: 人をまたいで束ねるのは同じリンク・同じ引用先のときだけ", () => {
  const a = post("did:a", 1, "発売された！", { links: ["https://example.com/game?utm_source=x"] });
  const b = post("did:b", 5, "買った", { links: ["https://www.example.com/game/"] });
  const c = post("did:c", 6, "別の話");
  const groups = groupPosts([a, b, c], grouping);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.find((g) => g.postUris.includes(a.uri))!.authorDids.sort(), ["did:a", "did:b"]);
  assert.equal(groupPosts([a, b], { ...grouping, crossAuthorLinks: false }).length, 2);
});

const features = (over: Partial<GroupFeatures>): GroupFeatures => ({
  rate: 5,
  rare: false,
  rarity: 1 / 6,
  type: 0,
  typeTags: [],
  history: 0,
  interest: 0,
  keywordHit: false,
  ...over,
});
const group = (id: string, did: string): Group => ({
  id,
  authorDids: [did],
  postUris: [id],
  representativeUri: id,
  start: at(0),
  end: at(0),
  heavy: false,
});

test("選別: 5行を上限に1人1行を先に配り、珍しい人は上限を超えても残す", () => {
  const groups = [
    ...Array.from({ length: 4 }, (_, i) => group(`busy-${i}`, "did:busy")),
    ...Array.from({ length: 6 }, (_, i) => group(`p${i}`, `did:p${i}`)),
    group("rare", "did:rare"),
  ];
  const map = new Map(groups.map((g) => [g.id, features(g.id.startsWith("busy") ? { type: 2 } : {})]));
  map.set("rare", features({ rare: true, rarity: 1, rate: 0.1, type: -1 }));
  const chosen = selectGroups(groups, map, { maxLines: 5, interestGates: false });
  assert.equal(chosen.filter((c) => c.group.authorDids[0] === "did:busy").length, 1);
  assert.ok(chosen.some((c) => c.group.id === "rare"));
  assert.equal(chosen.length, 6);
});

test("選別: C は興味の近さで落とさない（並びだけ）。C+ は興味を残す点数にも使う", () => {
  const groups = Array.from({ length: 7 }, (_, i) => group(`g${i}`, `did:${i}`));
  const map = new Map(groups.map((g, i) => [g.id, features({ type: i * 0.1, interest: i === 0 ? 0.99 : 0 })]));
  const c = selectGroups(groups, map, { maxLines: 5, interestGates: false });
  const cPlus = selectGroups(groups, map, { maxLines: 5, interestGates: true });
  assert.ok(!c.some((item) => item.group.id === "g0"));
  assert.ok(cPlus.some((item) => item.group.id === "g0"));
  assert.equal(cPlus[0].group.id, "g0"); // 並びは興味の順
});

test("特徴: 珍しさは窓の開始より前の30日だけで数え、窓の中の投稿は数えない", () => {
  const p = post("did:a", 100, "久しぶり");
  const g = groupPosts([p], grouping)[0];
  const base = {
    windowStart: at(99),
    postsByUri: new Map([[p.uri, p]]),
    interactions: [],
    probes: [],
    keywords: [],
    rareMaxPosts30d: 2,
  };
  const quiet = groupFeatures(g, { ...base, authorActivity: { "did:a": [at(50), at(100), at(101), at(102)] } });
  assert.equal(quiet.rare, true);
  const busy = groupFeatures(g, { ...base, authorActivity: { "did:a": [at(10), at(20), at(30)] } });
  assert.equal(busy.rare, false);
  // やり取り履歴も窓の前の分だけ（正解データの漏れを防ぐ）。
  const after = groupFeatures(g, {
    ...base,
    authorActivity: {},
    interactions: [{ kind: "reaction", subjectUri: p.uri, subjectDid: "did:a", at: at(101) }],
  });
  assert.equal(after.history, 0);
});

test("事実チェック: 材料に無い数字・完了・日付語・ほかの人の名前・URL を拾う", () => {
  const source = ["EO5-5終わらせたら感想をまとめる"];
  assert.deepEqual(factFlags("EO5-5の感想をまとめる予定", source, []), []);
  assert.ok(factFlags("EO5-5をクリア", source, []).includes("completion"));
  assert.ok(factFlags("EO6の話", source, []).includes("new-number"));
  assert.ok(factFlags("昨日の話", source, []).includes("date-word"));
  assert.ok(factFlags("みなとさんと遊んだ話", source, ["みなと"]).includes("other-name"));
  assert.ok(factFlags("example.com を共有", source, []).includes("url"));
});

test("Ollama の本体に num_ctx を入れず、num_predict と temperature は必ず入れる", () => {
  const body = buildOllamaRequestBody("m", "p", 200, 0.3);
  assert.equal("num_ctx" in body.options, false);
  assert.equal(body.options.num_predict, 200);
  assert.equal(body.options.temperature, 0.3);
  assert.equal(body.think, false);
});

test("プロンプト: 指示を先に、投稿の材料をいちばん後ろに置く", () => {
  const prompt = buildLinePrompt([{ id: "g1", author: "x", posts: [{ at: at(0), text: "材料の本文", tags: [] }] }], "配慮ルール");
  assert.ok(prompt.indexOf("配慮ルール") < prompt.indexOf("材料の本文"));
  assert.ok(prompt.trimEnd().endsWith("}\n ]\n}") || prompt.lastIndexOf("材料の本文") > prompt.lastIndexOf("## 決まり"));
});

test("段階の順番: ラベルは run の前だけ。run はラベルの後だけ", () => {
  assert.throws(() => assertStage(undefined, "label"));
  assert.doesNotThrow(() => assertStage("extracted", "label"));
  assert.doesNotThrow(() => assertStage("labeled", "label"));
  assert.throws(() => assertStage("ran", "label"), /run の前/);
  assert.throws(() => assertStage("reported", "label"));
  assert.throws(() => assertStage("extracted", "run"));
  assert.doesNotThrow(() => assertStage("labeled", "run"));
  assert.throws(() => assertStage("labeled", "report"));
  assert.doesNotThrow(() => assertStage("ran", "report"));
});

test("書き出し先: リポジトリの中は拒否し、既定はリポジトリ外", () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  assert.throws(() => assertOutsideRepo(path.join(repo, "docs/evaluations/x"), repo));
  assert.throws(() => assertOutsideRepo(repo, repo));
  assert.doesNotThrow(() => assertOutsideRepo(DEFAULT_DIR, repo));
  assert.ok(DEFAULT_DIR.startsWith(os.homedir()));
});

test("抽出クエリ: Date をパラメータに入れず、日時は ::timestamptz で型を付ける。こっそりのスレッドを外す", () => {
  const w = {
    viewerDid: "did:v",
    botDid: "did:bot",
    members: ["did:a"],
    since: at(0),
    until: at(24),
    mutedActors: [],
    mutedTags: [],
    hiddenPosts: [],
  };
  const queries = [
    ...viewerQueries("did:v"),
    windowPostsQuery(w),
    excludedCountsQuery(w),
    authorActivityQuery(["did:a"], at(0), at(24)),
    ...interactionQueries("did:v", at(0), at(24)),
  ];
  for (const query of queries) {
    assert.doesNotThrow(() => assertNoDateParams(query));
    for (const param of query.params) assert.ok(typeof param === "string" || Array.isArray(param));
    // 時刻のパラメータ（$n）は必ず明示キャストする。
    for (const [i, param] of query.params.entries())
      if (typeof param === "string" && /^\d{4}-\d\d-\d\dT/.test(param))
        assert.match(query.text, new RegExp(`\\$${i + 1}::timestamptz`), `${query.name} $${i + 1}`);
  }
  assert.throws(() => assertNoDateParams({ name: "bad", text: "", params: [new Date() as any] }));
  const posts = windowPostsQuery(w).text;
  assert.match(posts, /not thread_root\.kossori/);
  assert.match(posts, /p\.did <> \$1 and p\.did <> \$2/); // 本人と botたん
  assert.match(posts, /activity_analysis_pauses/);
  assert.match(posts, /operator_actions/);
  for (const query of [authorActivityQuery(["did:a"], at(0), at(24)), ...interactionQueries("did:v", at(0), at(24)).slice(0, 2)])
    assert.match(query.text, /kossori/, query.name);
  // 書き込みの文を含まない。
  for (const query of queries) assert.doesNotMatch(query.text, /\b(insert|update|delete|truncate|alter|drop)\b/i, query.name);
});

test("停止期間の表が無い DB では、停止期間の条件を置かない（止めている人もいない）", () => {
  setPausesTable(false);
  try {
    const w = { viewerDid: "did:v", botDid: "did:bot", members: [], since: at(0), until: at(1), mutedActors: [], mutedTags: [], hiddenPosts: [] };
    for (const query of [windowPostsQuery(w), ...viewerQueries("did:v")]) assert.doesNotMatch(query.text, /activity_analysis_pauses/);
  } finally {
    setPausesTable(true);
  }
});

test("リンク: facet と外部リンク埋め込みから https の URL だけを取る", () => {
  const links = extractLinks(
    [{ features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://a.example/x" }, { $type: "#mention", did: "did:x" }] }],
    { $type: "x#recordWithMedia", media: { external: { uri: "https://b.example/" } } },
  );
  assert.deepEqual(links.sort(), ["https://a.example/x", "https://b.example/"]);
});

const dataset = (posts: EvalPost[]): ExtractedData => ({
  version: 1,
  viewerDid: "did:viewer",
  botDid: "did:bot",
  extractedAt: at(72),
  since: at(0),
  until: at(72),
  members: [
    { did: "did:a", handle: "a.example", displayName: "エー" },
    { did: "did:b", handle: "b.example", displayName: "ビー" },
  ],
  posts,
  authorActivity: {},
  interactions: [],
  viewerPosts: [],
  viewerProbes: [],
  viewerKeywords: [],
  viewerAnalysisPaused: false,
  excluded: {},
});

test("ラベルの代わり: 本人が反応した投稿を must、それ以外を either にする", () => {
  const a = post("did:a", 1, "x");
  const b = post("did:b", 2, "y");
  const data = { ...dataset([a, b]), interactions: [{ kind: "reaction" as const, subjectUri: a.uri, subjectDid: "did:a", at: at(3) }] };
  assert.deepEqual(labelsFromInteractions(data).labels, { [a.uri]: "must", [b.uri]: "either" });
});

test("実行: 重い開示のグループは一言を書かずリンクだけにし、LLM に渡さない。botたんと本人の投稿は要約しない", async () => {
  const heavy = post("did:a", 1, "合成のつらい話");
  const light = post("did:b", 2, "ふつうの話");
  const bot = post("did:bot", 3, "botたんの投稿");
  const own = post("did:viewer", 4, "本人の投稿");
  const prompts: string[] = [];
  const result = await runWindow(
    {
      data: dataset([heavy, light, bot, own]),
      isHeavy: (text) => text.includes("つらい"),
      careRules: "",
      llm: async (prompt) => {
        prompts.push(prompt);
        return { content: JSON.stringify({ lines: [{ id: "g1", text: "ふつうの話" }] }), ms: 1, promptTokens: 10, outputTokens: 5 };
      },
    },
    { id: "w", kind: "fixed", start: at(0), end: at(72) },
    "C",
  );
  assert.equal(result.postCount, 2);
  const heavyLine = result.lines.find((line) => line.postUris.includes(heavy.uri))!;
  assert.equal(heavyLine.generatedBy, "link-only");
  assert.equal(heavyLine.text, "");
  assert.equal(heavyLine.link, heavy.uri);
  assert.ok(prompts.every((prompt) => !prompt.includes("つらい話")));
  assert.equal(result.lines.find((line) => line.postUris.includes(light.uri))!.text, "ふつうの話");
  // 「拾えた」はグループ単位で数える。
  assert.deepEqual(result.coveredUris.sort(), [heavy.uri, light.uri].sort());
});

test("実行: 方式 D は LLM を呼ばない", async () => {
  const p = post("did:a", 1, "画像つきの投稿", { images: 2 });
  const result = await runWindow(
    { data: dataset([p]), isHeavy: notHeavy, careRules: "", llm: async () => assert.fail("D で LLM を呼んだ") },
    { id: "w", kind: "fixed", start: at(0), end: at(72) },
    "D",
  );
  assert.equal(result.llm.calls, 0);
  assert.match(result.lines[0].text, /画像・動画/);
});

test("ラベルの表: 投稿だけを時刻順に出し、本人の反応の有無・グループ・要約は出さない", async () => {
  const { renderLabelPage, sheetRows, nagiThreadUrl } = await import("../homeDigest/labelSheet.mts");
  const late = post("did:a", 5, "あとの投稿");
  const early = post("did:b", 1, "さきの投稿", { images: 1 });
  const data = { ...dataset([late, early]), interactions: [{ kind: "reaction" as const, subjectUri: late.uri, subjectDid: "did:a", at: at(6) }] };
  const rows = sheetRows(data);
  assert.deepEqual(rows.map((row) => row.uri), [early.uri, late.uri]);
  assert.deepEqual(rows[0].tags, ["画像1"]);
  assert.equal(rows[0].author, "ビー");
  assert.equal(nagiThreadUrl("at://did:plc:x/com.suibari.nagi.post/3abc"), "https://nagi.suibari.com/thread/did%3Aplc%3Ax/3abc");
  const page = renderLabelPage(data, { source: "owner", createdAt: at(0), labels: {} }, "tok");
  assert.doesNotMatch(page, /reaction|interacted|coveredUris|groupId/);
});

test("ラベルの表: 本文を HTML として解釈させない", async () => {
  const { renderLabelPage } = await import("../homeDigest/labelSheet.mts");
  const page = renderLabelPage(dataset([post("did:a", 1, "</script><img src=x onerror=alert(1)>")]), { source: "owner", createdAt: at(0), labels: {} }, "tok");
  assert.equal(page.match(/<\/script>/g)?.length, 1); // ページ自身の閉じタグだけ
  assert.match(page, /\\u003c\/script>/);
});

test("ラベルの表: 知らない投稿・ラベルは拒否し、確定は残りがあれば明示したときだけ", async () => {
  const { applyLabel, completeLabels } = await import("../homeDigest/labelSheet.mts");
  const a = post("did:a", 1, "x");
  const b = post("did:b", 2, "y");
  const data = dataset([a, b]);
  const empty = { source: "owner" as const, createdAt: at(0), labels: {} };
  assert.throws(() => applyLabel(empty, data, { uri: "at://did:z/x/y", label: "must" }));
  assert.throws(() => applyLabel(empty, data, { uri: a.uri, label: "maybe" }));
  const one = applyLabel(empty, data, { uri: a.uri, label: "must" });
  assert.deepEqual(one.labels, { [a.uri]: "must" });
  assert.deepEqual(empty.labels, {});
  assert.throws(() => completeLabels(one, data, false), /1 件残って/);
  assert.deepEqual(completeLabels(one, data, true).labels, { [a.uri]: "must", [b.uri]: "either" });
});

test("別枠: 本人へのリプライ・メンション、3行日記、画像付きを見分ける", async () => {
  const { reservedKind } = await import("../homeDigest/core.mts");
  const v = "did:viewer";
  assert.equal(reservedKind(post("did:a", 1, "返信", { replyParentUri: `at://${v}/com.suibari.nagi.post/1` }), v), "to-viewer");
  assert.equal(reservedKind(post("did:a", 1, "@本人", { mentions: [v] }), v), "to-viewer");
  assert.equal(reservedKind(post("did:a", 1, "他人への返信", { replyParentUri: "at://did:b/com.suibari.nagi.post/1" }), v), null);
  assert.equal(reservedKind({ ...post("did:a", 1, "日記"), uri: "at://did:a/com.suibari.trilinesat.diary/3k" }, v), "diary");
  assert.equal(reservedKind(post("did:a", 1, "写真", { images: 1 }), v), "media");
  assert.equal(reservedKind(post("did:a", 1, "動画", { video: true }), v), "media");
  // 画像付きの本人宛ては本人宛てを優先する。
  assert.equal(reservedKind(post("did:a", 1, "写真つき返信", { images: 1, mentions: [v] }), v), "to-viewer");
  assert.equal(reservedKind(post("did:a", 1, "ふつう"), v), null);
});

test("別枠: 5行の上限に数えずに全部載せ、残りから C と同じく5行を選ぶ", async () => {
  const { selectWithReserved } = await import("../homeDigest/core.mts");
  const groups = Array.from({ length: 10 }, (_, i) => group(`g${i}`, `did:${i}`));
  const map = new Map(groups.map((g, i) => [g.id, features({ type: i * 0.1 })]));
  const reserved = new Map([["g0", "media" as const], ["g1", "to-viewer" as const]]);
  const chosen = selectWithReserved(groups, map, reserved, { maxLines: 5, interestGates: false });
  assert.equal(chosen.length, 7);
  assert.deepEqual(chosen.slice(0, 2).map((c) => c.reason), ["to-viewer", "media"]);
  assert.equal(chosen.filter((c) => c.reason === "score").length, 5);
});

test("メンション: facet の mention だけを DID として取る", async () => {
  const { extractMentions } = await import("../homeDigest/extract.mts");
  assert.deepEqual(
    extractMentions([{ features: [{ $type: "app.bsky.richtext.facet#mention", did: "did:plc:x" }, { $type: "app.bsky.richtext.facet#link", uri: "https://a" }] }]),
    ["did:plc:x"],
  );
  assert.deepEqual(extractMentions(null), []);
});

test("実行: 方式 E は本人宛てと画像付きを別枠で載せ、F は LLM を呼ばない", async () => {
  const reply = post("did:a", 1, "本人への返信", { replyParentUri: "at://did:viewer/com.suibari.nagi.post/1" });
  const photo = post("did:b", 2, "写真", { images: 1 });
  const others = Array.from({ length: 8 }, (_, i) => post(i % 2 ? "did:a" : "did:b", 3 + i * 7, `ふつうの話${i}`));
  const data = dataset([reply, photo, ...others]);
  const window = { id: "w", kind: "fixed" as const, start: at(0), end: at(72) };
  const llm = async (prompt: string) => {
    const ids = [...prompt.matchAll(/"id": "(g\d+)"/g)].map((m) => m[1]);
    return { content: JSON.stringify({ lines: ids.map((id) => ({ id, text: "話" })) }), ms: 1, promptTokens: 1, outputTokens: 1 };
  };
  const e = await runWindow({ data, isHeavy: notHeavy, careRules: "", llm }, window, "E");
  assert.ok(e.coveredUris.includes(reply.uri));
  assert.ok(e.coveredUris.includes(photo.uri));
  assert.equal(e.lines.find((line) => line.postUris.includes(reply.uri))!.section, "to-viewer");
  assert.equal(e.lines.filter((line) => line.section === "main").length, 5);
  const f = await runWindow({ data, isHeavy: notHeavy, careRules: "", llm: async () => assert.fail("F で LLM を呼んだ") }, window, "F");
  assert.equal(f.llm.calls, 0);
  assert.deepEqual(f.coveredUris.sort(), e.coveredUris.sort());
});

test("メンション: facet の無い本文の @handle も本人宛てとして拾い、似た handle は拾わない", async () => {
  const { mentionsHandleInText } = await import("../homeDigest/extract.mts");
  assert.ok(mentionsHandleInText("@owner.example さんに贈りました", "owner.example"));
  assert.ok(mentionsHandleInText("ありがとう！@Owner.Example", "owner.example"));
  assert.ok(!mentionsHandleInText("@owner.example.jp さん", "owner.example"));
  assert.ok(!mentionsHandleInText("@xowner.example", "owner.example"));
  assert.ok(!mentionsHandleInText("mail@owner.example", "owner.example"));
  assert.ok(!mentionsHandleInText("owner.example を見た", "owner.example"));
  assert.ok(!mentionsHandleInText("@ownerxexample", "owner.example"));
});

test("別枠 G/H: 画像は創作物と判定されたものだけを別枠にし、空の写真や未判定・動画だけの投稿は本枠で競わせる", async () => {
  const { reservedKind } = await import("../homeDigest/core.mts");
  const drawing = post("did:a", 1, "描いた", { images: 1, creative: true });
  const sky = post("did:b", 2, "空", { images: 1, creative: false });
  const unjudged = post("did:b", 3, "未判定", { images: 1 });
  const video = post("did:a", 4, "動画", { video: true });
  const reply = post("did:a", 5, "返信", { images: 1, creative: false, replyParentUri: "at://did:viewer/com.suibari.nagi.post/1" });
  const opts = { creativeOnly: true };
  assert.equal(reservedKind(drawing, "did:viewer", opts), "creative");
  assert.equal(reservedKind(sky, "did:viewer", opts), null);
  assert.equal(reservedKind(unjudged, "did:viewer", opts), null);
  assert.equal(reservedKind(video, "did:viewer", opts), null);
  assert.equal(reservedKind(reply, "did:viewer", opts), "to-viewer");
  assert.equal(reservedKind(sky, "did:viewer"), "media");

  const others = Array.from({ length: 8 }, (_, i) => post(i % 2 ? "did:a" : "did:b", 6 + i * 7, `ふつうの話${i}`));
  const data = dataset([drawing, sky, ...others]);
  const window = { id: "w", kind: "fixed" as const, start: at(0), end: at(72) };
  const llm = async (prompt: string) => {
    const ids = [...prompt.matchAll(/"id": "(g\d+)"/g)].map((m) => m[1]);
    return { content: JSON.stringify({ lines: ids.map((id) => ({ id, text: "話" })) }), ms: 1, promptTokens: 1, outputTokens: 1 };
  };
  const g = await runWindow({ data, isHeavy: notHeavy, careRules: "", llm }, window, "G");
  assert.equal(g.lines.find((line) => line.postUris.includes(drawing.uri))!.section, "creative");
  assert.ok(!g.lines.some((line) => line.section === "media"));
  assert.equal(g.lines.filter((line) => line.section === "main").length, 5);
  const h = await runWindow({ data, isHeavy: notHeavy, careRules: "", llm: async () => assert.fail("H で LLM を呼んだ") }, window, "H");
  assert.equal(h.llm.calls, 0);
  assert.deepEqual(h.coveredUris.sort(), g.coveredUris.sort());
});
