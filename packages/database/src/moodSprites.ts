import { and, desc, eq, isNull, lt, ne, notInArray } from "drizzle-orm";
import { bot_mood_sprites, db } from "./db.js";

/**
 * Nagi の「いまのbotたん」のドット絵の行（schema.ts の bot_mood_sprites、docs/mood-sprite.md）。
 * 積むのは biorhythm の step、描くのは biorhythm のワーカー、配信は AppView。
 */

export type MoodSpriteRow = typeof bot_mood_sprites.$inferSelect;

/** Sleep の絵がこの枚数たまったら、新しく描かずに使い回す。 */
export const SLEEP_SPRITE_POOL = 4;
/** 描き終えた行・捨てた行を残す日数。いまの1枚と Sleep の手持ちは消さない。 */
const RETENTION_DAYS = 7;

/**
 * mood を更新したら1行積む。天気の区分が変わったときも、いまの mood のまま積み直す。
 * 描いていない古い行は、もう要らないので捨てる。
 */
export async function enqueueMoodSprite(status: string, mood: string, weather: string | null = null): Promise<number> {
  return db.transaction(async (tx) => {
    await tx
      .update(bot_mood_sprites)
      .set({ state: "superseded" })
      .where(eq(bot_mood_sprites.state, "queued"));
    const [row] = await tx
      .insert(bot_mood_sprites)
      .values({ status, mood, weather })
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

/** 新しく描いた Sleep の絵（使い回しではないもの）を、同じ天気のものだけ新しい順に。 */
async function sleepPool(
  limit: number,
  weather: string | null,
): Promise<Array<{ id: number; image: string | null; plan: unknown }>> {
  return db
    .select({ id: bot_mood_sprites.id, image: bot_mood_sprites.image, plan: bot_mood_sprites.plan })
    .from(bot_mood_sprites)
    .where(
      and(
        eq(bot_mood_sprites.status, "Sleep"),
        eq(bot_mood_sprites.state, "done"),
        isNull(bot_mood_sprites.reused_from),
        weather === null ? isNull(bot_mood_sprites.weather) : eq(bot_mood_sprites.weather, weather),
      ),
    )
    .orderBy(desc(bot_mood_sprites.id))
    .limit(limit);
}

/**
 * 使い回せる Sleep の絵を1枚選ぶ。手持ちが SLEEP_SPRITE_POOL 枚に満たなければ undefined（描き足す）。
 * 手持ちは天気ごとに分ける（雨の夜に晴の寝姿を出さない）。直前に出していた絵（previousId）とは違う絵を選ぶ。
 */
export async function pickSleepSprite(
  random: () => number = Math.random,
  previousId?: number,
  weather: string | null = null,
): Promise<{ id: number; image: string; plan: unknown } | undefined> {
  const pool = (await sleepPool(SLEEP_SPRITE_POOL, weather)).filter(
    (row): row is { id: number; image: string; plan: unknown } => Boolean(row.image),
  );
  if (pool.length < SLEEP_SPRITE_POOL) return undefined;
  const candidates = pool.filter((row) => row.id !== previousId);
  return candidates[Math.floor(random() * candidates.length)] ?? pool[0];
}

/** いま出す1枚。描き終えた行のうち最新。 */
export async function latestMoodSprite(): Promise<
  | Pick<MoodSpriteRow, "id" | "status" | "weather" | "image" | "reused_from" | "created_at" | "finished_at">
  | undefined
> {
  const [row] = await db
    .select({
      id: bot_mood_sprites.id,
      status: bot_mood_sprites.status,
      weather: bot_mood_sprites.weather,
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

/** Sleep の手持ちを分ける天気。null は天気が取れていなかった行。 */
const SLEEP_POOL_WEATHERS: ReadonlyArray<string | null> = [null, "sunny", "rainy", "snowy"];

/** 古い行を消す。いまの1枚と、使い回し元の Sleep の絵（天気ごと）は残す。 */
export async function pruneMoodSprites(now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const latest = await latestMoodSprite();
  const pools = await Promise.all(SLEEP_POOL_WEATHERS.map((weather) => sleepPool(SLEEP_SPRITE_POOL, weather)));
  const keep = [...pools.flat().map((row) => row.id), ...(latest ? [latest.id] : [])];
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
