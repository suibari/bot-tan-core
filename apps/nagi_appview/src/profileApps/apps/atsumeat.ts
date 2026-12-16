import { latest, type PdsAppDefinition } from "../define.js";

const STICKER = "com.suibari.atsumeat.sticker";
const TRANSACTION = "com.suibari.atsumeat.transaction";

/**
 * 名前とアイコンだけを出す。シールは他の人の絵が多く、本人の帳もログインしないと開けないため、
 * 中身は返さない。
 */
export const atsumeat: PdsAppDefinition = {
  id: "atsumeat",
  name: { ja: "あつめあっと", en: "AtsumeAt" },
  description: {
    ja: "アプリの名前だけ（シールは表示しません）",
    en: "The app name only (stickers are not shown)",
  },
  look: "stickers",
  url: "https://atsumeat.suibari.com",
  source: "pds",
  async read({ list, recent }) {
    const [stickers, transactions] = await Promise.all([
      list(STICKER, 100),
      list(TRANSACTION, 100),
    ]);
    const usedAt = latest([
      ...stickers.map(({ value }) => recent(value.obtainedAt)),
      ...transactions.map(({ value }) => recent(value.createdAt)),
    ]);
    return usedAt ? { usedAt } : undefined;
  },
};
