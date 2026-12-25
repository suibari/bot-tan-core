import { isActivityAnalysisPaused } from "@bsky-affirmative-bot/database";
import { wrappedSnapshotAt } from "@bsky-affirmative-bot/shared-configs";
import { generateWrappedPreviewTexts, type WrappedPreviewTexts } from "./NagiWrappedFeature.js";

/**
 * 運営者の公開前プレビューで仮に書いたふりかえりの総評と流行語大賞（docs/seasonal-preview.md）。
 *
 * - **このプロセスのメモリにだけ置く。** DB・PDS には書かない。再起動で消えてよい。AppView の API は2本
 *   あるので、生成とキャッシュは1本しかないこのサーバーに置き、AppView は POST /wrapped/preview で状態を聞く。
 * - キーは「本人の DID × 年」。プレビューは本人の分だけなので、閲覧者と対象は同じ人。
 * - 初回の問い合わせで生成を始め、すぐ「生成中」を返す（待たせない）。同じキーの問い合わせは、生成中なら
 *   同じ生成を待ち（新しく始めない）、終わっていれば結果を返す。ポーリングで作り直さない。
 * - 失敗も覚え、`refresh` が来るまで作り直さない（無限に再試行しない）。
 * - `refresh` は、生成中でなければ作り直しを始める。終わるまでは前の結果を返し続ける（画面を空にしない）。
 * - その年の公開時刻（wrappedSnapshotAt）を過ぎた分は捨て、問い合わせも受け付けない。本番の結果に混ざらない。
 */

export type WrappedPreviewGenerationState = "generating" | "ready" | "failed";

export type WrappedPreviewSnapshot = {
  state: WrappedPreviewGenerationState;
  /** 結果を書き終えた時刻。作り直し中は前の結果の時刻。 */
  generatedAt?: string;
} & Partial<WrappedPreviewTexts>;

type Result = WrappedPreviewTexts & { generatedAt: Date };

type Entry = {
  state: WrappedPreviewGenerationState;
  /** ready の結果。generating のあいだは前の結果（作り直しのとき）。failed では持たない。 */
  result?: Result;
  startedAt: Date;
  /** 古い生成の結果で、新しい生成を上書きしないための番号。 */
  generation: number;
};

/** 生成がこれより長く終わらなければ失敗とみなす。流行語大賞は混んでいると10分を超える（NagiSeasonalWorker と同じ見積もり）。 */
export const WRAPPED_PREVIEW_STALE_MS = 30 * 60_000;
/** 覚えておく件数の上限。運営者だけなので普段は数件。超えたら古いものから捨てる。 */
export const WRAPPED_PREVIEW_MAX_ENTRIES = 32;

export type WrappedPreviewGenerate = (did: string, year: number) => Promise<WrappedPreviewTexts>;

export class WrappedPreviewCache {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Set<Promise<void>>();
  private generation = 0;

  constructor(
    private readonly generate: WrappedPreviewGenerate = generateWrappedPreviewTexts,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** 状態を返す。必要なときだけ生成を始める（初回・refresh・失敗後の refresh）。生成の完了は待たない。 */
  request(did: string, year: number, options: { refresh?: boolean } = {}): WrappedPreviewSnapshot {
    const now = this.clock();
    this.prune(now);
    const key = `${did}\u0000${year}`;
    let entry = this.entries.get(key);
    if (entry?.state === "generating" && now.getTime() - entry.startedAt.getTime() > WRAPPED_PREVIEW_STALE_MS) {
      console.warn("[WARN][NAGI_WRAPPED_PREVIEW] generation timed out");
      entry = { ...entry, state: "failed", result: undefined };
      this.entries.set(key, entry);
    }
    if (!entry || (options.refresh && entry.state !== "generating")) entry = this.start(key, did, year, entry);
    return toSnapshot(entry);
  }

  /** テスト用。いま生成中のものが全部終わるのを待つ。 */
  async settled(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  private start(key: string, did: string, year: number, previous: Entry | undefined): Entry {
    const generation = ++this.generation;
    const entry: Entry = {
      state: "generating",
      ...(previous?.state === "ready" && previous.result ? { result: previous.result } : {}),
      startedAt: this.clock(),
      generation,
    };
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > WRAPPED_PREVIEW_MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    // executor の中で呼ぶので、同期で投げても reject として扱える。
    const task = new Promise<WrappedPreviewTexts>((resolve) => resolve(this.generate(did, year)))
      .then(
        (texts) => this.finish(key, generation, { state: "ready", result: { ...texts, generatedAt: this.clock() } }),
        (error) => {
          // 本文・DID は出さない（AGENTS.md「つらい話への返信」のログの決まりに合わせる）。
          console.warn(
            "[WARN][NAGI_WRAPPED_PREVIEW] generation failed:",
            error instanceof Error ? error.message : String(error),
          );
          this.finish(key, generation, { state: "failed" });
        },
      )
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
    return entry;
  }

  private finish(key: string, generation: number, next: { state: "ready" | "failed"; result?: Result }) {
    const current = this.entries.get(key);
    // 作り直しで置き換わった・捨てた生成の結果は使わない。
    if (!current || current.generation !== generation) return;
    this.entries.set(key, { ...current, state: next.state, result: next.result });
  }

  /** 公開時刻を過ぎた年の分を捨てる。公開後はプレビューの経路自体が閉じるので、残しても使わない。 */
  private prune(now: Date) {
    for (const key of [...this.entries.keys()]) {
      const year = Number(key.split("\u0000")[1]);
      if (!(now.getTime() < wrappedSnapshotAt(year).getTime())) this.entries.delete(key);
    }
  }
}

function toSnapshot(entry: Entry): WrappedPreviewSnapshot {
  const result = entry.result;
  return {
    state: entry.state,
    ...(result
      ? {
          generatedAt: result.generatedAt.toISOString(),
          ...(result.review ? { review: result.review } : {}),
          ...(result.reviewLang ? { reviewLang: result.reviewLang } : {}),
          buzzwords: result.buzzwords,
        }
      : {}),
  };
}

export class WrappedPreviewClosedError extends Error {
  constructor(readonly reason: "closed" | "paused") {
    super(`wrapped preview ${reason}`);
  }
}

export const wrappedPreviewCache = new WrappedPreviewCache();

/**
 * POST /wrapped/preview の中身。運営者かどうかは AppView が判定してから呼ぶ（このサーバーは DID を知らない）。
 * ここでは、公開時刻を過ぎた年と、アクティビティ解析を止めている人を断る（AppView の判定と二重に見る）。
 */
export async function requestWrappedPreview(
  input: { did: string; year: number; refresh?: boolean },
  cache: WrappedPreviewCache = wrappedPreviewCache,
  now: Date = new Date(),
): Promise<WrappedPreviewSnapshot> {
  if (!(now.getTime() < wrappedSnapshotAt(input.year).getTime())) throw new WrappedPreviewClosedError("closed");
  if (await isActivityAnalysisPaused(input.did)) throw new WrappedPreviewClosedError("paused");
  return cache.request(input.did, input.year, { refresh: !!input.refresh });
}
