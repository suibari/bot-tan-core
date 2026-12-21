/**
 * 絵文字の解説に足す材料（nagi_client #480）：意味の近い絵文字・同じシリーズの絵文字・使われ方。
 * AppView が DB から集め、書く段にだけ渡す。どれも手がかりで、元ネタの根拠には数えない。
 * 投稿の本文は入れない。件数と長さはここでも抑える（呼び出し側の取りすぎがプロンプトに届かないように）。
 */

export const EMOJI_CONTEXT_LIMITS = { neighbors: 8, series: 12, note: 30, name: 40 } as const;

export type EmojiContext = {
  /** 意味検索で近い絵文字。note は画像の文字や絵柄の読み取り。 */
  neighbors?: readonly { name: string; note?: string }[];
  /** 同じ接頭辞・同じキャラの絵文字の名前。 */
  series?: readonly string[];
  /** リアクションに使われた回数と人数。数字のままモデルに渡さない（usageLevel）。 */
  usage?: { uses: number; users: number };
};

const clip = (value: string, max: number) => [...value.replace(/\s+/g, " ").trim()].slice(0, max).join("");
const label = (name: string) => clip(name.replace(/^:|:$/g, ""), EMOJI_CONTEXT_LIMITS.name);

/** 使われ方の段階。人数が少なければ、回数が多くても「よく」とは言わない（1人が何度も使っただけ）。 */
export function usageLevel({ uses, users }: { uses: number; users: number }): string {
  if (uses <= 0) return "まだほとんど使われていない";
  if (users >= 10 && uses >= 100) return "とてもよく使われている";
  if (users >= 5 && uses >= 20) return "よく使われている";
  return "ときどき使われている";
}

export function contextLines(context: EmojiContext | undefined): string[] {
  if (!context) return [];
  const lines: string[] = [];
  const neighbors = (context.neighbors ?? []).slice(0, EMOJI_CONTEXT_LIMITS.neighbors);
  if (neighbors.length)
    lines.push(
      `意味の近い絵文字（参考。同じ意味とは限らない。読み違いを含む）: ${neighbors
        .map(({ name, note }) => {
          const text = clip(note ?? "", EMOJI_CONTEXT_LIMITS.note);
          return text ? `${label(name)}（${text}）` : label(name);
        })
        .join("、")}`,
    );
  const series = (context.series ?? []).slice(0, EMOJI_CONTEXT_LIMITS.series);
  if (series.length) lines.push(`同じシリーズの絵文字: ${series.map(label).join("、")}`);
  if (context.usage)
    lines.push(`Nagiでの使われ方（補助。意味をここから決めない。どの欄にも書かない）: ${usageLevel(context.usage)}`);
  return lines;
}
