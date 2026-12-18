import {
  db,
  embeddingProfile,
  nagiActors,
  nagiPosts,
  nagiProfiles,
  nagiRegistrations,
} from "@bsky-affirmative-bot/database";
import {
  and,
  asc,
  eq,
  exists,
  ilike,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { config } from "../config.js";
import { DID } from "../util/pds.js";
import {
  embedQuery,
  relativeCut,
  SEMANTIC_LIMIT,
  semanticConditions,
  type SearchMode,
} from "./hybridSearch.js";
import { ApiError } from "../middleware/errors.js";

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

// これより短いクエリは意味検索をかけない（タイプアヘッドのノイズとレイテンシを避け、
// 従来の handle/displayName prefix 挙動をそのまま維持する）。
const MIN_SEMANTIC_LEN = 3;

/**
 * getProfile の actor は AT Protocol の慣例どおり DID と handle の両方を受け付ける。
 *
 * `includeInactive` は停止・凍結中（#330）の人も handle で引く。プロフィールを 404 にせず
 * 「停止中のアカウント」と出すため、getProfile だけが使う。
 */
export async function resolveActorDid(
  rawActor: string,
  { includeInactive = false }: { includeInactive?: boolean } = {},
): Promise<string> {
  const actor = rawActor.trim().replace(/^@/, "");
  if (actor.startsWith("did:")) return actor;
  const [row] = await db
    .select({ did: nagiActors.did })
    .from(nagiActors)
    .where(
      and(
        includeInactive ? undefined : eq(nagiActors.status, "active"),
        eq(sql<string>`lower(${nagiActors.handle})`, actor.toLowerCase()),
      ),
    )
    // 同じ handle の行が残っていたら（停止した人の handle を別の人が取った場合など）、利用中の人を優先する。
    .orderBy(sql`${nagiActors.status} = 'active' desc`)
    .limit(1);
  if (!row) throw new ApiError(404, "not_found", "Actor not found");
  return row.did;
}

// プロフィール埋め込み(displayName+description+分析)は短文で距離が出やすいので、投稿より緩めの
// しきい値を既定にする。env で調整可能。
// 値は埋め込みモデルごとの較正テーブル（packages/database/src/embeddingProfiles.ts）が持つ。
// 接頭辞を入れると距離スケールが約 +0.19 上がるため、接頭辞としきい値は必ずセットで動く
// 必要があり、テーブルにまとめることでその結合を構造として担保している。
// この値自体に関連/無関連の選別能力はなく、実際に効いているのは relativeCut と SEMANTIC_LIMIT。
const actorSemDistMax = (): number => embeddingProfile().actorDistMax;

const actorView = ({
  actor,
  profile,
}: {
  actor: typeof nagiActors.$inferSelect;
  profile: typeof nagiProfiles.$inferSelect | null;
}) => ({
  did: actor.did,
  handle: actor.handle,
  displayName: profile?.displayName ?? undefined,
  avatar: profile?.avatarCid
    ? `/api/blob/${encodeURIComponent(actor.did)}/${profile.avatarCid}`
    : undefined,
});

export async function searchActors(
  rawQuery: string,
  limit: number,
  mode: SearchMode = "hybrid",
) {
  const query = rawQuery.trim().replace(/^@/, "").trim().slice(0, 256);
  if (!query) return { actors: [] };
  const escaped = escapeLike(query);
  const contains = `%${escaped}%`;
  const prefix = `${escaped}%`;
  // handle / displayName にその語が入っているか。exact の条件であり、semantic の除外条件でもある。
  const lexical = or(
    ilike(nagiActors.handle, contains),
    ilike(nagiProfiles.displayName, contains),
  )!;
  const selection = { actor: nagiActors, profile: nagiProfiles };
  // プロフィール未設定・削除済みでも、投稿があれば Nagi のユーザーとして探せる。
  // posts を join すると投稿数だけ重複するため、存在だけを確認する。
  const searchable = and(
    eq(nagiActors.status, "active"),
    or(
      isNotNull(nagiProfiles.did),
      exists(
        db
          .select({ uri: nagiPosts.uri })
          .from(nagiPosts)
          .where(
            and(eq(nagiPosts.did, nagiActors.did), isNull(nagiPosts.deletedAt)),
          ),
      ),
    ),
  );
  const from = () =>
    db
      .select(selection)
      .from(nagiActors)
      .leftJoin(nagiProfiles, eq(nagiActors.did, nagiProfiles.did));

  if (mode === "exact") {
    const rows = await from()
      .where(and(searchable, lexical))
      .orderBy(
        // handle 前方一致 → displayName 前方一致 → それ以外の部分一致。
        sql`CASE
          WHEN ${nagiActors.handle} ILIKE ${prefix} THEN 0
          WHEN ${nagiProfiles.displayName} ILIKE ${prefix} THEN 1
          ELSE 2
        END`,
        asc(nagiActors.handle),
      )
      .limit(Math.min(20, Math.max(1, limit)));
    return { actors: rows.map(actorView) };
  }

  // 短すぎるクエリは埋め込みがノイズにしかならないので意味検索をかけない。
  const embedding =
    query.length >= MIN_SEMANTIC_LEN
      ? await embedQuery(query, { expand: mode === "semantic" })
      : null;

  if (mode === "semantic") {
    const conditions = semanticConditions({
      embedding,
      q: query,
      embeddingCol: nagiProfiles.embedding,
      // 除外は ILIKE 一発ではなく handle/displayName の両方を見る必要があるので、
      // textExpr にはその連結を渡して semanticConditions の not ilike をそのまま効かせる。
      textExpr: sql`coalesce(${nagiActors.handle}, '') || ' ' || coalesce(${nagiProfiles.displayName}, '')`,
      distMax: actorSemDistMax(),
    });
    if (!conditions) return { actors: [] };
    const rows = await db
      .select({ ...selection, semDistance: conditions.distance })
      .from(nagiProfiles)
      .innerJoin(nagiActors, eq(nagiActors.did, nagiProfiles.did))
      .where(and(eq(nagiActors.status, "active"), conditions.match))
      .orderBy(conditions.orderBy, asc(nagiActors.handle))
      .limit(SEMANTIC_LIMIT);
    return {
      actors: relativeCut(rows, (row) => Number(row.semDistance)).map(actorView),
    };
  }

  // hybrid（既定・タイプアヘッド互換）: 語彙一致と意味近傍を1本にまとめた従来の挙動。
  const vec = embedding ? sql`${`[${embedding.join(",")}]`}::vector` : null;
  const semMatch = vec
    ? sql`(${nagiProfiles.embedding} is not null and (${nagiProfiles.embedding} <=> ${vec}) < ${actorSemDistMax()})`
    : sql`false`;
  const rows = await from()
    .where(and(searchable, or(lexical, semMatch)))
    .orderBy(
      // タイプアヘッド優先: handle 前方一致 → displayName 前方一致 → それ以外。
      sql`CASE
        WHEN ${nagiActors.handle} ILIKE ${prefix} THEN 0
        WHEN ${nagiProfiles.displayName} ILIKE ${prefix} THEN 1
        ELSE 2
      END`,
      // 前方一致しない層は意味的に近い順（embedding があるときのみ）。
      ...(vec ? [sql`(${nagiProfiles.embedding} <=> ${vec}) asc nulls last`] : []),
      asc(nagiActors.handle),
    )
    .limit(Math.min(10, Math.max(1, limit)));
  return { actors: rows.map(actorView) };
}

/** getProfiles の上限。app.bsky.actor.getProfiles は25件だが、フォロー先の照合用に100件まで受ける。 */
export const GET_PROFILES_LIMIT = 100;

export type ProfileViewBasic = {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
};

/**
 * actors（クエリ文字列）を検証して重複を除いた DID の配列にする。
 * 1件だけのときは Express が文字列で渡すので配列へ寄せる。
 * 101件以上・DID でない値・空は 400（getBookmarkStates と同じく、一部だけ捨てずに全体を弾く）。
 */
export function parseProfileActors(raw: unknown): string[] {
  const values =
    raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  if (!values.length)
    throw new ApiError(400, "invalid_request", "actors is required");
  if (values.length > GET_PROFILES_LIMIT)
    throw new ApiError(
      400,
      "invalid_request",
      `actors must contain at most ${GET_PROFILES_LIMIT} DIDs`,
    );
  if (values.some((value) => typeof value !== "string" || !DID.test(value)))
    throw new ApiError(400, "invalid_request", "actors must be DIDs");
  return [...new Set(values as string[])];
}

/**
 * DID の一覧のうち Nagi の利用者だけを、候補表示に要る項目（did・handle・表示名・アバター）で返す。
 *
 * 利用者かどうかの正本は nagi.registrations（isNagiRegistered と同じ）。PDS の profile が
 * あるだけの人は含めない。botたんは登録の判定を受けないので、登録が無くても含める。
 * 停止・削除されたアクター（nagi.actors.status が active 以外）は省く。actors の行が
 * まだ無い（handle 未解決の）利用者は、getProfile と同じく handle に DID を入れて返す。
 * 本文・自己紹介・分析などは返さない。
 */
export async function getProfiles(
  dids: readonly string[],
): Promise<{ actors: ProfileViewBasic[] }> {
  if (!dids.length) return { actors: [] };
  const rows = await db
    .select({
      did: nagiRegistrations.did,
      handle: nagiActors.handle,
      status: nagiActors.status,
      displayName: nagiProfiles.displayName,
      avatarCid: nagiProfiles.avatarCid,
    })
    .from(nagiRegistrations)
    .leftJoin(nagiActors, eq(nagiActors.did, nagiRegistrations.did))
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiRegistrations.did))
    .where(inArray(nagiRegistrations.did, [...dids]));
  const byDid = new Map(
    rows
      .filter((row) => row.status === null || row.status === "active")
      .map((row) => [row.did, row]),
  );
  if (dids.includes(config.botDid) && !byDid.has(config.botDid)) {
    const [bot] = await db
      .select({
        did: nagiActors.did,
        handle: nagiActors.handle,
        status: nagiActors.status,
        displayName: nagiProfiles.displayName,
        avatarCid: nagiProfiles.avatarCid,
      })
      .from(nagiActors)
      .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiActors.did))
      .where(eq(nagiActors.did, config.botDid));
    if (bot && bot.status === "active") byDid.set(bot.did, bot);
  }
  return {
    actors: dids.flatMap((did) => {
      const row = byDid.get(did);
      if (!row) return [];
      return [
        {
          did,
          handle: row.handle ?? did,
          ...(row.displayName ? { displayName: row.displayName } : {}),
          ...(row.avatarCid
            ? { avatar: `/api/blob/${encodeURIComponent(did)}/${row.avatarCid}` }
            : {}),
        },
      ];
    }),
  };
}
