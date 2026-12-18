import {
  CARD_DEFS,
  withZenkatsuTrialCards,
  type ZenkatsuHolding,
} from "@bsky-affirmative-bot/shared-configs";

type Play = { volume: number; id: number; themeDate: string };

/**
 * ゼンカツで今日使える在庫。手札の一覧と提出の照合の両方がここを通る。
 *
 * - trial: おためし手札の期間中。持っていない vol.1 の N・R を1枚ずつ借りる。
 * - dev: 開発プレイでは図鑑の全札を借り、クールダウンも外す。
 *
 * どちらも実際の所持・ドロー記録には書き込まない。
 */
export function zenkatsuPlayInventory(
  holdings: ZenkatsuHolding[],
  plays: Play[],
  options: { dev: boolean; trial?: boolean },
): { holdings: ZenkatsuHolding[]; plays: Play[] } {
  const withTrial = options.trial ? withZenkatsuTrialCards(holdings) : holdings;
  if (!options.dev) return { holdings: withTrial, plays };
  const all = new Map(withTrial.map((card) => [`${card.volume}:${card.id}`, card]));
  for (const card of CARD_DEFS) {
    const key = `${card.volume}:${card.id}`;
    if (!all.has(key)) all.set(key, {
      volume: card.volume, id: card.id, rarity: card.rarity, stock: 1,
    });
  }
  return { holdings: [...all.values()], plays: [] };
}
