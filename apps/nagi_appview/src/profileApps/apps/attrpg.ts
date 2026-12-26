import type { LocalizedText } from "@bsky-affirmative-bot/nagi-lexicon";
import { parseRecordUri } from "../../ingest/recordUri.js";
import { blobPath, cleanText, latest, type PdsAppDefinition } from "../define.js";

const ORIGIN = "https://attrpg.suibari.com";
const CHARACTER = "com.suibari.attrpg.character";
const RESULT = "com.suibari.attrpg.result";

const JOBS = new Map<unknown, LocalizedText>(
  Object.entries({
    detective: { ja: "探偵", en: "Detective" },
    police: { ja: "刑事", en: "Cop" },
    doctor: { ja: "医者", en: "Doctor" },
    engineer: { ja: "エンジニア", en: "Engineer" },
    medium: { ja: "霊能者", en: "Medium" },
    monk: { ja: "僧侶", en: "Monk" },
    streamer: { ja: "配信者", en: "Streamer" },
    athlete: { ja: "アスリート", en: "Athlete" },
    keeper: { ja: "飼育員", en: "Zookeeper" },
    kid: { ja: "小学生", en: "Kid" },
    highschooler: { ja: "高校生", en: "High Schooler" },
    idol: { ja: "アイドル", en: "Idol" },
  }),
);

/** 冒険の題（intro）は日本語だけなので、英語には入れない。 */
const resultText = (outcome: "clear" | "gameover", intro: string) => ({
  ja: `最近の冒険：${outcome === "clear" ? "生還" : "全滅"}${intro ? `「${intro}」` : ""}`,
  en: `Latest adventure: ${outcome === "clear" ? "Survived" : "Wiped out"}`,
});

/**
 * 公開キャラと、そのキャラがいた最近の冒険の結果。
 *
 * 非公開キャラは space にあって公開 PDS には出ないが、連れて行った冒険の結果は公開レコードとして
 * 残る。本人の公開キャラがいない結果は、非公開キャラで遊んだことが分かってしまうので使わない。
 */
export const attrpg: PdsAppDefinition = {
  id: "attrpg",
  name: { ja: "あっとTRPG", en: "AtTRPG" },
  description: {
    ja: "公開しているキャラと、最近の冒険の結果",
    en: "Your public character and the result of a recent adventure",
  },
  look: "quest",
  url: ORIGIN,
  source: "pds",
  async read({ actor, list, recent }) {
    const [characterRecords, resultRecords] = await Promise.all([
      list(CHARACTER, 100),
      list(RESULT, 50),
    ]);
    const characters = new Map(
      characterRecords.flatMap(({ uri, value }) => {
        const name = cleanText(value.name);
        const rkey = parseRecordUri(uri)?.rkey;
        if (!name || !rkey) return [];
        const usedAt = latest([recent(value.updatedAt), recent(value.createdAt)]);
        return [[uri, { name, rkey, value, usedAt }] as const];
      }),
    );
    const result = resultRecords
      .flatMap(({ value }) => {
        const usedAt = recent(value.createdAt);
        const outcome = value.result;
        if (!usedAt || (outcome !== "clear" && outcome !== "gameover")) return [];
        const members: any[] = Array.isArray(value[outcome]) ? value[outcome] : [];
        const uri = members.find((member) => characters.has(member?.uri))?.uri;
        return uri
          ? [{ usedAt, outcome, uri, intro: cleanText(value.intro) } as const]
          : [];
      })
      .sort((a, b) => b.usedAt.localeCompare(a.usedAt))[0];
    const newest = [...characters.values()].sort((a, b) =>
      (b.usedAt ?? "").localeCompare(a.usedAt ?? ""),
    )[0];
    const usedAt = latest([result?.usedAt, newest?.usedAt]);
    if (!usedAt) return undefined;
    const { name, rkey, value } = result ? characters.get(result.uri)! : newest;
    const job = JOBS.get(value.job);
    const avatar = blobPath(actor.did, value.avatar);
    return {
      usedAt,
      content: () => ({
        href: `${ORIGIN}/c/${actor.did}/${encodeURIComponent(rkey)}`,
        avatar: { name, ...(avatar ? { url: avatar } : {}) },
        title: name,
        ...(job ? { note: job } : {}),
        ...(result ? { caption: resultText(result.outcome, result.intro) } : {}),
      }),
    };
  },
};
