import { parseRecordUri } from "../../ingest/recordUri.js";
import { cleanText, latest, type PdsAppDefinition } from "../define.js";

const ORIGIN = "https://ankiat.suibari.com";
const DECK = "com.suibari.ankiat.deck";
const MAX_DECKS = 3;

/**
 * 本人が作ったデッキの名前と枚数。listed: false のデッキは、使っている証拠にもしない。
 * 回答履歴（reviewLog）と学習中のデッキ（subscription）は読まない。
 */
export const ankiat: PdsAppDefinition = {
  id: "ankiat",
  name: "AnkiAt",
  description: {
    ja: "作ったデッキの名前と枚数",
    en: "Names and sizes of decks you made",
  },
  look: "cards",
  url: ORIGIN,
  source: "pds",
  async read({ actor, list, recent }) {
    const decks = (await list(DECK, 100))
      .flatMap(({ uri, value }) => {
        const rkey = parseRecordUri(uri)?.rkey;
        const name = cleanText(value.name);
        const usedAt = latest([recent(value.updatedAt), recent(value.createdAt)]);
        const cards = value.cardCount;
        // listed は省略すると true。真偽値でない値は「出してよい」と読まない。
        return rkey &&
          name &&
          usedAt &&
          (value.listed === undefined || value.listed === true) &&
          Number.isSafeInteger(cards) &&
          cards > 0
          ? [{ rkey, name, usedAt, cards: cards as number }]
          : [];
      })
      .sort((a, b) => b.usedAt.localeCompare(a.usedAt))
      .slice(0, MAX_DECKS);
    if (!decks.length) return undefined;
    return {
      usedAt: decks[0].usedAt,
      content: () => ({
        items: decks.map(({ rkey, name, cards }) => ({
          text: name,
          note: { ja: `${cards}枚`, en: cards === 1 ? "1 card" : `${cards} cards` },
          href: `${ORIGIN}/deck/${actor.did}/${encodeURIComponent(rkey)}`,
        })),
      }),
    };
  },
};
