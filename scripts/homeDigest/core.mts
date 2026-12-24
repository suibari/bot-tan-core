/**
 * ホームリスト要約（botたんのまとめ）の事前評価（#423）の、DB にも Ollama にも触らない部分。
 *
 * 窓の切り方・グルーピング・選別・機械的な事実チェック・集計をここに置き、
 * scripts/test/homeDigestEvaluation.test.ts で固定する。CLI は evaluateHomeDigest.mts。
 *
 * 決まりごと（#423 のオーナー決定）:
 * - こっそり投稿は抽出の SQL で外す。ここへは来ない前提で、件数にも数えない。
 * - botたんと閲覧者本人の投稿は要約しない（extract で外す。ここでも二重に外す）。
 * - 「拾えた」は、その投稿が属するグループが要約に載ったかで数える。
 * - 珍しい人（めったに投稿しない人）のグループは、5行の上限を超えても残す。
 * - 重い開示（病気・死別・希死念慮など）のグループは、一言を書かずリンクだけにする。LLM にも渡さない。
 * - 興味の近さは「落とすかどうか」には使わず、並びにだけ使う（方式 C）。混ぜた版を C+ として比べる。
 */

export type Stage = "extracted" | "labeled" | "ran" | "reported";
export const STAGE_ORDER: readonly Stage[] = ["extracted", "labeled", "ran", "reported"];

export type EvalPost = {
  uri: string;
  did: string;
  text: string;
  /** ISO 8601。並びと窓はすべて indexedAt で決める（ホームTLと同じ）。 */
  indexedAt: string;
  createdAt: string;
  replyRootUri: string | null;
  replyParentUri: string | null;
  quoteUri: string | null;
  images: number;
  video: boolean;
  /** 本文の facet と外部リンク埋め込みから取った https?:// の URL。 */
  links: string[];
  embedding: number[] | null;
  /** facet のメンション先の DID。古い data.json には無い（mentions.json で補う）。 */
  mentions?: string[];
  /** 画像が創作物と判定されたか（方式 G/H 用。creative.json で補う。判定していない投稿は undefined）。 */
  creative?: boolean;
};

export type EvalActor = { did: string; handle: string; displayName: string };

export type Interaction = {
  kind: "reaction" | "reply" | "quote";
  subjectUri: string;
  /** subjectUri の作者。at://<did>/... から取る。 */
  subjectDid: string;
  at: string;
};

export type ExtractedData = {
  version: 1;
  viewerDid: string;
  botDid: string;
  extractedAt: string;
  since: string;
  until: string;
  members: EvalActor[];
  posts: EvalPost[];
  /** メンバーごとの投稿時刻（珍しさの計算用。本文は持たない）。 */
  authorActivity: Record<string, string[]>;
  interactions: Interaction[];
  /** 閲覧者本人の投稿。埋め込み（興味の近さ）と、Nagi を開いた時刻の代わりに使う。 */
  viewerPosts: { indexedAt: string; embedding: number[] | null }[];
  viewerProbes: number[][];
  viewerKeywords: string[];
  viewerAnalysisPaused: boolean;
  /** SQL で外した件数（内容は持たない）。 */
  excluded: Record<string, number>;
};

export type Label = "must" | "want" | "either";
export type LabelFile = {
  /** owner: 本人が要約を見る前に付けた。interactions: 実際のリアクション・返信・引用から機械的に付けた。 */
  source: "owner" | "interactions";
  createdAt: string;
  labels: Record<string, Label>;
};

// ---------------------------------------------------------------------------
// 窓
// ---------------------------------------------------------------------------

export type EvalWindow = { id: string; kind: "fixed" | "conditional"; start: string; end: string };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ms = (iso: string) => new Date(iso).getTime();
const iso = (time: number) => new Date(time).toISOString();

/** until から遡って days 日ずつ。最後（いちばん古い側）の窓は短くなることがある。 */
export function fixedWindows(since: string, until: string, days = 3): EvalWindow[] {
  const windows: EvalWindow[] = [];
  let end = ms(until);
  const start = ms(since);
  let index = 0;
  while (end > start) {
    const begin = Math.max(start, end - days * DAY);
    windows.push({ id: `fixed-${index++}`, kind: "fixed", start: iso(begin), end: iso(end) });
    end = begin;
  }
  return windows.reverse();
}

/**
 * 条件窓。閲覧者が Nagi を開いた時刻（本人の投稿・リアクションの時刻で代用）を「わかった」とみなし、
 * そこから次に開いた時刻までに #423 の条件（3時間以上かつ未読1件以上、または未読10件以上）を
 * 満たしていたら、その間の投稿で1つの要約ができる。満たさなければ次の区間へ持ち越す。
 *
 * 開いた時刻どうしが近すぎる（minGapMs 未満）ものは1回とみなす。
 */
export function conditionalWindows(
  since: string,
  until: string,
  opens: readonly string[],
  postTimes: readonly string[],
  opts: { minElapsedMs?: number; minUnread?: number; burstUnread?: number; minGapMs?: number } = {},
): EvalWindow[] {
  const minElapsed = opts.minElapsedMs ?? 3 * HOUR;
  const minUnread = opts.minUnread ?? 1;
  const burst = opts.burstUnread ?? 10;
  const minGap = opts.minGapMs ?? 30 * 60_000;
  const start = ms(since);
  const stop = ms(until);
  const times = postTimes.map(ms).sort((a, b) => a - b);
  const sortedOpens = [...new Set(opens.map(ms))]
    .filter((time) => time > start && time <= stop)
    .sort((a, b) => a - b);
  const merged: number[] = [];
  for (const time of sortedOpens) {
    if (!merged.length || time - merged[merged.length - 1] >= minGap) merged.push(time);
  }
  const windows: EvalWindow[] = [];
  let ack = start;
  let index = 0;
  for (const open of merged) {
    const unread = times.filter((time) => time > ack && time <= open);
    if (!unread.length) {
      ack = open;
      continue;
    }
    // 要約ができる時刻 = 条件を最初に満たした時刻。開いた時点までにできていれば見せる。
    const burstAt = unread.length >= burst ? unread[burst - 1] : Infinity;
    const elapsedAt = Math.max(ack + minElapsed, unread[minUnread - 1] ?? Infinity);
    const readyAt = Math.min(burstAt, elapsedAt);
    if (readyAt > open) continue; // まだ要約ができていない。わかったも押されない。
    windows.push({ id: `cond-${index++}`, kind: "conditional", start: iso(ack), end: iso(open) });
    ack = open;
  }
  return windows;
}

export function postsInWindow(posts: readonly EvalPost[], window: EvalWindow): EvalPost[] {
  const start = ms(window.start);
  const end = ms(window.end);
  return posts
    .filter((post) => ms(post.indexedAt) > start && ms(post.indexedAt) <= end)
    .sort((a, b) => ms(a.indexedAt) - ms(b.indexedAt) || a.uri.localeCompare(b.uri));
}

// ---------------------------------------------------------------------------
// グルーピング（人 × 話題 × 時間）
// ---------------------------------------------------------------------------

export type Group = {
  id: string;
  authorDids: string[];
  postUris: string[];
  representativeUri: string;
  start: string;
  end: string;
  /** 重い開示を含む。一言を書かずリンクだけにする。 */
  heavy: boolean;
};

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** 比較用に URL を揃える。末尾のスラッシュ・フラグメント・utm_* を落とす。 */
export function normalizeLink(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (key.startsWith("utm_")) parsed.searchParams.delete(key);
    }
    parsed.hostname = parsed.hostname.replace(/^www\./, "");
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return url;
  }
}

class UnionFind {
  private parent: number[];
  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }
  find(i: number): number {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]];
      i = this.parent[i];
    }
    return i;
  }
  union(a: number, b: number) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}

export type GroupingOptions = {
  /** 同じ人の投稿どうしを同じ話題とみなす埋め込みの cosine 類似度。 */
  similarity: number;
  /** 同じ話題とみなす投稿間の最大の間隔。 */
  maxGapMs: number;
  /** 人をまたいで束ねるのは、同じリンク・同じ引用先のときだけ。false なら束ねない。 */
  crossAuthorLinks: boolean;
  isHeavy: (text: string) => boolean;
};

/** 人ごとに1グループ（方式 A）。 */
export function groupByAuthor(posts: readonly EvalPost[], isHeavy: (text: string) => boolean): Group[] {
  const byAuthor = new Map<string, EvalPost[]>();
  for (const post of posts) byAuthor.set(post.did, [...(byAuthor.get(post.did) ?? []), post]);
  return [...byAuthor.values()].map((items) => buildGroup(items, isHeavy));
}

export function groupPosts(posts: readonly EvalPost[], opts: GroupingOptions): Group[] {
  const list = [...posts].sort((a, b) => ms(a.indexedAt) - ms(b.indexedAt) || a.uri.localeCompare(b.uri));
  const uf = new UnionFind(list.length);
  const threadKey = (post: EvalPost) => `${post.did} ${post.replyRootUri ?? post.uri}`;
  const byThread = new Map<string, number>();
  const byLink = new Map<string, number>();
  list.forEach((post, i) => {
    // 同じ人の同じスレッド（連投・返信の続き）は1つ。
    const key = threadKey(post);
    if (byThread.has(key)) uf.union(byThread.get(key)!, i);
    else byThread.set(key, i);
    // 自分の投稿への返信で続けた連投は、ルートが自分の投稿なので上で束ねられる。
    for (const link of opts.crossAuthorLinks ? linkKeys(post) : []) {
      if (byLink.has(link)) uf.union(byLink.get(link)!, i);
      else byLink.set(link, i);
    }
  });
  // 同じ人・近い時間・似た話題（単連結）。
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (ms(b.indexedAt) - ms(a.indexedAt) > opts.maxGapMs) break;
      if (a.did !== b.did || !a.embedding || !b.embedding) continue;
      if (cosine(a.embedding, b.embedding) >= opts.similarity) uf.union(i, j);
    }
  }
  const buckets = new Map<number, EvalPost[]>();
  list.forEach((post, i) => {
    const root = uf.find(i);
    buckets.set(root, [...(buckets.get(root) ?? []), post]);
  });
  return [...buckets.values()].map((items) => buildGroup(items, opts.isHeavy));
}

/** 人をまたいで束ねてよい手がかり。同じ外部リンクと同じ引用先。 */
function linkKeys(post: EvalPost): string[] {
  return [
    ...post.links.map((link) => `link ${normalizeLink(link)}`),
    ...(post.quoteUri ? [`quote ${post.quoteUri}`] : []),
  ];
}

function buildGroup(items: EvalPost[], isHeavy: (text: string) => boolean): Group {
  const sorted = [...items].sort((a, b) => ms(a.indexedAt) - ms(b.indexedAt) || a.uri.localeCompare(b.uri));
  // 代表はスレッドの頭（返信でない最初の投稿）。無ければ最初の投稿。
  const representative = sorted.find((post) => !post.replyParentUri) ?? sorted[0];
  return {
    id: `g:${representative.uri}`,
    authorDids: [...new Set(sorted.map((post) => post.did))],
    postUris: sorted.map((post) => post.uri),
    representativeUri: representative.uri,
    start: sorted[0].indexedAt,
    end: sorted[sorted.length - 1].indexedAt,
    heavy: sorted.some((post) => isHeavy(post.text)),
  };
}

// ---------------------------------------------------------------------------
// 選別（方式 C / C+ / D）
// ---------------------------------------------------------------------------

export type GroupFeatures = {
  /** 窓の開始前30日の、その人の1日あたりの投稿数（グループの作者のうち最小）。 */
  rate: number;
  rare: boolean;
  rarity: number;
  type: number;
  typeTags: string[];
  history: number;
  interest: number;
  keywordHit: boolean;
};

export type FeatureContext = {
  windowStart: string;
  postsByUri: ReadonlyMap<string, EvalPost>;
  authorActivity: Readonly<Record<string, readonly string[]>>;
  interactions: readonly Interaction[];
  /** 窓の開始より前の、閲覧者本人の投稿の埋め込み（新しい順、最大10件）と Bluesky 由来の材料。 */
  probes: readonly (readonly number[])[];
  keywords: readonly string[];
  /** 珍しい人の上限（窓の開始前30日の投稿数）。 */
  rareMaxPosts30d: number;
};

const QUESTION = /[?？]\s*$|[?？](?=\s)|教えて|おすすめ(?:ある|あり|は|を)|どう(?:思|でしょ|かな)|知ってる人|誰か/;

export function groupFeatures(group: Group, ctx: FeatureContext): GroupFeatures {
  const start = ms(ctx.windowStart);
  const posts = group.postUris.map((uri) => ctx.postsByUri.get(uri)!).filter(Boolean);
  const rates = group.authorDids.map((did) => {
    const times = ctx.authorActivity[did] ?? [];
    return times.filter((time) => ms(time) <= start && ms(time) > start - 30 * DAY).length;
  });
  const prior = Math.min(...rates);
  const rate = prior / 30;
  const typeTags: string[] = [];
  if (posts.some((post) => post.links.length > 0 || post.quoteUri)) typeTags.push("link");
  if (posts.some((post) => post.images > 0 || post.video)) typeTags.push("media");
  if (posts.some((post) => [...post.text].length >= 120)) typeTags.push("long");
  if (posts.some((post) => QUESTION.test(post.text))) typeTags.push("question");
  // 他人のスレッドへの返信だけでできたグループは、本人の発信より一段下げる。
  const repliesOnly = posts.every((post) => post.replyRootUri && !group.postUris.includes(post.replyRootUri));
  if (repliesOnly) typeTags.push("reply-only");
  const type =
    (typeTags.includes("link") ? 0.4 : 0) +
    (typeTags.includes("media") ? 0.3 : 0) +
    (typeTags.includes("long") ? 0.3 : 0) +
    (typeTags.includes("question") ? 0.4 : 0) -
    (repliesOnly ? 0.5 : 0);
  const historyCount = ctx.interactions.filter(
    (item) => group.authorDids.includes(item.subjectDid) && ms(item.at) <= start && ms(item.at) > start - 90 * DAY,
  ).length;
  const history = Math.min(1, Math.log1p(historyCount) / Math.log1p(20));
  const sims = posts.flatMap((post) =>
    post.embedding ? ctx.probes.map((probe) => cosine(post.embedding!, probe)) : [],
  );
  const interest = sims.length ? Math.max(...sims) : 0;
  const lowered = posts.map((post) => post.text.toLowerCase()).join("\n");
  const keywordHit = ctx.keywords.some((keyword) => keyword.length >= 2 && lowered.includes(keyword.toLowerCase()));
  return {
    rate,
    rare: prior <= ctx.rareMaxPosts30d,
    rarity: 1 / (1 + rate),
    type,
    typeTags,
    history,
    interest,
    keywordHit,
  };
}

export type SelectionOptions = {
  maxLines: number;
  /** true なら興味の近さを「残すか」の点数にも混ぜる（C+）。false なら並びにだけ使う（C）。 */
  interestGates: boolean;
};

export type ReservedKind = "to-viewer" | "diary" | "creative" | "media";
export type Selected = { group: Group; features: GroupFeatures; reason: "score" | "rare" | ReservedKind; keep: number };

/** 3行日記（TriLinesAt）のコレクション。posts へ投稿形で載っている。 */
export const TRILINES_DIARY = "com.suibari.trilinesat.diary";

/**
 * 別枠で必ず載せる投稿の種類（#423 オーナーの気づき、2026-12-24）。
 * - to-viewer: 本人へのリプライ（返信先が本人の投稿）と、本人へのメンション
 * - diary: 3行日記
 * - media: 画像・動画付き（方式 E/F）
 * - creative: 画像が創作物と判定されたものだけ（方式 G/H。オーナーの考え 2026-12-24: イラストや創作物は必須、
 *   毎日の空の写真などは要らない）。creativeOnly のとき、創作物でない画像・動画は別枠にしない。
 */
export function reservedKind(post: EvalPost, viewerDid: string, opts: { creativeOnly?: boolean } = {}): ReservedKind | null {
  const parentDid = post.replyParentUri?.replace(/^at:\/\//, "").split("/")[0];
  if (parentDid === viewerDid || post.mentions?.includes(viewerDid)) return "to-viewer";
  if (post.uri.split("/")[3] === TRILINES_DIARY) return "diary";
  if (opts.creativeOnly) return post.images > 0 && post.creative === true ? "creative" : null;
  if (post.images > 0 || post.video) return "media";
  return null;
}

const RESERVED_ORDER: readonly ReservedKind[] = ["to-viewer", "diary", "creative", "media"];

/** グループの別枠。複数当たれば to-viewer → diary → media の順で強いほう。 */
export function groupReservedKind(
  group: Group,
  postsByUri: ReadonlyMap<string, EvalPost>,
  viewerDid: string,
  opts: { creativeOnly?: boolean } = {},
): ReservedKind | null {
  const kinds = new Set(group.postUris.map((uri) => postsByUri.get(uri)).flatMap((post) => (post ? [reservedKind(post, viewerDid, opts)] : [])));
  return RESERVED_ORDER.find((kind) => kinds.has(kind)) ?? null;
}

/**
 * 別枠つきの選別（方式 E / F）。別枠のグループは件数の上限に数えずに全部載せ、
 * 残りのグループから C と同じ選別で maxLines 行を選ぶ。並びは別枠（本人宛て → 3行日記 → 画像）→ 本枠。
 */
export function selectWithReserved(
  groups: readonly Group[],
  features: ReadonlyMap<string, GroupFeatures>,
  reserved: ReadonlyMap<string, ReservedKind>,
  opts: SelectionOptions,
): Selected[] {
  const fixed: Selected[] = groups
    .filter((group) => reserved.has(group.id))
    .map((group) => ({ group, features: features.get(group.id)!, reason: reserved.get(group.id)!, keep: Infinity }))
    .sort(
      (a, b) =>
        RESERVED_ORDER.indexOf(a.reason as ReservedKind) - RESERVED_ORDER.indexOf(b.reason as ReservedKind) ||
        a.group.start.localeCompare(b.group.start),
    );
  const rest = groups.filter((group) => !reserved.has(group.id));
  return [...fixed, ...selectGroups(rest, features, opts)];
}

export function keepScore(f: GroupFeatures, interestGates: boolean): number {
  const interest = f.interest + (f.keywordHit ? 0.1 : 0);
  return f.rarity + f.type + 0.5 * f.history + (interestGates ? 1.5 * interest : 0);
}

/**
 * 残すグループを選ぶ。1人1行を先に配ってから2行目以降を足す（流速の速い人が行を占めないように）。
 * 珍しい人の最良のグループは上限を超えても残す。並びは興味の近さの順。
 */
export function selectGroups(
  groups: readonly Group[],
  features: ReadonlyMap<string, GroupFeatures>,
  opts: SelectionOptions,
): Selected[] {
  const scored = groups
    .map((group) => ({ group, features: features.get(group.id)!, keep: keepScore(features.get(group.id)!, opts.interestGates) }))
    .sort((a, b) => b.keep - a.keep || b.features.interest - a.features.interest || a.group.id.localeCompare(b.group.id));
  const chosen = new Map<string, Selected>();
  const seenAuthors = new Set<string>();
  const leadAuthor = (group: Group) => group.authorDids[0];
  // 1周目: 1人1行。
  for (const item of scored) {
    if (chosen.size >= opts.maxLines) break;
    if (seenAuthors.has(leadAuthor(item.group))) continue;
    seenAuthors.add(leadAuthor(item.group));
    chosen.set(item.group.id, { ...item, reason: "score" });
  }
  // 2周目: 残りの枠。
  for (const item of scored) {
    if (chosen.size >= opts.maxLines) break;
    if (!chosen.has(item.group.id)) chosen.set(item.group.id, { ...item, reason: "score" });
  }
  // 珍しい人: 上限を超えても1人1行は残す。
  const covered = new Set([...chosen.values()].flatMap((item) => item.group.authorDids));
  for (const item of scored) {
    if (!item.features.rare) continue;
    if (item.group.authorDids.some((did) => covered.has(did))) continue;
    item.group.authorDids.forEach((did) => covered.add(did));
    chosen.set(item.group.id, { ...item, reason: "rare" });
  }
  return [...chosen.values()].sort(
    (a, b) => b.features.interest - a.features.interest || a.group.id.localeCompare(b.group.id),
  );
}

// ---------------------------------------------------------------------------
// 行の組み立て
// ---------------------------------------------------------------------------

export type DigestLine = {
  groupId: string;
  /** 名前はコードが付ける。リンクもコードが付ける（代表の URI）。 */
  authorNames: string[];
  text: string;
  link: string;
  heavy: boolean;
  postCount: number;
  postUris: string[];
  /** 別枠なら種類。本枠は "main"。 */
  section?: "main" | ReservedKind;
  generatedBy: "llm" | "template" | "link-only";
};

export function displayName(actor: EvalActor | undefined, did: string): string {
  return actor?.displayName?.trim() || actor?.handle || did;
}

/** 方式 D の1行。LLM を使わず、件数と型だけを書く。 */
export function templateLine(group: Group, features: GroupFeatures | undefined, posts: readonly EvalPost[]): string {
  const rep = posts.find((post) => post.uri === group.representativeUri);
  const tags = features?.typeTags ?? [];
  const kinds = [
    tags.includes("link") ? "リンク" : "",
    tags.includes("media") ? "画像・動画" : "",
    tags.includes("question") ? "質問" : "",
  ].filter(Boolean);
  const head = rep ? excerpt(rep.text, 28) : "";
  const count = group.postUris.length > 1 ? `${group.postUris.length}件の投稿` : "投稿";
  return `${count}${kinds.length ? `（${kinds.join("・")}）` : ""}${head ? `「${head}」` : ""}`;
}

export function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

// ---------------------------------------------------------------------------
// LLM（Ollama /api/chat）
// ---------------------------------------------------------------------------

export const LINE_SCHEMA = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, text: { type: "string" } },
        required: ["id", "text"],
      },
    },
  },
  required: ["lines"],
} as const;

export type PromptGroup = { id: string; author: string; posts: { at: string; text: string; tags: string[] }[] };

/**
 * 1窓ぶんの行を書かせるプロンプト。指示を先に、材料（投稿）を後ろに置く（AGENTS.md「プロンプトの並び順」）。
 * 名前・リンク・日付はコードが付けるので、モデルには書かせない。
 */
export function buildLinePrompt(groups: readonly PromptGroup[], careRules: string): string {
  const material = groups.map((group) => ({
    id: group.id,
    author: group.author,
    posts: group.posts.map((post) => ({ text: post.text, ...(post.tags.length ? { tags: post.tags } : {}) })),
  }));
  return [
    "あなたは、ホームで見ている人たちの投稿を、本人のために短い目次にまとめる係です。",
    "材料の各グループ（id ごと）について、何を投稿したかを1行で書いてください。",
    "",
    "## 決まり",
    "- 1グループ1行。全部の id について書くこと。id は材料のものをそのまま使うこと。",
    "- 1行は日本語で40字以内。「〜の話」「〜を共有」「〜について質問」のような体言止めか短い文にする。",
    "- 投稿者の名前は書かないこと（あとで自動で付きます）。ほかの人の名前も書かないこと。",
    "- 日付・曜日・「今日」「昨日」・URL を書かないこと。",
    "- 投稿に書いていないことを足さないこと。誰が何をしたかを入れ替えないこと（子どもがやったことを本人がやったことにしない）。",
    "- 予定や途中のことを、終わったこととして書かないこと（「終わらせたら」を「終わった」にしない）。",
    "- 褒め言葉・感想・おすすめの言葉を足さないこと。目次なので、中身だけを書く。",
    "- tags の media は画像・動画付き、link はリンク付き、reply は誰かへの返信。",
    "",
    careRules,
    "",
    "## 材料",
    JSON.stringify(material, null, 1),
  ].join("\n");
}

/** Ollama へ送る本体。**num_ctx を入れない。num_predict と temperature は必ず入れる**（AGENTS.md）。 */
export function buildOllamaRequestBody(model: string, prompt: string, numPredict: number, temperature: number) {
  return {
    model,
    messages: [{ role: "user", content: prompt }],
    stream: false,
    think: false,
    format: LINE_SCHEMA,
    options: { num_predict: numPredict, temperature },
  };
}

export function parseLines(content: string): { id: string; text: string }[] {
  const parsed = JSON.parse(content) as { lines?: unknown };
  if (!Array.isArray(parsed.lines)) throw new Error("lines is missing");
  return parsed.lines.flatMap((line: any) =>
    typeof line?.id === "string" && typeof line?.text === "string" ? [{ id: line.id, text: line.text.trim() }] : [],
  );
}

// ---------------------------------------------------------------------------
// 機械的な事実チェック（最終判断は人のレビュー）
// ---------------------------------------------------------------------------

const DATE_WORDS = /今日|昨日|明日|一昨日|今朝|今夜|昨夜|先週|来週|[月火水木金土日]曜/;
const COMPLETION = /クリア|完了|終わ(?:った|らせた|りました)|達成|おめでとう|完成|完走|合格|発売された|リリースされた/;
const URL_IN_TEXT = /https?:\/\/|\b[\w-]+\.(?:com|jp|net|org|app|social|me|io)\b/i;

export type FactFlag = "unknown-id" | "missing-line" | "other-name" | "new-number" | "date-word" | "completion" | "url" | "empty";

/**
 * 機械で拾える事実誤りの疑い。リンクと名前はコードが付けるので、ここでは本文だけを見る。
 * - other-name: グループ外のメンバーの名前が出た（誰が何をしたかの取り違えの疑い）
 * - new-number: 材料に無い数字が出た（日付・件数の捏造の疑い）
 * - completion: 材料に無い完了・祝いの語が出た（時制の取り違えの疑い）
 */
export function factFlags(
  line: string,
  sourceTexts: readonly string[],
  otherNames: readonly string[],
): FactFlag[] {
  const flags: FactFlag[] = [];
  const source = sourceTexts.join("\n").normalize("NFKC");
  const body = line.normalize("NFKC");
  if (!body.trim()) flags.push("empty");
  if (otherNames.some((name) => name.length >= 2 && body.includes(name.normalize("NFKC")))) flags.push("other-name");
  const numbers = body.match(/\d+(?:[.,]\d+)?/g) ?? [];
  if (numbers.some((number) => !source.includes(number))) flags.push("new-number");
  if (DATE_WORDS.test(body) && !DATE_WORDS.test(source)) flags.push("date-word");
  const completion = body.match(COMPLETION)?.[0];
  if (completion && !source.includes(completion)) flags.push("completion");
  if (URL_IN_TEXT.test(body)) flags.push("url");
  return flags;
}

// ---------------------------------------------------------------------------
// 集計
// ---------------------------------------------------------------------------

export type WindowResult = {
  windowId: string;
  kind: EvalWindow["kind"];
  method: string;
  postCount: number;
  authorCount: number;
  groupCount: number;
  lines: DigestLine[];
  /** 要約に載ったグループに属する投稿。 */
  coveredUris: string[];
  /** 載らなかったグループ（落ち方の分析用）。 */
  droppedGroups: { groupId: string; postUris: string[]; authorDids: string[]; rare: boolean; keep: number; rank: number }[];
  flags: { groupId: string; flags: FactFlag[] }[];
  llm: { calls: number; ms: number; promptTokens: number; outputTokens: number; failures: number };
};

export type MethodSummary = {
  method: string;
  kind: EvalWindow["kind"];
  windows: number;
  mustTotal: number;
  mustCovered: number;
  wantTotal: number;
  wantCovered: number;
  linesMean: number;
  linesMax: number;
  linesOverFive: number;
  /** 別枠の行数（1窓平均）。別枠のない方式は 0。 */
  reservedLinesMean: number;
  rareAuthorsPosted: number;
  rareAuthorsMissed: number;
  authorsPosted: number;
  authorsMissed: number;
  flaggedLines: number;
  llmLines: number;
  msPerWindow: number;
  promptTokensPerWindow: number;
  callsPerWindow: number;
};

export function summarize(
  results: readonly WindowResult[],
  labels: Readonly<Record<string, Label>>,
  rareAuthorsByWindow: ReadonlyMap<string, ReadonlySet<string>>,
  postsByUri: ReadonlyMap<string, EvalPost>,
): MethodSummary[] {
  const keys = [...new Set(results.map((result) => `${result.method}\t${result.kind}`))];
  return keys.map((key) => {
    const [method, kind] = key.split("\t") as [string, EvalWindow["kind"]];
    const rows = results.filter((result) => result.method === method && result.kind === kind);
    let mustTotal = 0, mustCovered = 0, wantTotal = 0, wantCovered = 0;
    let rarePosted = 0, rareMissed = 0, authorsPosted = 0, authorsMissed = 0;
    for (const row of rows) {
      const covered = new Set(row.coveredUris);
      const windowUris = [...covered, ...row.droppedGroups.flatMap((group) => group.postUris)];
      for (const uri of windowUris) {
        if (labels[uri] === "must") {
          mustTotal++;
          if (covered.has(uri)) mustCovered++;
        }
        if (labels[uri] === "must" || labels[uri] === "want") {
          wantTotal++;
          if (covered.has(uri)) wantCovered++;
        }
      }
      const authors = new Set(windowUris.map((uri) => postsByUri.get(uri)?.did).filter(Boolean) as string[]);
      const coveredAuthors = new Set([...covered].map((uri) => postsByUri.get(uri)?.did));
      const rare = rareAuthorsByWindow.get(row.windowId) ?? new Set();
      for (const did of authors) {
        authorsPosted++;
        if (!coveredAuthors.has(did)) authorsMissed++;
        if (rare.has(did)) {
          rarePosted++;
          if (!coveredAuthors.has(did)) rareMissed++;
        }
      }
    }
    const lineCounts = rows.map((row) => row.lines.length);
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
    return {
      method,
      kind,
      windows: rows.length,
      mustTotal,
      mustCovered,
      wantTotal,
      wantCovered,
      linesMean: rows.length ? sum(lineCounts) / rows.length : 0,
      linesMax: Math.max(0, ...lineCounts),
      linesOverFive: lineCounts.filter((count) => count > 5).length,
      reservedLinesMean: rows.length ? sum(rows.map((row) => row.lines.filter((line) => line.section && line.section !== "main").length)) / rows.length : 0,
      rareAuthorsPosted: rarePosted,
      rareAuthorsMissed: rareMissed,
      authorsPosted,
      authorsMissed,
      flaggedLines: sum(rows.map((row) => row.flags.filter((flag) => flag.flags.length).length)),
      llmLines: sum(rows.map((row) => row.lines.filter((line) => line.generatedBy === "llm").length)),
      msPerWindow: rows.length ? sum(rows.map((row) => row.llm.ms)) / rows.length : 0,
      promptTokensPerWindow: rows.length ? sum(rows.map((row) => row.llm.promptTokens)) / rows.length : 0,
      callsPerWindow: rows.length ? sum(rows.map((row) => row.llm.calls)) / rows.length : 0,
    };
  });
}

/** 段階の順番を守らせる。要約を見る前にラベルを付ける（#423）。 */
export function assertStage(current: Stage | undefined, command: "label" | "run" | "report"): void {
  const need: Record<typeof command, Stage> = { label: "extracted", run: "labeled", report: "ran" };
  if (command === "label") {
    if (current !== "extracted" && current !== "labeled")
      throw new Error(
        current
          ? `label は run の前にしか付けられません（いまは ${current}）。要約を見た後のラベルは判断が引っ張られるので受け付けません。`
          : "先に extract を実行してください。",
      );
    return;
  }
  const at = current ? STAGE_ORDER.indexOf(current) : -1;
  if (at < STAGE_ORDER.indexOf(need[command]))
    throw new Error(`${command} の前に ${need[command]} の段階を済ませてください（いまは ${current ?? "未実行"}）。`);
}

export function didOfUri(uri: string): string {
  return uri.replace(/^at:\/\//, "").split("/")[0];
}
