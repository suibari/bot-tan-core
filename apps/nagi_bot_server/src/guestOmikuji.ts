import {
  generateNagiOmikuji,
  type NagiOmikujiInput,
  type NagiOmikujiResult,
} from "@bsky-affirmative-bot/bot-brain";

/**
 * ゲスト（未サインイン）が引いた初凪のおみくじの解説（docs/hatsunagi-omikuji-records.md「ゲスト」）。
 *
 * - **このプロセスのメモリにだけ置く。** DB・PDS には書かない。紙の置き場所はゲストの端末で、ここは
 *   端末が受け取るまでの受け渡しに使うだけ。再起動で消えたら、次の問い合わせで書き直す（題と3項目は
 *   AppView が端末トークンから決めるので変わらない）。
 * - AppView の API は2本あるので、生成とキャッシュは1本しかないこのサーバーに置く（wrappedPreviewCache と同じ）。
 * - 生成は本番の generateNagiOmikuji をそのまま使う。渡すのは題と3項目だけで、利用者の情報は無い。
 * - 誰でも叩ける入口なので、同時に書くのは1枚、待ちは GUEST_OMIKUJI_MAX_QUEUE 枚、1日の生成回数は
 *   GUEST_OMIKUJI_DAILY_LIMIT 回まで。同じ LLM を使うサインイン済みの人やほかの機能を待たせない。
 */
export type GuestOmikujiSnapshot = {
  /** writing: 書いている・順番待ち / ready / failed: 書けなかった / limited: まだ始めておらず、始めてよいと言われていない。 */
  state: "writing" | "ready" | "failed" | "limited";
  /** この問い合わせで新しく生成を引き受けたか。AppView が IP ごとの回数に数える。 */
  started: boolean;
  comment?: NagiOmikujiResult;
};

type Entry = { state: "writing" | "ready" | "failed"; comment?: NagiOmikujiResult; updatedAt: number };

export const GUEST_OMIKUJI_MAX_QUEUE = 30;
/** 24時間あたりの LLM の呼び出し回数（書き直しも数える）。暴走を止めるためのもので、普段は届かない。 */
export const GUEST_OMIKUJI_DAILY_LIMIT = 1_000;
export const GUEST_OMIKUJI_MAX_ENTRIES = 2_000;
const MAX_ATTEMPTS = 3;
const DAY_MS = 24 * 60 * 60_000;
/** 1回の生成がこれより長ければ諦める。同時に1枚なので、固まった1枚で全員を止めない。 */
const ATTEMPT_TIMEOUT_MS = 120_000;
/** 書けなかった紙は、これだけ経ってから問い合わせが来たら書き直す。 */
export const GUEST_OMIKUJI_FAILED_RETRY_MS = 10 * 60_000;

export type GuestOmikujiGenerate = (input: NagiOmikujiInput) => Promise<NagiOmikujiResult>;

export class GuestOmikujiComments {
  private readonly entries = new Map<string, Entry>();
  private readonly queue: Array<{ key: string; input: NagiOmikujiInput }> = [];
  private running: Promise<void> | undefined;
  private window = { startedAt: 0, count: 0 };

  constructor(
    private readonly generate: GuestOmikujiGenerate = generateNagiOmikuji,
    private readonly clock: () => number = Date.now,
    private readonly timeoutMs = ATTEMPT_TIMEOUT_MS,
  ) {}

  /** 状態を返す。まだ書いておらず mayStart なら、順番待ちに入れる。生成の完了は待たない。 */
  request(key: string, input: NagiOmikujiInput, mayStart: boolean): GuestOmikujiSnapshot {
    const now = this.clock();
    this.prune(now);
    const entry = this.entries.get(key);
    if (entry) return { state: entry.state, started: false, ...(entry.comment ? { comment: entry.comment } : {}) };
    if (!mayStart) return { state: "limited", started: false };
    if (!this.hasBudget(now)) return { state: "failed", started: false };
    // 混んでいる。覚えずに「書いている」と返し、次のポーリングでもう一度並ばせる。
    if (this.queue.length >= GUEST_OMIKUJI_MAX_QUEUE) return { state: "writing", started: false };
    this.entries.set(key, { state: "writing", updatedAt: now });
    this.queue.push({ key, input });
    this.running ??= this.drain().finally(() => {
      this.running = undefined;
    });
    return { state: "writing", started: true };
  }

  /** テスト用。並んでいるものが全部終わるのを待つ。 */
  async settled(): Promise<void> {
    await this.running;
  }

  private async drain() {
    for (let job = this.queue.shift(); job; job = this.queue.shift()) {
      const comment = await this.write(job.input);
      // 入れ直して、上限で捨てる順を「書き終えた古い順」にする。
      this.entries.delete(job.key);
      this.entries.set(job.key, {
        state: comment ? "ready" : "failed",
        ...(comment ? { comment } : {}),
        updatedAt: this.clock(),
      });
    }
  }

  private async write(input: NagiOmikujiInput): Promise<NagiOmikujiResult | undefined> {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && this.hasBudget(this.clock()); attempt += 1) {
      this.window.count += 1;
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          this.generate(input),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timed out")), this.timeoutMs);
          }),
        ]);
      } catch (error) {
        console.warn(
          `[WARN][GUEST_OMIKUJI] attempt ${attempt} failed:`,
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        clearTimeout(timer);
      }
    }
    return undefined;
  }

  private hasBudget(now: number): boolean {
    if (now - this.window.startedAt >= DAY_MS) this.window = { startedAt: now, count: 0 };
    if (this.window.count < GUEST_OMIKUJI_DAILY_LIMIT) return true;
    console.warn("[WARN][GUEST_OMIKUJI] daily generation limit reached");
    return false;
  }

  private prune(now: number) {
    for (const [key, entry] of this.entries) {
      const age = now - entry.updatedAt;
      if ((entry.state === "failed" && age >= GUEST_OMIKUJI_FAILED_RETRY_MS) || (entry.state === "ready" && age >= DAY_MS))
        this.entries.delete(key);
    }
    for (const [key, entry] of this.entries) {
      if (this.entries.size < GUEST_OMIKUJI_MAX_ENTRIES) break;
      if (entry.state !== "writing") this.entries.delete(key);
    }
  }
}

export const guestOmikujiComments = new GuestOmikujiComments();

/** POST /omikuji/guest の本文を確かめる。key は AppView が作った端末トークンのハッシュ（生のトークンは来ない）。 */
export function parseGuestOmikujiRequest(
  body: unknown,
): { key: string; input: NagiOmikujiInput; mayStart: boolean } | undefined {
  const value = (body ?? {}) as Record<string, unknown>;
  const { key, title, items } = value;
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) return undefined;
  if (typeof title !== "string" || !title) return undefined;
  if (!Array.isArray(items) || items.length !== 3 || !items.every((item) => typeof item === "string")) return undefined;
  return { key, input: { title, items: items as string[] }, mayStart: value.mayStart === true };
}
