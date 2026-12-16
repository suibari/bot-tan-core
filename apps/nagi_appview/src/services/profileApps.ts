import type {
  OptionalProfileApp,
  ProfileAppSummary,
  ProfileAppView,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { db, nagiActorApps, nagiActors } from "@bsky-affirmative-bot/database";
import { and, eq, sql } from "drizzle-orm";
import {
  createContext,
  recentTime,
  type AppActor,
  type AppContext,
  type AppDefinition,
  type AppUse,
  type PdsAppDefinition,
} from "../profileApps/define.js";
import { PROFILE_APPS } from "../profileApps/registry.js";

/**
 * プロフィールの「使っているアプリ」（nagi_client PROFILE-13〜15）。アプリごとの違いは
 * profileApps/ の定義にあり、ここはどのアプリにも共通の判定・保存・取得だけを持つ。
 *
 * 判定ワーカー（ingest/actorAppsWorker.ts）と中身を返す getProfileApps は、同じ read を使う。
 * 「使っている」と「見せられる中身がある」を別々に決めると、アイコンだけ出て開くと空になる。
 */
const summary = ({ id, name, url }: AppDefinition): ProfileAppSummary => ({
  id,
  name,
  ...(url ? { url } : {}),
  icon: `/api/app-icon/${id}`,
});

const loadState = async (did: string) =>
  (
    await db
      .select({
        hidden: nagiActorApps.hidden,
        lastUsed: nagiActorApps.lastUsed,
        selected: nagiActorApps.selected,
      })
      .from(nagiActorApps)
      .where(eq(nagiActorApps.did, did))
      .limit(1)
  )[0];

type ActiveApp = { app: AppDefinition; usedAt: string; use?: AppUse };

/** PDS は読まず、保存済みの判定と AppView の DB だけで決める。最後に使った順。 */
async function activeApps(
  did: string,
  now: Date,
  apps: readonly AppDefinition[],
): Promise<ActiveApp[]> {
  const [state, uses] = await Promise.all([
    loadState(did),
    Promise.all(
      apps.map((app) => (app.source === "nagi" ? app.read(did, now) : undefined)),
    ),
  ]);
  if (state?.hidden) return [];
  return apps
    .flatMap((app, index) => {
      if (app.optional && !state?.selected.includes(app.id)) return [];
      const use = uses[index];
      const usedAt =
        app.source === "nagi"
          ? use?.usedAt
          : recentTime(state?.lastUsed?.[app.id], now);
      return usedAt ? [{ app, usedAt, use }] : [];
    })
    .sort((a, b) => b.usedAt.localeCompare(a.usedAt));
}

/** getProfile の apps。 */
export async function getActiveApps(
  did: string,
  now: Date = new Date(),
  apps: readonly AppDefinition[] = PROFILE_APPS,
): Promise<ProfileAppSummary[]> {
  return (await activeApps(did, now, apps)).map(({ app }) => summary(app));
}

export type Detection = {
  lastUsed: Record<string, string>;
  /** 読めなかったアプリ。前の判定を残す。 */
  failed: string[];
};

/** PDS を読んで、アプリごとの「最後に使った日時」を出す。PDS そのものを読めなければ投げる。 */
export async function detectApps(
  actor: AppActor,
  now: Date = new Date(),
  apps: readonly AppDefinition[] = PROFILE_APPS,
  context: Promise<AppContext> = createContext(actor, now),
): Promise<Detection> {
  const ready = await context;
  const detection: Detection = { lastUsed: {}, failed: [] };
  await Promise.all(
    apps.map(async (app) => {
      if (app.source !== "pds") return;
      try {
        const use = await app.read(ready);
        if (use) detection.lastUsed[app.id] = use.usedAt;
      } catch {
        detection.failed.push(app.id);
      }
    }),
  );
  return detection;
}

const CACHE_TTL_MS = 60_000;
const CACHE_LIMIT = 500;
const cache = new Map<
  string,
  { expiresAt: number; value: Promise<ProfileAppView[]> }
>();

async function viewOf(
  app: AppDefinition,
  read: () => Promise<AppUse | undefined>,
): Promise<ProfileAppView[]> {
  try {
    const use = await read();
    if (!use) return [];
    const content = await use.content?.();
    return [{ ...summary(app), usedAt: use.usedAt, ...(content ? { content } : {}) }];
  } catch {
    // 読めなかっただけで、使っていることは判定済み。名前とリンクだけを返す。
    return [summary(app)];
  }
}

async function readFromPds(
  did: string,
  now: Date,
  apps: readonly PdsAppDefinition[],
): Promise<ProfileAppView[]> {
  const [actor] = await db
    .select({
      did: nagiActors.did,
      handle: nagiActors.handle,
      pdsUrl: nagiActors.pdsUrl,
    })
    .from(nagiActors)
    .where(and(eq(nagiActors.did, did), eq(nagiActors.status, "active")))
    .limit(1);
  if (!actor) return [];
  const context = createContext(actor, now);
  return (
    await Promise.all(apps.map((app) => viewOf(app, async () => app.read(await context))))
  ).flat();
}

/** 短いキャッシュと同時要求の共有で、プロフィールを開くたびに相手の PDS を読むのを防ぐ。 */
function cachedFromPds(
  did: string,
  now: Date,
  apps: readonly PdsAppDefinition[],
): Promise<ProfileAppView[]> {
  const key = [did, ...apps.map(({ id }) => id)].join(" ");
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  cache.delete(key);
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  const value = readFromPds(did, now, apps);
  cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  value.catch(() => cache.delete(key));
  return value;
}

/** getProfileApps の中身。getActiveApps が挙げたアプリに限り、並びも揃える。 */
export async function getProfileApps(
  did: string,
  now: Date = new Date(),
  apps: readonly AppDefinition[] = PROFILE_APPS,
): Promise<ProfileAppView[]> {
  const active = await activeApps(did, now, apps);
  const fromPds = active.flatMap(({ app }) => (app.source === "pds" ? [app] : []));
  const views = (
    await Promise.all([
      ...active
        .filter(({ app }) => app.source === "nagi")
        .map(({ app, use }) => viewOf(app, async () => use)),
      fromPds.length ? cachedFromPds(did, now, fromPds) : [],
    ])
  ).flat();
  return active.flatMap(({ app }) => views.find(({ id }) => id === app.id) ?? []);
}

export type ProfileAppSettings = {
  showProfileApps: boolean;
  optionalProfileApps: OptionalProfileApp[];
};

/** 本人の設定。候補は選んでいないアプリの利用を含むので、本人以外に返さないこと（PROFILE-17）。 */
export async function getProfileAppSettings(
  did: string,
  now: Date = new Date(),
  apps: readonly AppDefinition[] = PROFILE_APPS,
): Promise<ProfileAppSettings> {
  const state = await loadState(did);
  return {
    showProfileApps: !state?.hidden,
    optionalProfileApps: apps.flatMap((app) => {
      if (!app.optional) return [];
      const selected = state?.selected.includes(app.id) ?? false;
      return selected || recentTime(state?.lastUsed[app.id], now)
        ? [{ ...summary(app), description: app.optional.description, selected }]
        : [];
    }),
  };
}

export const isOptionalApp = (id: unknown): id is string =>
  PROFILE_APPS.some((app) => app.optional && app.id === id);

/** 1アプリずつ書く。別の端末で選んだものを消さないよう、配列ごと置き換えない。 */
export async function putProfileAppSelection(
  did: string,
  { id, selected }: { id: string; selected: boolean },
) {
  const without = sql`array_remove(${nagiActorApps.selected}, ${id}::text)`;
  await db
    .insert(nagiActorApps)
    .values({ did, selected: selected ? [id] : [] })
    .onConflictDoUpdate({
      target: nagiActorApps.did,
      set: {
        selected: selected ? sql`array_append(${without}, ${id}::text)` : without,
      },
    });
}

export async function putShowProfileApps(did: string, show: boolean) {
  await db
    .insert(nagiActorApps)
    .values({ did, hidden: !show })
    .onConflictDoUpdate({
      target: nagiActorApps.did,
      set: { hidden: !show },
    });
}
