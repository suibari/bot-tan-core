import type { LocalizedText } from "@bsky-affirmative-bot/nagi-lexicon";
import { DID } from "../../util/pds.js";
import { blueskyNames } from "../../util/blueskyNames.js";
import { cleanText, type PdsAppDefinition } from "../define.js";

const ORIGIN = "https://dasenat.suibari.com";
const TEAM = "com.suibari.dasenat.team";
const POSITIONS = new Map<unknown, string>(
  Object.entries({
    C: "捕", "1B": "一", "2B": "二", "3B": "三", SS: "遊",
    LF: "左", CF: "中", RF: "右", DH: "指",
  }),
);
/** 「—」は一塁の「一」と見分けにくいので、言葉で示す。 */
const HIDDEN_NAME = { ja: "名前非表示", en: "Name hidden" };
const isDid = (value: unknown): value is string =>
  typeof value === "string" && DID.test(value);

/** チーム名と打線（打順・守備位置・名前）、先発投手。 */
export const dasenat: PdsAppDefinition = {
  id: "dasenat",
  name: { ja: "だせんあっと", en: "DasenAt" },
  description: {
    ja: "チーム名と打線",
    en: "Your team name and lineup",
  },
  look: "scoreboard",
  url: ORIGIN,
  source: "pds",
  async read({ actor, list, recent }) {
    const value = (await list(TEAM, 10)).find(({ uri }) =>
      uri.endsWith(`/${TEAM}/self`),
    )?.value;
    const usedAt = recent(value?.updatedAt);
    const team = cleanText(value?.name);
    const batters: any[] = Array.isArray(value?.batters) ? value.batters : [];
    if (
      !value ||
      !usedAt ||
      !team ||
      batters.length !== POSITIONS.size ||
      !batters.every((batter) => isDid(batter?.did) && POSITIONS.has(batter.pos)) ||
      new Set(batters.map(({ pos }) => pos)).size !== POSITIONS.size
    )
      return undefined;
    return {
      usedAt,
      content: async () => {
        const lineup: { did: string; label: LocalizedText }[] = batters.map(
          ({ did, pos }, index) => ({
            did,
            label: {
              ja: `${index + 1} ${POSITIONS.get(pos)}`,
              en: `${index + 1} ${pos}`,
            },
          }),
        );
        if (isDid(value.pitcher?.did))
          lineup.push({ did: value.pitcher.did, label: { ja: "投", en: "P" } });
        const names = await blueskyNames(lineup.map(({ did }) => did)).catch(
          () => undefined,
        );
        return {
          href: `${ORIGIN}/team/${actor.did}`,
          title: team,
          // 名前を1人も引けないときは、空欄の並ぶ打線を出さない。
          ...(names?.size
            ? {
                layout: "grid" as const,
                items: lineup.map(({ did, label }) => ({
                  label,
                  text: names.get(did) ?? HIDDEN_NAME,
                })),
              }
            : {}),
        };
      },
    };
  },
};
