/**
 * 絵文字の解説（nagi_client #480）を、本物のローカル Ollama で数件だけ書いて確かめる。
 *
 *   pnpm --filter nagi-appview exec tsx --env-file=../../.env scripts/sampleEmojiExplanations.ts \
 *     --appview https://nagi-api.suibari.com --out /tmp/emoji-explain.json zannen kaisan ...
 *
 * 公開の searchEmojis（判定 allow の絵文字だけを返す）から名前で引き、ワーカーと同じ順に
 * 読み取り（captionEmoji）→ 解説（explainEmoji）を回す。DB には書かない。
 * 共有の Ollama なので1件ずつ直列にし、呼び出しの間を空ける（--gap-ms、既定 4000）。
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { captionEmoji } from "@bsky-affirmative-bot/bot-brain/emoji-caption";
import { explainEmoji } from "@bsky-affirmative-bot/bot-brain/emoji-explain";
import { formatEmojiSearchText } from "../src/services/emojiSearchText.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    appview: { type: "string", default: "https://nagi-api.suibari.com" },
    out: { type: "string" },
    "gap-ms": { type: "string", default: "4000" },
  },
});
const gapMs = Number(values["gap-ms"]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type EmojiView = { uri: string; name: string; alt?: string; url: string; mediaType: string };

async function findEmoji(name: string): Promise<EmojiView | undefined> {
  const url = new URL("/xrpc/com.suibari.nagi.searchEmojis", values.appview);
  url.searchParams.set("q", name);
  url.searchParams.set("limit", "20");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`searchEmojis HTTP ${response.status}`);
  const { emojis } = (await response.json()) as { emojis: EmojiView[] };
  return emojis.find((emoji) => emoji.name === `:${name}:`);
}

async function loadImage(emoji: EmojiView) {
  if (!emoji.mediaType.startsWith("image/")) return undefined;
  const response = await fetch(new URL(emoji.url, values.appview));
  if (!response.ok) return undefined;
  return { buffer: Buffer.from(await response.arrayBuffer()), mimeType: emoji.mediaType };
}

const results: unknown[] = [];
for (const name of positionals) {
  const emoji = await findEmoji(name);
  if (!emoji) {
    console.warn(`skip ${name}: not found (or not allow)`);
    continue;
  }
  const image = await loadImage(emoji);
  const started = Date.now();
  try {
    const caption = await captionEmoji({ name: emoji.name, alt: emoji.alt, image });
    await sleep(gapMs);
    const explanation = await explainEmoji({
      name: emoji.name,
      alt: emoji.alt,
      searchText: formatEmojiSearchText(caption),
      image,
    });
    const result = { name: emoji.name, caption, ...explanation, ms: Date.now() - started };
    results.push(result);
    console.log(JSON.stringify(result));
  } catch (error) {
    const result = { name: emoji.name, error: error instanceof Error ? error.message : String(error) };
    results.push(result);
    console.log(JSON.stringify(result));
  }
  if (values.out) writeFileSync(values.out, JSON.stringify(results, null, 2));
  await sleep(gapMs);
}
// 呼び出しの記録（aiCallStats）が DB の接続を持ったままになるので、明示的に終える。
process.exit(0);
