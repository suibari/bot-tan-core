/**
 * おるすばんbotたん（#423）のグルーピングと選別。DB に触らない純粋なロジック。
 *
 * 2026-12-24 の評価（docs/evaluations/home-digest/summary.md、scripts/homeDigest/core.mts）の方式 C を
 * 元にし、オーナー決定（2026-12-24）の上限を入れた:
 * - **最大5個、そのうち別枠は最大2個。**
 * - 別枠は「3行日記 → 創作物の画像」の順で2個まで。あふれた分は本枠で競う。
 * - 閲覧者に通知が届く投稿（閲覧者の投稿への返信・メンション）は載せない（通知で見られる。オーナー決定 2026-12-24）。
 * - 本枠は、珍しい人（30日に10件以下）を先に、次に1人1個、残りを点数順に配る。
 *   リアクション数は材料にしない（人気の増幅になるため。#423 の決定）。
 * - 興味の近さは並び順にだけ使い、落とす判断には使わない（評価で C+ が C を上回らなかった）。
 */

const HOUR = 3_600_000;

export const HOME_DIGEST_LIMITS = {
  /** 1つの要約に載せる個数の上限（別枠を含む）。 */
  maxItems: 5,
  /** そのうち別枠の上限。 */
  maxReserved: 2,
  /** 珍しい人の上限（要約の範囲の開始より前30日の投稿数）。 */
  rareMaxPosts30d: 10,
} as const;

export const HOME_DIGEST_GROUPING = {
  /** 同じ人の投稿どうしを同じ話題とみなす埋め込みの cosine 類似度。0.45 では混ぜすぎた（評価）。 */
  similarity: 0.6,
  /** 同じ話題とみなす投稿間の最大の間隔。 */
  maxGapMs: 6 * HOUR,
  /**
   * 連投とみなす、同じ人の前の投稿からの間隔。話題が違っても束ねる（オーナー決定 2026-12-24）。
   * 実データの「アニメの感想を続けて4本」（間隔65分・57分・2分）が1つになる長さ。
   */
  burstGapMs: 90 * 60_000,
  /** 連投1つの長さの上限。超えたら次の連投にする（1文で伝えられる量に収める）。 */
  burstSpanMs: 3 * HOUR,
} as const;

/** 3行日記（TriLinesAt）のコレクション。posts に投稿の形で載っている。 */
export const TRILINES_DIARY_COLLECTION = "com.suibari.trilinesat.diary";

export type DigestPost = {
  uri: string;
  did: string;
  text: string;
  indexedAt: Date;
  replyRootUri: string | null;
  replyParentUri: string | null;
  quoteUri: string | null;
  images: number;
  video: boolean;
  /** 本文の facet と外部リンク埋め込みの https URL。 */
  links: string[];
  embedding: number[] | null;
  /** 画像が創作物と判定されたか。判定していなければ undefined。 */
  creative?: boolean;
};

export type HomeDigestSection = "diary" | "creative" | "main";

/** facet のメンション先に閲覧者がいるか。 */
export function mentionsDid(facets: unknown, did: string): boolean {
  if (!Array.isArray(facets)) return false;
  return (facets as any[]).some((facet) =>
    (facet?.features ?? []).some(
      (feature: any) => feature?.did === did && String(feature?.$type ?? "").endsWith("#mention"),
    ),
  );
}

/**
 * 閲覧者に通知が届く投稿か。通知（ingest/applyMutation.ts）と同じく、閲覧者の投稿への直接の返信と、
 * facet のメンションだけを見る。本文に `@handle` と書いただけの投稿は通知にならないので含めない。
 */
export function notifiesViewer(
  post: { replyParentUri: string | null; facets: unknown },
  viewerDid: string,
): boolean {
  return post.replyParentUri?.replace(/^at:\/\//, "").split("/")[0] === viewerDid || mentionsDid(post.facets, viewerDid);
}

export type DigestGroup = {
  id: string;
  authorDids: string[];
  postUris: string[];
  representativeUri: string;
  start: Date;
  end: Date;
  heavy: boolean;
};

/** home_digests.items に保存する1個。本文は持たない（表示のたびに投稿から引く）。 */
export type HomeDigestStoredItem = {
  section: HomeDigestSection;
  representativeUri: string;
  postUris: string[];
  authorDids: string[];
  /** 重い開示を含む。本文を出さずリンクだけにする。 */
  heavy: boolean;
  /** 珍しい人（30日に10件以下）の投稿。 */
  rare: boolean;
  /**
   * botたんの1文の、名前より後ろ（homeDigestSummary の body）。作れなかった件は無い（今の形だけを出す）。
   * 時刻と名前は表示のたびに付ける。ending は同じ要約の中で言い方を重ねないために持つ。
   */
  summary?: { body: string; ending: string };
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
    for (const key of [...parsed.searchParams.keys()]) if (key.startsWith("utm_")) parsed.searchParams.delete(key);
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

const byTime = (a: DigestPost, b: DigestPost) =>
  a.indexedAt.getTime() - b.indexedAt.getTime() || a.uri.localeCompare(b.uri);

/**
 * 人 × 話題 × 時間でまとめる。
 * - 同じ人の同じスレッド（連投・自分への返信の続き）
 * - 同じ人の連投（前の投稿から90分以内に続く投稿。話題は問わない。1つの連投は3時間まで。3行日記は混ぜない）
 * - 同じ人の、6時間以内の、埋め込みが似た投稿（単連結）
 * - 人をまたぐのは、同じ外部リンクか同じ引用先のときだけ
 */
export function groupPosts(posts: readonly DigestPost[], isHeavy: (text: string) => boolean): DigestGroup[] {
  const list = [...posts].sort(byTime);
  const uf = new UnionFind(list.length);
  const byThread = new Map<string, number>();
  const byLink = new Map<string, number>();
  list.forEach((post, i) => {
    const thread = `${post.did} ${post.replyRootUri ?? post.uri}`;
    if (byThread.has(thread)) uf.union(byThread.get(thread)!, i);
    else byThread.set(thread, i);
    const keys = [...post.links.map((link) => `link ${normalizeLink(link)}`), ...(post.quoteUri ? [`quote ${post.quoteUri}`] : [])];
    for (const key of keys) {
      if (byLink.has(key)) uf.union(byLink.get(key)!, i);
      else byLink.set(key, i);
    }
  });
  // 3行日記は別の記録なので連投に混ぜない（混ぜると「3行日記」の印が日記でない投稿にも付く）。
  const lastByAuthor = new Map<string, { last: number; start: number }>();
  list.forEach((post, i) => {
    if (post.uri.split("/")[3] === TRILINES_DIARY_COLLECTION) return;
    const at = post.indexedAt.getTime();
    const burst = lastByAuthor.get(post.did);
    if (
      burst &&
      at - list[burst.last].indexedAt.getTime() <= HOME_DIGEST_GROUPING.burstGapMs &&
      at - list[burst.start].indexedAt.getTime() <= HOME_DIGEST_GROUPING.burstSpanMs
    ) {
      uf.union(burst.last, i);
      lastByAuthor.set(post.did, { last: i, start: burst.start });
    } else {
      lastByAuthor.set(post.did, { last: i, start: i });
    }
  });
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i];
      const b = list[j];
      if (b.indexedAt.getTime() - a.indexedAt.getTime() > HOME_DIGEST_GROUPING.maxGapMs) break;
      if (a.did !== b.did || !a.embedding || !b.embedding) continue;
      if (cosine(a.embedding, b.embedding) >= HOME_DIGEST_GROUPING.similarity) uf.union(i, j);
    }
  }
  const buckets = new Map<number, DigestPost[]>();
  list.forEach((post, i) => {
    const root = uf.find(i);
    buckets.set(root, [...(buckets.get(root) ?? []), post]);
  });
  return [...buckets.values()].map((items) => {
    // 代表はスレッドの頭（返信でない最初の投稿）。無ければ最初の投稿。
    const representative = items.find((post) => !post.replyParentUri) ?? items[0];
    return {
      id: `g:${representative.uri}`,
      authorDids: [...new Set(items.map((post) => post.did))],
      postUris: items.map((post) => post.uri),
      representativeUri: representative.uri,
      start: items[0].indexedAt,
      end: items[items.length - 1].indexedAt,
      heavy: items.some((post) => isHeavy(post.text)),
    };
  });
}

export type GroupFeatures = {
  rare: boolean;
  rarity: number;
  type: number;
  history: number;
  interest: number;
  /** 質問の形の投稿を含む。残す点数を上げ、先頭に並べる（オーナー決定 2026-12-24）。 */
  question: boolean;
};

export type FeatureContext = {
  /** 要約の範囲の開始。珍しさ・やり取り履歴は、これより前だけで数える。 */
  rangeStart: Date;
  postsByUri: ReadonlyMap<string, DigestPost>;
  /** 範囲の開始より前30日の、作者ごとの投稿数。 */
  priorPostCounts: ReadonlyMap<string, number>;
  /** 範囲の開始より前90日の、閲覧者から作者へのリアクション・返信・引用の数。 */
  interactionCounts: ReadonlyMap<string, number>;
  /** 閲覧者の興味の材料（本人の最近の投稿と interest probes の埋め込み）。解析を止めている人は空。 */
  probes: readonly (readonly number[])[];
};

// 「教えてもらった」「教えてくれた」は質問ではない（実データで誤って質問扱いになった）。
const QUESTION =
  /[?？]\s*$|[?？](?=\s)|教えて(?:ほしい|欲しい|ください|下さい|くれ(?:る|ない|ません)|[!！?？]|\s|$)|おすすめ(?:ある|あり|は|を)|どう(?:思|でしょ|かな)|知ってる人|誰か/;

export function groupFeatures(group: DigestGroup, ctx: FeatureContext): GroupFeatures {
  const posts = group.postUris.map((uri) => ctx.postsByUri.get(uri)!).filter(Boolean);
  const prior = Math.min(...group.authorDids.map((did) => ctx.priorPostCounts.get(did) ?? 0));
  const repliesOnly = posts.every((post) => post.replyRootUri && !group.postUris.includes(post.replyRootUri));
  const question = posts.some((post) => QUESTION.test(post.text));
  // 画像・動画は加点しない。画像は別枠の作品の判定にだけ使う（オーナー決定 2026-12-24）。
  const type =
    (posts.some((post) => post.links.length > 0 || post.quoteUri) ? 0.4 : 0) +
    (posts.some((post) => [...post.text].length >= 120) ? 0.3 : 0) -
    // 他人のスレッドへの返信だけでできたグループは、本人の発信より一段下げる。
    (repliesOnly ? 0.5 : 0);
  const interactions = group.authorDids.reduce((sum, did) => sum + (ctx.interactionCounts.get(did) ?? 0), 0);
  const sims = posts.flatMap((post) => (post.embedding ? ctx.probes.map((probe) => cosine(post.embedding!, probe)) : []));
  return {
    rare: prior <= HOME_DIGEST_LIMITS.rareMaxPosts30d,
    rarity: 1 / (1 + prior / 30),
    type,
    history: Math.min(1, Math.log1p(interactions) / Math.log1p(20)),
    interest: sims.length ? Math.max(...sims) : 0,
    question,
  };
}

/** 残す点数。興味の近さは入れない（並びにだけ使う）。 */
export const keepScore = (f: GroupFeatures) => f.rarity + f.type + 0.5 * f.history + (f.question ? QUESTION_BONUS : 0);
/** 質問の加点。珍しさ（最大1）と種類点の合計を上回る大きさにして、質問を先に残す。 */
const QUESTION_BONUS = 2;

/** 別枠の種類。1つのグループに両方当たれば、3行日記を取る。 */
export function reservedSection(
  group: DigestGroup,
  postsByUri: ReadonlyMap<string, DigestPost>,
): Exclude<HomeDigestSection, "main"> | null {
  const posts = group.postUris.map((uri) => postsByUri.get(uri)).filter((post): post is DigestPost => Boolean(post));
  if (posts.some((post) => post.uri.split("/")[3] === TRILINES_DIARY_COLLECTION)) return "diary";
  if (posts.some((post) => post.images > 0 && post.creative === true)) return "creative";
  return null;
}

const RESERVED_ORDER: readonly HomeDigestSection[] = ["diary", "creative"];

export type SelectedGroup = { group: DigestGroup; features: GroupFeatures; section: HomeDigestSection };

/**
 * 最大 maxItems 個（そのうち別枠は最大 maxReserved 個）を選び、表示の順に並べる。
 * 並びは別枠（3行日記 → 創作物）→ 本枠（質問 → 興味の近い順）。
 */
export function selectDigestGroups(
  groups: readonly DigestGroup[],
  features: ReadonlyMap<string, GroupFeatures>,
  reserved: ReadonlyMap<string, Exclude<HomeDigestSection, "main">>,
  limits: { maxItems: number; maxReserved: number } = HOME_DIGEST_LIMITS,
): SelectedGroup[] {
  const score = (group: DigestGroup) => keepScore(features.get(group.id)!);
  const fixed = groups
    .filter((group) => reserved.has(group.id))
    .sort(
      (a, b) =>
        RESERVED_ORDER.indexOf(reserved.get(a.id)!) - RESERVED_ORDER.indexOf(reserved.get(b.id)!) ||
        score(b) - score(a) ||
        a.start.getTime() - b.start.getTime(),
    )
    .slice(0, Math.min(limits.maxReserved, limits.maxItems))
    .map((group) => ({ group, features: features.get(group.id)!, section: reserved.get(group.id)! }));
  const taken = new Set(fixed.map((item) => item.group.id));
  const seenAuthors = new Set(fixed.map((item) => item.group.authorDids[0]));
  const rest = groups
    .filter((group) => !taken.has(group.id))
    .sort((a, b) => score(b) - score(a) || features.get(b.id)!.interest - features.get(a.id)!.interest || a.id.localeCompare(b.id));
  const main: SelectedGroup[] = [];
  const room = () => fixed.length + main.length < limits.maxItems;
  const take = (group: DigestGroup) => {
    taken.add(group.id);
    seenAuthors.add(group.authorDids[0]);
    main.push({ group, features: features.get(group.id)!, section: "main" });
  };
  // 0周目: 質問を1人1個（オーナー決定 2026-12-24）。1周目: 珍しい人を1人1個。2周目: ほかの人を1人1個。3周目: 残りを点数順。
  for (const group of rest) if (room() && features.get(group.id)!.question && !seenAuthors.has(group.authorDids[0])) take(group);
  for (const group of rest) if (room() && features.get(group.id)!.rare && !seenAuthors.has(group.authorDids[0])) take(group);
  for (const group of rest) if (room() && !taken.has(group.id) && !seenAuthors.has(group.authorDids[0])) take(group);
  for (const group of rest) if (room() && !taken.has(group.id)) take(group);
  main.sort(
    (a, b) =>
      Number(b.features.question) - Number(a.features.question) ||
      b.features.interest - a.features.interest ||
      a.group.id.localeCompare(b.group.id),
  );
  return [...fixed, ...main];
}

export function toStoredItems(selected: readonly SelectedGroup[]): HomeDigestStoredItem[] {
  return selected.map(({ group, features, section }) => ({
    section,
    representativeUri: group.representativeUri,
    postUris: group.postUris,
    authorDids: group.authorDids,
    heavy: group.heavy,
    rare: features.rare,
  }));
}

/**
 * まとめを作るか（#423 の条件）。最後に見てから3時間以上かつ未読1件以上、または未読10件以上。
 * 3時間は「いつ作るか」の条件で、範囲の区切りではない。範囲は最後に見たところから今まで全部。
 */
export function shouldBuildDigest(input: { now: Date; seenAt: Date; unread: number }): boolean {
  if (input.unread >= 10) return true;
  return input.unread >= 1 && input.now.getTime() - input.seenAt.getTime() >= 3 * HOUR;
}
