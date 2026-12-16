import { cleanText, type PdsAppDefinition } from "../define.js";

const ORIGIN = "https://meyasuat.suibari.com";
const ANSWER = "com.suibari.meyasuat.answer";
const CONFIG = "com.suibari.meyasuat.config";
const QUESTION = "com.suibari.meyasuat.question";
const ANSWER_CANDIDATES = 5;

const messageIdOf = (url: unknown): string | undefined => {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const { origin, pathname } = new URL(url);
  return origin === ORIGIN
    ? /^\/u\/[^/]+\/m\/([0-9a-fA-F-]{36})$/.exec(pathname)?.[1]
    : undefined;
};

/**
 * 公開済みの最新の回答。
 *
 * 読むのは箱の持ち主の answer だけ。未回答の question は、公開 PDS に残っていても使わない。
 * 記名の質問は、めやすあっとの表示と同じく元の質問を確かめ、取り下げられた・回答後に書き換えられた・
 * 確かめられないものは飛ばす。subject と questionRef は質問した人を指すので、返す値に含めない。
 */
export const meyasuat: PdsAppDefinition = {
  id: "meyasuat",
  name: { ja: "めやすあっと", en: "MeyasuAt" },
  description: {
    ja: "公開した最新の回答とその質問、質問箱へのリンク",
    en: "Your latest public answer with its question, and a link to your question box",
  },
  look: "letter",
  url: ORIGIN,
  source: "pds",
  async read({ actor, has, list, get, recent }) {
    // config が無いのは箱を閉じた人。質問箱へのリンクが行き止まりになるので出さない。
    if (!has(CONFIG)) return undefined;
    const candidates = (await list(ANSWER, 20))
      .flatMap(({ value }) => {
        const usedAt = recent(value.createdAt);
        const messageId = messageIdOf(value.url);
        return usedAt && messageId ? [{ value, usedAt, messageId }] : [];
      })
      .sort((a, b) => b.usedAt.localeCompare(a.usedAt))
      .slice(0, ANSWER_CANDIDATES);
    const questions = await Promise.all(
      candidates.map(async ({ value }) => {
        if (value.questionRef === undefined) return cleanText(value.question);
        const live = await get(value.questionRef?.uri, [QUESTION]).catch(
          () => undefined,
        );
        return live && live.cid === value.questionRef.cid
          ? cleanText(live.value.text)
          : "";
      }),
    );
    for (const [index, { value, usedAt, messageId }] of candidates.entries()) {
      const question = questions[index];
      const answer = cleanText(value.answer);
      if (!question || !answer) continue;
      const box = `${ORIGIN}/u/${encodeURIComponent(actor.handle)}`;
      return {
        usedAt,
        content: () => ({
          href: `${box}/m/${messageId}`,
          lead: { label: { ja: "質問", en: "Question" }, text: question },
          body: { label: { ja: "回答", en: "Answer" }, text: answer },
          link: { text: { ja: "質問箱を開く", en: "Open question box" }, url: box },
        }),
      };
    }
    return undefined;
  },
};
