import type { Status } from "@bsky-affirmative-bot/shared-configs";

/**
 * 平日の二度寝（一度起きて着替えた後、学校で寝ている）の判定（#297）。
 *
 * 「二度寝」という Status は作らず、Sleep / WakeUp の付帯情報として持つ。時刻だけでは
 * 推定しない。その bot 日に Sleep → WakeUp を経た後の、最初の Sleep だけが候補になる。
 * 候補になった時点でフラグは使い切る。条件（平日・5時以上17時未満に開始）から外れても
 * 使い切るので、夕方のうたた寝や夜の就寝があとから二度寝に化けることはない。
 */
export type SchoolNapState = {
  /** この状態を数えている bot 日（4時始まり）。 */
  day?: string;
  /** その日、Sleep → WakeUp を経たか。 */
  woke: boolean;
  /** 起床後の最初の Sleep を使ったか。 */
  consumed: boolean;
  /** いま二度寝の最中、または二度寝から起きた直後（WakeUp）か。 */
  active: boolean;
};

/** 二度寝とみなす開始時刻（JST）。START 以上 END 未満。 */
const NAP_START_HOUR = 5;
const NAP_END_HOUR = 17;
/** 眠り続けてこの時刻を越えたら、家での就寝とみなす（おやすみポスト・パジャマの時間帯と同じ21時）。 */
const NIGHT_HOUR = 21;

export const emptySchoolNapState = (day?: string): SchoolNapState => ({
  day,
  woke: false,
  consumed: false,
  active: false,
});

/** DB の値を信用せず形を整える。壊れていたら「まだ起きていない」から数え直す（パジャマに倒れる）。 */
export function normalizeSchoolNapState(raw: unknown): SchoolNapState {
  if (!raw || typeof raw !== "object") return emptySchoolNapState();
  const value = raw as Record<string, unknown>;
  return {
    day: typeof value.day === "string" ? value.day : undefined,
    woke: value.woke === true,
    consumed: value.consumed === true,
    active: value.active === true,
  };
}

/** step で Status が決まった直後に1回だけ呼ぶ。時刻の材料は stepClock の値を渡す。 */
export function advanceSchoolNap(
  previous: SchoolNapState,
  step: { statusPrev: Status; status: Status; hour: number; isDayOff: boolean; today: string },
): SchoolNapState {
  const state = previous.day === step.today ? { ...previous } : emptySchoolNapState(step.today);
  const { statusPrev, status, hour } = step;

  if (status === "Sleep") {
    if (statusPrev !== "Sleep") {
      state.active =
        state.woke && !state.consumed && !step.isDayOff && hour >= NAP_START_HOUR && hour < NAP_END_HOUR;
      if (state.woke) state.consumed = true;
    }
  } else if (status === "WakeUp") {
    if (statusPrev === "Sleep") state.woke = true;
  } else {
    state.active = false;
  }
  if (hour >= NIGHT_HOUR) state.active = false;
  return state;
}
