import {
  db,
  followers,
  nagiActors,
  nagiCardCommentJobs,
  nagiCardDraws,
  nagiGuestCardDraws,
  nagiCardInstances,
  nagiAgeAssurance,
  nagiProfiles,
  RECEIVED_FROM_ANONYMOUS,
} from "@bsky-affirmative-bot/database";
import {
  anniversaryCardNumber,
  autoDonateCount,
  buildAnniversaryCardDef,
  CARD_DEFS,
  CARD_VOLUME_ANNIVERSARY,
  cardDrawDate,
  cardKey,
  isAnniversaryCard,
  nextCardDrawAt,
  parseAnniversaryCardNumber,
  resolveCardDef,
  resolveTodayAnniversaries,
  rollCard,
  SLOT_USER_ANNIVERSARY,
  type CardDefinition,
  type TodayAnniversary,
} from "@bsky-affirmative-bot/shared-configs";
import type {
  CardCollectionView,
  CardGachaSource,
  CardDrawStatus,
  CardReceivedFrom,
  CardView,
  DrawCardResult,
  GuestCardDrawResult,
  PendingAnniversary,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { config } from "../config.js";
import { ApiError } from "../middleware/errors.js";
import { jstCalendarDate } from "../services/ageAssurance.js";
import { addBalance, clearWant, placeOnBoard } from "./boardLedger.js";
import { listUnmirroredDraws } from "./cardNews.js";

/**
 * 全肯定カード。カード定義そのもの（名前/フレーバー/ATK）は shared-configs の JSON が真実源で、
 * DB が持つのは「誰がどの1枚を持っているか」だけ。だから定義側の文言を直せば全ユーザーに即反映される。
 *
 * 抽選は必ずここ（サーバ側）で行う。クライアントに引かせると当然ながら AAR を自称できてしまう。
 */

export type InstanceRow = {
  id: string;
  cardVolume: number;
  cardNumber: number;
  commentJa: string | null;
  commentEn: string | null;
  duplicateCount: number;
  /** 累計枚数。本人向けの応答にだけ載せる（13.11）。 */
  drawnTotal?: number;
  acquiredAt: Date;
  firstOwnerDid: string;
  anniversaryLabel: string | null;
  receivedFromDid: string | null;
};

/**
 * 定義 + 所持情報の合成。未所持でも定義部分は返す（コレクションの空き枠を描くため）。
 * カード定義はリポジトリに入っている静的データで秘密ではないので、伏せるのは UI の演出だけ。
 * export しているのはテストから直接叩くため。
 *
 * 累計枚数は self のときだけ載せる。他人の図鑑・ニュース・ゼンカツで比べられないようにするため。
 */
export const cardView = (
  def: CardDefinition & { anniversary?: boolean; year?: number },
  row?: InstanceRow,
  receivedFrom?: CardReceivedFrom,
  options: { self?: boolean } = {},
): CardView => ({
  ...def,
  owned: !!row,
  ...(row
    ? {
        instanceId: row.id,
        ...(row.commentJa ? { commentJa: row.commentJa } : {}),
        ...(row.commentEn ? { commentEn: row.commentEn } : {}),
        duplicateCount: row.duplicateCount,
        ...(options.self && row.drawnTotal !== undefined
          ? { drawnTotal: row.drawnTotal }
          : {}),
        acquiredAt: row.acquiredAt.toISOString(),
        firstOwnerDid: row.firstOwnerDid,
        ...(receivedFrom ? { receivedFrom } : {}),
      }
    : {}),
});

export const INSTANCE_COLUMNS = {
  id: nagiCardInstances.id,
  cardVolume: nagiCardInstances.cardVolume,
  cardNumber: nagiCardInstances.cardNumber,
  commentJa: nagiCardInstances.commentJa,
  commentEn: nagiCardInstances.commentEn,
  duplicateCount: nagiCardInstances.duplicateCount,
  drawnTotal: nagiCardInstances.drawnTotal,
  acquiredAt: nagiCardInstances.acquiredAt,
  firstOwnerDid: nagiCardInstances.firstOwnerDid,
  anniversaryLabel: nagiCardInstances.anniversaryLabel,
  receivedFromDid: nagiCardInstances.receivedFromDid,
} as const;

/** received_from_did を「〜からもらった」の表示に起こす。 */
export async function loadReceivedFrom(
  dids: (string | null | undefined)[],
): Promise<Map<string, CardReceivedFrom>> {
  const map = new Map<string, CardReceivedFrom>();
  const users: string[] = [];
  for (const did of new Set(dids)) {
    if (!did) continue;
    if (did === config.botDid) map.set(did, { kind: "bot" });
    else if (did === RECEIVED_FROM_ANONYMOUS)
      map.set(did, { kind: "anonymous" });
    else users.push(did);
  }
  if (!users.length) return map;
  const rows = await db
    .select({
      did: nagiActors.did,
      handle: nagiActors.handle,
      displayName: nagiProfiles.displayName,
    })
    .from(nagiActors)
    .leftJoin(nagiProfiles, eq(nagiProfiles.did, nagiActors.did))
    .where(inArray(nagiActors.did, users));
  const byDid = new Map(rows.map((r) => [r.did, r]));
  for (const did of users) {
    const row = byDid.get(did);
    map.set(did, {
      kind: "user",
      did,
      handle: row?.handle ?? did,
      ...(row?.displayName ? { displayName: row.displayName } : {}),
    });
  }
  return map;
}


type OwnedCards = {
  /** 図鑑（通常段）の所持。コンプ率はこちらだけで数える。 */
  regular: Map<string, InstanceRow>;
  /** 記念日カード（volume 0）。取得の古い順。 */
  anniversary: InstanceRow[];
};

async function loadInstances(did: string): Promise<OwnedCards> {
  const rows = await db
    .select(INSTANCE_COLUMNS)
    .from(nagiCardInstances)
    .where(eq(nagiCardInstances.ownerDid, did));
  // 記念日カードは図鑑の枠を持たない別枠なので、ここで分けておく。混ぜると ownedCount が
  // 汚れてコンプ率が動いてしまう（記念日はコンプ率に数えない、が仕様）。
  const regular = new Map<string, InstanceRow>();
  const anniversary: InstanceRow[] = [];
  for (const row of rows) {
    if (isAnniversaryCard(row.cardVolume)) anniversary.push(row);
    else
      regular.set(cardKey({ volume: row.cardVolume, id: row.cardNumber }), row);
  }
  anniversary.sort((a, b) => a.acquiredAt.getTime() - b.acquiredAt.getTime());
  return { regular, anniversary };
}

/**
 * 所持している記念日カードを CardView に起こす。定義が引けない行（将来の削除など）は落とす。
 * 年表（queries/chronicle.ts）も同じ変換を要るので export している。**向こうで組み直さないこと** —
 * slot/year の解釈が2か所に分かれると、記念日を増やしたときに片方だけ古い名前を出す。
 */
export function anniversaryViews(rows: InstanceRow[]): CardView[] {
  const views: CardView[] = [];
  for (const row of rows) {
    const { year, slot } = parseAnniversaryCardNumber(row.cardNumber);
    const def = buildAnniversaryCardDef(
      slot,
      year,
      row.anniversaryLabel ?? undefined,
    );
    if (def) views.push(cardView(def, row));
  }
  return views;
}

/**
 * 本日その人に配るべき記念日。ユーザー記念日は Bluesky 側と同じ followers の1行を見る
 * （Nagi とお部屋と Bluesky で同じ記念日を共有する）。
 */
async function loadTodayAnniversaries(
  did: string,
  now: Date,
): Promise<TodayAnniversary[]> {
  const [[follower], [profile], [ageAssurance]] = await Promise.all([
    db
      .select({
        name: followers.user_anniv_name,
        date: followers.user_anniv_date,
        isAnniv: followers.is_anniv,
      })
      .from(followers)
      .where(eq(followers.did, did))
      .limit(1),
    db
      .select({ createdAt: nagiProfiles.createdAt })
      .from(nagiProfiles)
      .where(eq(nagiProfiles.did, did))
      .limit(1),
    db
      .select({ birthDate: nagiAgeAssurance.birthDate })
      .from(nagiAgeAssurance)
      .where(eq(nagiAgeAssurance.did, did))
      .limit(1),
  ]);
  return resolveTodayAnniversaries(cardDrawDate(now), {
    userAnnivName: follower?.name,
    userAnnivDate: follower?.date,
    isAnnivEnabled: follower?.isAnniv !== 0,
    birthDate: ageAssurance?.birthDate,
    birthdayDateKey: jstCalendarDate(now),
    nagiCreatedAt: profile?.createdAt,
  });
}

const pendingView = (a: TodayAnniversary): PendingAnniversary => ({
  slot: a.slot,
  nameJa: a.nameJa,
  nameEn: a.nameEn,
  art: a.art,
});

type TodayDraw = {
  source: CardGachaSource;
  cardVolume: number;
  cardNumber: number;
};

/** 本日ぶんの通常枠・リアクション枠。 */
async function loadTodayDraws(did: string, now: Date): Promise<TodayDraw[]> {
  return db
    .select({
      source: nagiCardDraws.drawSource,
      cardVolume: nagiCardDraws.cardVolume,
      cardNumber: nagiCardDraws.cardNumber,
    })
    .from(nagiCardDraws)
    .where(
      and(
        eq(nagiCardDraws.did, did),
        eq(nagiCardDraws.drawDate, cardDrawDate(now)),
      ),
    );
}

export function drawStatusOf(today: TodayDraw[], now: Date): CardDrawStatus {
  // 廃止したリアクション枠で今日引いた行があっても、通常枠の判定には数えない。
  const myNagi = today.find((draw) => draw.source === "my_nagi");
  return {
    canDraw: !myNagi,
    nextDrawAt: nextCardDrawAt(now).toISOString(),
    ...(myNagi
      ? {
          todayCardVolume: myNagi.cardVolume,
          todayCardId: myNagi.cardNumber,
        }
      : {}),
    myNagi: {
      canDraw: !myNagi,
      ...(myNagi
        ? { cardVolume: myNagi.cardVolume, cardId: myNagi.cardNumber }
        : {}),
    },
  };
}

const guestTokenHash = (token: string) =>
  createHash("sha256").update(token, "utf8").digest("hex");

function parseGuestToken(value: unknown, field = "deviceToken"): string {
  if (typeof value !== "string" || value.length < 32 || value.length > 128)
    throw new ApiError(400, "invalid_request", `Invalid ${field}`);
  return value;
}

/**
 * DID の無い端末にも、通常枠と同じ定義・確率・JST 4:00 境界で1枚返す。
 * 同じ端末秘密と同じ日付の insert は一意索引へ収束するため、再送や二重押しでも同じカードになる。
 */
export async function drawGuestCard(input: unknown): Promise<GuestCardDrawResult> {
  const deviceToken = parseGuestToken(
    (input as { deviceToken?: unknown } | undefined)?.deviceToken,
  );
  const now = new Date();
  const drawDate = cardDrawDate(now);
  const expiresAt = nextCardDrawAt(now);
  const tokenHash = guestTokenHash(deviceToken);

  await db.delete(nagiGuestCardDraws).where(lt(nagiGuestCardDraws.expiresAt, now));
  const rolled = rollCard();
  const [created] = await db
    .insert(nagiGuestCardDraws)
    .values({
      deviceTokenHash: tokenHash,
      drawDate,
      cardVolume: rolled.volume,
      cardNumber: rolled.id,
      expiresAt,
    })
    .onConflictDoNothing()
    .returning({ id: nagiGuestCardDraws.id });
  const [row] = await db
    .select({
      cardVolume: nagiGuestCardDraws.cardVolume,
      cardNumber: nagiGuestCardDraws.cardNumber,
      expiresAt: nagiGuestCardDraws.expiresAt,
    })
    .from(nagiGuestCardDraws)
    .where(
      and(
        eq(nagiGuestCardDraws.deviceTokenHash, tokenHash),
        eq(nagiGuestCardDraws.drawDate, drawDate),
        gt(nagiGuestCardDraws.expiresAt, now),
      ),
    )
    .limit(1);
  if (!row) throw new ApiError(409, "conflict", "Guest draw is being processed");
  const def = resolveCardDef(row.cardVolume, row.cardNumber);
  if (!def) throw new ApiError(500, "internal_error", "Unknown guest card");
  return {
    card: cardView(def),
    source: "my_nagi",
    alreadyDrawn: !created,
    isNew: true,
    commentPending: false,
    // ゲストは DID を持たないので PDS へ控えは書けないが、型を揃えるため日付は返す。
    drawDate,
    drawStatus: drawStatusOf(
      [
        {
          source: "my_nagi",
          cardVolume: row.cardVolume,
          cardNumber: row.cardNumber,
        },
      ],
      now,
    ),
    expiresAt: row.expiresAt.toISOString(),
  };
}

/**
 * 指定ユーザーのコレクション。未所持のカードも定義だけ返す（何が埋まっていないかを見せたい）。
 * 所持状況は公開情報なので誰から見ても同じ内容を返すが、drawStatus は本人にしか付けない。
 */
export async function getCards(
  actor: string,
  viewerDid?: string,
): Promise<CardCollectionView> {
  if (!/^did:(plc|web):/.test(actor))
    throw new ApiError(400, "invalid_request", "actor must be a DID");

  const now = new Date();
  const isSelf = !!viewerDid && viewerDid === actor;
  const [owned, todayDraws, today, unmirrored] = await Promise.all([
    loadInstances(actor),
    isSelf ? loadTodayDraws(actor, now) : Promise.resolve([]),
    isSelf ? loadTodayAnniversaries(actor, now) : Promise.resolve([]),
    // 本人にだけ、直近で控えを書き損ねたドローを返す（履歴の埋め戻しはしない）。
    isSelf ? listUnmirroredDraws(actor, cardDrawDate(now)) : Promise.resolve([]),
  ]);

  const receivedFrom = await loadReceivedFrom(
    [...owned.regular.values()].map((row) => row.receivedFromDid),
  );
  // 並びは CARD_DEFS の順（= 図鑑の順）。所持状況で並べ替えないこと。
  const cards = CARD_DEFS.map((def) => {
    const row = owned.regular.get(cardKey(def));
    return cardView(
      def,
      row,
      row?.receivedFromDid ? receivedFrom.get(row.receivedFromDid) : undefined,
      { self: isSelf },
    );
  });
  const anniversaryCards = anniversaryViews(owned.anniversary);
  // 「まだ受け取っていない」の判定は所持カードの差集合で出す。card_draws を使わないので、
  // これがそのまま自動モーダルを出すかどうかの根拠になる。
  const held = new Set(owned.anniversary.map((r) => r.cardNumber));
  const pending = today.filter(
    (a) => !held.has(anniversaryCardNumber(a.year, a.slot)),
  );

  return {
    cards,
    // 記念日カードは図鑑の枠外なので ownedCount / totalCount には数えない（コンプ率を動かさない）。
    ownedCount: owned.regular.size,
    totalCount: CARD_DEFS.length,
    ...(isSelf
      ? {
          drawStatus: drawStatusOf(todayDraws, now),
        }
      : {}),
    ...(anniversaryCards.length ? { anniversaryCards } : {}),
    ...(isSelf ? { pendingAnniversary: pending.map(pendingView) } : {}),
    ...(isSelf && unmirrored.length
      ? { unmirroredDraws: unmirrored as CardCollectionView["unmirroredDraws"] }
      : {}),
  };
}

/**
 * 本日ぶんの記念日カードを受け取る。ガチャではないので抽選もしないし、1日1回の枠も消費しない。
 *
 * 「同じ記念日は1年に1枚」は card_instances の一意索引 (owner_did, card_volume, card_number)
 * だけで担保する。card_number に西暦が入っているので、日次ロック（card_draws）は要らない。
 * 同時押しでも onConflictDoNothing で片方に収束し、二重に配られることはない。
 *
 * 同じ日に複数の記念日が重なる（例: ハロウィン + ユーザー記念日）ことがあるので、
 * 未受領ぶんはまとめて配って cards に全部返す。
 */
export async function claimAnniversaryCards(
  viewerDid: string,
): Promise<DrawCardResult> {
  const now = new Date();
  const today = await loadTodayAnniversaries(viewerDid, now);
  if (!today.length)
    throw new ApiError(400, "invalid_request", "Today is not an anniversary");

  const claimed = await db.transaction(async (tx) => {
    const rows: InstanceRow[] = [];
    for (const anniversary of today) {
      const [instance] = await tx
        .insert(nagiCardInstances)
        .values({
          cardVolume: CARD_VOLUME_ANNIVERSARY,
          cardNumber: anniversaryCardNumber(anniversary.year, anniversary.slot),
          ownerDid: viewerDid,
          firstOwnerDid: viewerDid,
          // ユーザー記念日だけ、受け取った時点の名前を焼き付ける（あとで改名されても変わらない）。
          anniversaryLabel:
            anniversary.slot === SLOT_USER_ANNIVERSARY
              ? (anniversary.label ?? null)
              : null,
        })
        // 記念日カードに重複という概念は無いので、既に持っていれば何もしない
        // （duplicate_count を上げないし、コメントも作り直さない）。
        .onConflictDoNothing()
        .returning(INSTANCE_COLUMNS);
      if (!instance) continue;
      rows.push(instance);
      await tx
        .insert(nagiCardCommentJobs)
        .values({ instanceId: instance.id })
        .onConflictDoNothing();
    }
    return rows;
  });

  const [owned, todayDraws] = await Promise.all([
    loadInstances(viewerDid),
    loadTodayDraws(viewerDid, now),
  ]);
  const drawStatus = drawStatusOf(todayDraws, now);

  // 全部受け取り済みだった場合は、エラーにせず本日ぶんの記念日カードをそのまま返す
  // （通常枠と同じ冪等方針。リロードしても「今日の1枚」が見えるほうが UI が素直）。
  const numbers = new Set(
    (claimed.length ? claimed : []).map((r) => r.cardNumber),
  );
  const todayNumbers = new Set(
    today.map((a) => anniversaryCardNumber(a.year, a.slot)),
  );
  const rows = claimed.length
    ? owned.anniversary.filter((r) => numbers.has(r.cardNumber))
    : owned.anniversary.filter((r) => todayNumbers.has(r.cardNumber));
  const cards = anniversaryViews(rows);
  if (!cards.length)
    throw new ApiError(500, "internal_error", "Anniversary card is missing");

  return {
    card: cards[0],
    cards,
    source: "anniversary",
    alreadyDrawn: !claimed.length,
    isNew: !!claimed.length,
    commentPending: cards.some((c) => !c.commentJa),
    drawStatus,
    drawDate: cardDrawDate(now),
  };
}

/**
 * 通常枠を1日1回引く。リアクション枠は廃止した（draw_source の "reaction" は過去の行にだけ残る）。
 *
 * 「今日引いたか」の判定はアプリ側の事前チェックではなく、card_draws の主キー
 * (did, draw_date, draw_source) の一意索引への衝突で行う。同時押しや二重送信でも1回に収束するため。
 * 既に引いていた場合はエラーにせず、その日のカードをそのまま返す（updateSeen / setMute と
 * 同じ冪等方針。リロードしても「今日のカード」が見えるほうが UI が素直になる）。
 */
export async function drawCard(
  viewerDid: string,
  guestToken?: string,
): Promise<DrawCardResult> {
  const source: CardGachaSource = "my_nagi";
  const now = new Date();
  const drawDate = cardDrawDate(now);
  const normalizedGuestToken =
    guestToken === undefined ? undefined : parseGuestToken(guestToken, "guestToken");

  const result = await db.transaction(async (tx) => {
    let rolled = rollCard();
    let guestDrawId: string | undefined;
    if (normalizedGuestToken) {
      const [guest] = await tx
        .select({
          id: nagiGuestCardDraws.id,
          cardVolume: nagiGuestCardDraws.cardVolume,
          cardNumber: nagiGuestCardDraws.cardNumber,
        })
        .from(nagiGuestCardDraws)
        .where(
          and(
            eq(nagiGuestCardDraws.deviceTokenHash, guestTokenHash(normalizedGuestToken)),
            eq(nagiGuestCardDraws.drawDate, drawDate),
            gt(nagiGuestCardDraws.expiresAt, now),
            isNull(nagiGuestCardDraws.claimedByDid),
          ),
        )
        .limit(1)
        .for("update");
      if (!guest)
        throw new ApiError(404, "not_found", "Guest card has expired or was claimed");
      const def = resolveCardDef(guest.cardVolume, guest.cardNumber);
      if (!def) throw new ApiError(500, "internal_error", "Unknown guest card");
      rolled = def;
      guestDrawId = guest.id;
    }

    // 1) まず日次ロックを取りに行く。ON CONFLICT DO NOTHING なので同時押しでも例外にならず、
    //    行が返らなかった側が「既に引いていた」経路へ落ちる。事前 SELECT で判定すると
    //    二重送信で両方が通過してしまうため、必ず insert の衝突で判定すること。
    const [won] = await tx
      .insert(nagiCardDraws)
      .values({
        did: viewerDid,
        drawDate,
        drawSource: source,
        triggerUri: null,
        cardVolume: rolled.volume,
        cardNumber: rolled.id,
      })
      .onConflictDoNothing()
      .returning({ cardNumber: nagiCardDraws.cardNumber });

    if (!won) {
      const [existing] = await tx
        .select({
          cardVolume: nagiCardDraws.cardVolume,
          cardNumber: nagiCardDraws.cardNumber,
        })
        .from(nagiCardDraws)
        .where(
          and(
            eq(nagiCardDraws.did, viewerDid),
            eq(nagiCardDraws.drawDate, drawDate),
            eq(nagiCardDraws.drawSource, source),
          ),
        )
        .limit(1);
      if (!existing)
        throw new ApiError(409, "conflict", "Draw is being processed");
      // ゲストカードは通常枠そのもの。アカウント側で同日の通常枠を既に引いていたら、
      // カードの種類にかかわらずゲスト分は破棄扱いにし、既存カードだけを返す。
      // ここで2枚目を所持化しないことで、サインアウトを使った追加取得を防ぐ。
      if (guestDrawId)
        await tx
          .update(nagiGuestCardDraws)
          .set({ claimedByDid: viewerDid, claimedAt: now })
          .where(eq(nagiGuestCardDraws.id, guestDrawId));
      return {
        card: { volume: existing.cardVolume, id: existing.cardNumber },
        source,
        alreadyDrawn: true,
        isNew: false,
      };
    }

    // 2) ロックを取れた側だけがコレクションを更新する。
    //    同種の引き直しは行を増やさず duplicate_count を上げ、コメントは一旦クリアして
    //    生成し直させる（「同種カードを引いた場合、コメントは上書き」の仕様）。
    const [instance] = await tx
      .insert(nagiCardInstances)
      .values({
        cardVolume: rolled.volume,
        cardNumber: rolled.id,
        ownerDid: viewerDid,
        firstOwnerDid: viewerDid,
        drawnTotal: 1,
      })
      .onConflictDoUpdate({
        target: [
          nagiCardInstances.ownerDid,
          nagiCardInstances.cardVolume,
          nagiCardInstances.cardNumber,
        ],
        set: {
          duplicateCount: sql`${nagiCardInstances.duplicateCount} + 1`,
          // 置いても減らさない累計（13.11）。
          drawnTotal: sql`${nagiCardInstances.drawnTotal} + 1`,
          acquiredAt: new Date(),
          commentJa: null,
          commentEn: null,
          commentModel: null,
          commentPromptVersion: null,
        },
      })
      .returning({
        id: nagiCardInstances.id,
        duplicateCount: nagiCardInstances.duplicateCount,
      });

    // 3) ドロー履歴に実体を紐づける（1 の時点では instance がまだ無いので後埋め）。
    await tx
      .update(nagiCardDraws)
      .set({ instanceId: instance.id })
      .where(
        and(
          eq(nagiCardDraws.did, viewerDid),
          eq(nagiCardDraws.drawDate, drawDate),
          eq(nagiCardDraws.drawSource, source),
        ),
      );

    // 4) コメント生成は Gemini 呼び出しなので同期では待たない。nagi_bot_server の
    // NagiCardCommentWorker が拾う（自動分析と同じ「enqueue は AppView / worker は bot」構成）。
    await tx
      .insert(nagiCardCommentJobs)
      .values({ instanceId: instance.id })
      .onConflictDoUpdate({
        target: nagiCardCommentJobs.instanceId,
        set: {
          state: "pending",
          attempts: 0,
          leaseExpiresAt: null,
          nextAttemptAt: new Date(),
          lastError: null,
          updatedAt: new Date(),
        },
      });

    if (guestDrawId)
      await tx
        .update(nagiGuestCardDraws)
        .set({ claimedByDid: viewerDid, claimedAt: now })
        .where(eq(nagiGuestCardDraws.id, guestDrawId));

    // 5) 手に入れたのでほしい宣言を消し、ローテーションの3枚を超えたら引いた1枚をボードへ置く（13.11）。
    //    instance の行は上の upsert で押さえているので、同時の手動の置き方と二重に減らさない。
    await clearWant(tx, viewerDid, rolled);
    let autoDonated: DrawCardResult["autoDonated"];
    const auto = autoDonateCount(instance.duplicateCount);
    if (auto > 0) {
      const placed = await placeOnBoard(tx, viewerDid, rolled, auto);
      autoDonated = {
        zenny: placed.zenny,
        balance: await addBalance(tx, viewerDid, placed.zenny),
      };
    }

    return {
      card: { volume: rolled.volume, id: rolled.id },
      source,
      alreadyDrawn: false,
      isNew: instance.duplicateCount === 1,
      ...(autoDonated ? { autoDonated } : {}),
    };
  });

  const [owned, todayDraws] = await Promise.all([
    loadInstances(viewerDid),
    loadTodayDraws(viewerDid, now),
  ]);
  const def = resolveCardDef(result.card.volume, result.card.id);
  if (!def)
    // 定義から消えた番号が draws に残っているケース。番号は変更禁止なので通常起きない。
    throw new ApiError(
      500,
      "internal_error",
      `unknown card v${result.card.volume}-${result.card.id}`,
    );
  const row = owned.regular.get(cardKey(result.card));

  return {
    card: cardView(def, row, undefined, { self: true }),
    source: result.source,
    alreadyDrawn: result.alreadyDrawn,
    isNew: result.isNew,
    ...("autoDonated" in result && result.autoDonated
      ? { autoDonated: result.autoDonated }
      : {}),
    commentPending: !row?.commentJa,
    drawStatus: drawStatusOf(todayDraws, now),
    // クライアントが PDS へ控えを書くときの rkey を組み立てるのに要る。
    // 日付境界（JST 4:00）の計算をクライアントへ持ち出さないため、サーバが返す。
    drawDate: cardDrawDate(now),
  };
}
