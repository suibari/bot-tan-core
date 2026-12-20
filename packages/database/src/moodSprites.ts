import { and, desc, eq, isNull, lt, ne, notInArray } from "drizzle-orm";
import { bot_mood_sprites, db } from "./db.js";

/**
 * Nagi の「いまのbotたん」のドット絵の行（schema.ts の bot_mood_sprites、docs/mood-sprite.md）。
 * 積むのは biorhythm の step、描くのは biorhythm のワーカー、配信は AppView。
 */

export type MoodSpriteRow = typeof bot_mood_sprites.$inferSelect;

/** Sleep の絵がこの枚数たまったら、新しく描かずに使い回す。家と学校（二度寝）で別々に数える。 */
export const SLEEP_SPRITE_POOL = 4;
/** 描き終えた行・捨てた行を残す日数。いまの1枚と Sleep の手持ちは消さない。 */
const RETENTION_DAYS = 7;

/** mood を更新したら1行積む。描いていない古い行は、もう要らないので捨てる。 */
export async function enqueueMoodSprite(status: string, mood: string, schoolNap = false): Promise<number> {
  return db.transaction(async (tx) => {
    await tx
      .update(bot_mood_sprites)
      .set({ state: "superseded" })
      .where(eq(bot_mood_sprites.state, "queued"));
    const [row] = await tx
      .insert(bot_mood_sprites)
      .values({ status, mood, school_nap: schoolNap })
      .returning({ id: bot_mood_sprites.id });
    return row.id;
  });
}

/** 描く行を1つ選ぶ。いちばん新しい queued だけを描き、それより古い queued は捨てる。 */
export async function takeLatestQueuedMoodSprite(): Promise<MoodSpriteRow | undefined> {
  const [latest] = await db
    .select()
    .from(bot_mood_sprites)
    .where(eq(bot_mood_sprites.state, "queued"))
    .orderBy(desc(bot_mood_sprites.id))
    .limit(1);
  if (!latest) return undefined;
  await db
    .update(bot_mood_sprites)
    .set({ state: "superseded" })
    .where(and(eq(bot_mood_sprites.state, "queued"), lt(bot_mood_sprites.id, latest.id)));
  return latest;
}

export async function completeMoodSprite(
  id: number,
  result: { plan: unknown; image: string; reusedFrom?: number },
): Promise<void> {
  await db
    .update(bot_mood_sprites)
    .set({
      state: "done",
      plan: result.plan,
      image: result.image,
      reused_from: result.reusedFrom ?? null,
      finished_at: new Date(),
    })
    .where(eq(bot_mood_sprites.id, id));
}

export async function failMoodSprite(id: number, error: string, plan?: unknown): Promise<void> {
  await db
    .update(bot_mood_sprites)
    .set({ state: "failed", error: error.slice(0, 500), plan: plan ?? null, finished_at: new Date() })
    .where(eq(bot_mood_sprites.id, id));
}

/** 新しく描いた Sleep の絵（使い回しではないもの）を新しい順に。 */
async function sleepPool(
  schoolNap: boolean,
  limit: number,
): Promise<Array<{ id: number; image: string | null; plan: unknown }>> {
  return db
    .select({ id: bot_mood_sprites.id, image: bot_mood_sprites.image, plan: bot_mood_sprites.plan })
    .from(bot_mood_sprites)
    .where(
      and(
        eq(bot_mood_sprites.status, "Sleep"),
        eq(bot_mood_sprites.school_nap, schoolNap),
        eq(bot_mood_sprites.state, "done"),
        isNull(bot_mood_sprites.reused_from),
      ),
    )
    .orderBy(desc(bot_mood_sprites.id))
    .limit(limit);
}

/**
 * 使い回せる Sleep の絵を1枚選ぶ。手持ちが SLEEP_SPRITE_POOL 枚に満たなければ undefined（描き足す）。
 * 直前に出していた絵（previousId）とは違う絵を選ぶ。schoolNap が違う絵は混ぜない
 * （混ぜると、夜の就寝に教室の絵が、平日の二度寝にベッドの絵が出る）。
 */
export async function pickSleepSprite(
  schoolNap: boolean,
  random: () => number = Math.random,
  previousId?: number,
): Promise<{ id: number; image: string; plan: unknown } | undefined> {
  const pool = (await sleepPool(schoolNap, SLEEP_SPRITE_POOL)).filter(
    (row): row is { id: number; image: string; plan: unknown } => Boolean(row.image),
  );
  if (pool.length < SLEEP_SPRITE_POOL) return undefined;
  const candidates = pool.filter((row) => row.id !== previousId);
  return candidates[Math.floor(random() * candidates.length)] ?? pool[0];
}

/** いま出す1枚。描き終えた行のうち最新。 */
export async function latestMoodSprite(): Promise<
  | Pick<MoodSpriteRow, "id" | "status" | "image" | "reused_from" | "created_at" | "finished_at">
  | undefined
> {
  const [row] = await db
    .select({
      id: bot_mood_sprites.id,
      status: bot_mood_sprites.status,
      image: bot_mood_sprites.image,
      reused_from: bot_mood_sprites.reused_from,
      created_at: bot_mood_sprites.created_at,
      finished_at: bot_mood_sprites.finished_at,
    })
    .from(bot_mood_sprites)
    .where(eq(bot_mood_sprites.state, "done"))
    .orderBy(desc(bot_mood_sprites.id))
    .limit(1);
  return row;
}

/**
 * id を指定して1行の状態を読む。定期ポストが「この step で積んだ絵」が描き上がったかを
 * 確かめるのに使う（#338）。latestMoodSprite と違い、前の mood の絵を返さない。
 */
export async function getMoodSpriteState(
  id: number,
): Promise<Pick<MoodSpriteRow, "id" | "state" | "status" | "mood" | "image"> | undefined> {
  const [row] = await db
    .select({
      id: bot_mood_sprites.id,
      state: bot_mood_sprites.state,
      status: bot_mood_sprites.status,
      mood: bot_mood_sprites.mood,
      image: bot_mood_sprites.image,
    })
    .from(bot_mood_sprites)
    .where(eq(bot_mood_sprites.id, id))
    .limit(1);
  return row;
}

/** 古い行を消す。いまの1枚と、使い回し元の Sleep の絵は残す。 */
export async function pruneMoodSprites(now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const latest = await latestMoodSprite();
  const pools = [...(await sleepPool(false, SLEEP_SPRITE_POOL)), ...(await sleepPool(true, SLEEP_SPRITE_POOL))];
  const keep = [...pools.map((row) => row.id), ...(latest ? [latest.id] : [])];
  await db
    .delete(bot_mood_sprites)
    .where(
      and(
        lt(bot_mood_sprites.created_at, cutoff),
        ne(bot_mood_sprites.state, "queued"),
        keep.length > 0 ? notInArray(bot_mood_sprites.id, keep) : undefined,
      ),
    );
}
