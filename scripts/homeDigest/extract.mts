/**
 * #423 評価の抽出クエリ。**読み取り専用**で、閲覧者本人のホーム範囲だけを読む。
 *
 * - こっそり投稿（スレッドルートが kossori）は SQL で外す。本文も件数も持ち出さない。
 * - 条件はホームTL（homeTimelineVisibility・operatorVisibility・activeAuthorVisibility・muteVisibility）と
 *   そろえ、さらにアクティビティ解析を止めていた期間の投稿を外す（#407）。
 * - 日時は ISO 文字列にして `::timestamptz` で明示的に型を付ける。`Date` をパラメータに入れない
 *   （AGENTS.md「Database timestamp parameters」。postgres.js の unsafe はエンコーダを持たない）。
 */

export type Query = { name: string; text: string; params: (string | string[])[] };

/** ホームTLと同じ「このスレッドはホームに出る」条件。p はその投稿。 */
const HOME_THREAD = (homeActorsParam: string) => `exists (
      select 1 from nagi.posts as thread_root
      where thread_root.uri = coalesce(p.reply_root_uri, p.uri)
        and thread_root.deleted_at is null
        and thread_root.did = any(${homeActorsParam}::text[])
        and not thread_root.kossori
    )`;

/** こっそりのスレッドに属さない（ホームの外の投稿にも使う）。 */
const NOT_KOSSORI_THREAD = `not exists (
      select 1 from nagi.posts as thread_root
      where thread_root.uri = coalesce(p.reply_root_uri, p.uri)
        and thread_root.kossori
    )`;

/**
 * 止めていた期間の投稿を外す条件。表がまだ無い DB（#407 の表を適用する前）では、
 * 止めている人もいないので条件を置かない。表の有無は pausesTableQuery で先に確かめる。
 */
let pausesTable = true;
export function setPausesTable(exists: boolean) {
  pausesTable = exists;
}
export const pausesTableQuery: Query = {
  name: "pausesTable",
  text: `select to_regclass('nagi.activity_analysis_pauses') is not null as exists`,
  params: [],
};
const outsidePauses = () => (pausesTable ? OUTSIDE_PAUSES_SQL : "true");
const OUTSIDE_PAUSES_SQL = `not exists (
      select 1 from nagi.activity_analysis_pauses as pause
      where pause.did = p.did
        and pause.started_at <= p.record_created_at
        and (pause.ended_at is null or pause.ended_at > p.record_created_at)
    )`;

export function viewerQueries(viewerDid: string): Query[] {
  return [
    {
      name: "viewer",
      text: `select a.did, a.handle, (select count(*)::int from nagi.registrations r where r.did = a.did) as registered,
               ${pausesTable ? "exists (select 1 from nagi.activity_analysis_pauses pa where pa.did = a.did and pa.ended_at is null)" : "false"} as paused
             from nagi.actors a where a.did = $1`,
      params: [viewerDid],
    },
    {
      name: "members",
      text: `select m.member_did as did, coalesce(a.handle, m.member_did) as handle, coalesce(pr.display_name, '') as display_name
             from nagi.private_list_members m
             left join nagi.actors a on a.did = m.member_did
             left join nagi.profiles pr on pr.did = m.member_did
             where m.owner_did = $1`,
      params: [viewerDid],
    },
    {
      name: "mutes",
      text: `select subject_type::text as subject_type, subject from nagi.mutes where muter_did = $1`,
      params: [viewerDid],
    },
  ];
}

export type WindowParams = {
  viewerDid: string;
  botDid: string;
  members: string[];
  since: string;
  until: string;
  mutedActors: string[];
  mutedTags: string[];
  hiddenPosts: string[];
};

/** 閲覧者本人に許されたホーム範囲の、期間内の投稿。 */
export function windowPostsQuery(w: WindowParams): Query {
  return {
    name: "posts",
    text: `select p.uri, p.did, p.text, p.record_created_at, p.indexed_at, p.reply_root_uri, p.reply_parent_uri, p.quote_uri,
             coalesce(jsonb_array_length(case when jsonb_typeof(p.embed_images) = 'array' then p.embed_images end), 0)::int as images,
             (p.embed_video is not null) as video,
             p.record_json -> 'embed' as embed, p.facets, p.embedding::text as embedding
           from nagi.posts p
           where p.did = any($3::text[])
             and p.did <> $1 and p.did <> $2
             and p.deleted_at is null
             and p.indexed_at > $4::timestamptz and p.indexed_at <= $5::timestamptz
             and ${HOME_THREAD("$9")}
             and not exists (
               select 1 from nagi.operator_actions oa
               where oa.target_type = 'post' and oa.action = 'hide' and oa.target_key = p.uri
             )
             and not exists (select 1 from nagi.actors aa where aa.did = p.did and aa.status <> 'active')
             and p.did <> all($6::text[])
             and (p.reply_root_uri is null or coalesce((
               select thread_root.did <> all($6::text[]) from nagi.posts thread_root
               where thread_root.uri = p.reply_root_uri and thread_root.deleted_at is null
             ), false))
             and not (coalesce(p.tags, '{}'::text[]) && $7::text[])
             and p.uri <> all($8::text[])
             and (p.reply_root_uri is null or p.reply_root_uri <> all($8::text[]))
             and ${outsidePauses()}
           order by p.indexed_at, p.uri`,
    params: [
      w.viewerDid,
      w.botDid,
      w.members,
      w.since,
      w.until,
      w.mutedActors,
      w.mutedTags,
      w.hiddenPosts,
      [w.viewerDid, w.botDid, ...w.members],
    ],
  };
}

/** SQL で外した件数（理由ごと）。内容は読まない。こっそりは数えない（件数にも入れない決定）。 */
export function excludedCountsQuery(w: WindowParams): Query {
  return {
    name: "excluded",
    text: `select
             count(*) filter (where p.deleted_at is not null)::int as deleted,
             count(*) filter (where p.deleted_at is null and exists (
               select 1 from nagi.operator_actions oa where oa.target_type = 'post' and oa.action = 'hide' and oa.target_key = p.uri))::int as operator_hidden,
             count(*) filter (where p.deleted_at is null and not ${outsidePauses()})::int as analysis_paused
           from nagi.posts p
           where p.did = any($1::text[])
             and p.indexed_at > $2::timestamptz and p.indexed_at <= $3::timestamptz
             and ${NOT_KOSSORI_THREAD}`,
    params: [w.members, w.since, w.until],
  };
}

/** 珍しさの計算用。投稿の時刻だけ。こっそりのスレッドと止めていた期間は数えない。 */
export function authorActivityQuery(members: string[], since: string, until: string): Query {
  return {
    name: "activity",
    text: `select p.did, p.indexed_at from nagi.posts p
           where p.did = any($1::text[]) and p.deleted_at is null
             and p.indexed_at > $2::timestamptz and p.indexed_at <= $3::timestamptz
             and ${NOT_KOSSORI_THREAD}
             and ${outsidePauses()}`,
    params: [members, since, until],
  };
}

/** 閲覧者本人のリアクション・返信・引用。こっそりのスレッドの中の分は数えない。 */
export function interactionQueries(viewerDid: string, since: string, until: string): Query[] {
  return [
    {
      name: "reactions",
      text: `select r.subject_uri, r.created_at from nagi.reactions r
             where r.did = $1 and r.created_at > $2::timestamptz and r.created_at <= $3::timestamptz
               and r.subject_uri like 'at://%/com.suibari.nagi.post/%'
               and not exists (
                 select 1 from nagi.posts s
                 join nagi.posts thread_root on thread_root.uri = coalesce(s.reply_root_uri, s.uri)
                 where s.uri = r.subject_uri and thread_root.kossori
               )`,
      params: [viewerDid, since, until],
    },
    {
      name: "viewerPosts",
      text: `select p.uri, p.indexed_at, p.reply_parent_uri, p.quote_uri, p.embedding::text as embedding
             from nagi.posts p
             where p.did = $1 and p.deleted_at is null
               and p.indexed_at > $2::timestamptz and p.indexed_at <= $3::timestamptz
               and ${NOT_KOSSORI_THREAD}
               and ${outsidePauses()}
             order by p.indexed_at`,
      params: [viewerDid, since, until],
    },
    {
      name: "probes",
      text: `select embedding::text as embedding from nagi.actor_interest_probes where did = $1 order by position`,
      params: [viewerDid],
    },
    {
      name: "keywords",
      text: `select keyword from nagi.actor_interest_keywords where did = $1
             union select genre from nagi.actor_interest_genres where did = $1`,
      params: [viewerDid],
    },
  ];
}

export function parseVector(raw: unknown): number[] | null {
  if (typeof raw !== "string" || !raw.startsWith("[")) return null;
  const values = raw.slice(1, -1).split(",").map(Number);
  return values.every(Number.isFinite) ? values : null;
}

/** facet のメンション先の DID。 */
export function extractMentions(facets: unknown): string[] {
  const dids = new Set<string>();
  if (Array.isArray(facets)) {
    for (const facet of facets as any[]) {
      for (const feature of facet?.features ?? []) {
        if (typeof feature?.did === "string" && feature.did.startsWith("did:") && String(feature.$type ?? "").endsWith("#mention"))
          dids.add(feature.did);
      }
    }
  }
  return [...dids];
}

/**
 * 本文に `@handle` と書かれているか。ほかのアプリから届く投稿（贈り物の通知など）は、
 * メンションの facet を付けずに本文へ `@handle` だけを書くことがある。前後が handle の文字でないものに限る。
 */
export function mentionsHandleInText(text: string, handle: string): boolean {
  if (!handle) return false;
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w.@-])@${escaped}(?![\\w-]|\\.[\\w])`, "i").test(text);
}

export function viewerHandleQuery(viewerDid: string): Query {
  return { name: "viewerHandle", text: `select handle from nagi.actors where did = $1`, params: [viewerDid] };
}

/** 抽出済みの投稿の facet だけを読み直す（mentions コマンド）。本文・ほかの列は読まない。 */
export function facetsQuery(uris: string[]): Query {
  return { name: "facets", text: `select uri, facets from nagi.posts where uri = any($1::text[])`, params: [uris] };
}

/** facet のリンクと外部リンク埋め込みから URL を取る。 */
export function extractLinks(facets: unknown, embed: unknown): string[] {
  const links = new Set<string>();
  if (Array.isArray(facets)) {
    for (const facet of facets as any[]) {
      for (const feature of facet?.features ?? []) {
        if (typeof feature?.uri === "string" && /^https?:\/\//.test(feature.uri)) links.add(feature.uri);
      }
    }
  }
  const visit = (value: any) => {
    if (!value || typeof value !== "object") return;
    if (typeof value.external?.uri === "string" && /^https?:\/\//.test(value.external.uri)) links.add(value.external.uri);
    if (value.media) visit(value.media);
  };
  visit(embed);
  return [...links];
}

export type ImagePostParams = Omit<WindowParams, "since" | "until">;

/**
 * 画像付き投稿の創作物判定の評価用（#423）。閲覧者本人とそのホームの人の、期間を問わない画像付き投稿。
 * 除外はホームの要約と同じ（こっそり・削除・運営の非表示・止めた人・ミュート・解析を止めていた期間・botたん）。
 * 画像の中身は blob の参照（cid・mime・寸法）と alt だけを読み、blob は投稿者の PDS の公開 getBlob で取る。
 */
export function imagePostsQuery(w: ImagePostParams): Query {
  return {
    name: "imagePosts",
    text: `select p.uri, p.did, p.text, p.record_created_at, p.indexed_at, p.reply_parent_uri, p.tags,
             p.embed_images, a.pds_url
           from nagi.posts p
           join nagi.actors a on a.did = p.did
           where p.did = any($2::text[])
             and p.did <> $1
             and p.deleted_at is null
             and jsonb_typeof(p.embed_images) = 'array' and jsonb_array_length(p.embed_images) > 0
             and ${HOME_THREAD("$6")}
             and not exists (
               select 1 from nagi.operator_actions oa
               where oa.target_type = 'post' and oa.action = 'hide' and oa.target_key = p.uri
             )
             and a.status = 'active'
             and p.did <> all($3::text[])
             and (p.reply_root_uri is null or coalesce((
               select thread_root.did <> all($3::text[]) from nagi.posts thread_root
               where thread_root.uri = p.reply_root_uri and thread_root.deleted_at is null
             ), false))
             and not (coalesce(p.tags, '{}'::text[]) && $4::text[])
             and p.uri <> all($5::text[])
             and (p.reply_root_uri is null or p.reply_root_uri <> all($5::text[]))
             and ${outsidePauses()}
           order by p.indexed_at, p.uri`,
    params: [
      w.botDid,
      [w.viewerDid, ...w.members],
      w.mutedActors,
      w.mutedTags,
      w.hiddenPosts,
      [w.viewerDid, w.botDid, ...w.members],
    ],
  };
}
