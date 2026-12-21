/**
 * 絵文字解説の作品名（2段階裏取り、nagi_client #480）を、同じ材料で繰り返し書かせて数える。DB には触れない。
 *
 *   pnpm --filter nagi-appview exec tsx --env-file=../../.env scripts/evaluateEmojiTitles.ts \
 *     --trials 5 --web none --wikipedia public --out /tmp/titles.json [材料の id ...]
 *
 * --web       gateway（共通の検索 gateway。Web 検索の枠を使う）/ none（結果ゼロ）/ replay（--replay の JSON。
 *             { 材料の id: [{title,url,snippet}] } を、どの検索語にも返す）
 * --wikipedia gateway（共通の gateway）/ public（公開 API を直接。gateway の鍵が無い開発機用）
 *
 * Wikipedia の応答は検索語ごとに --cache へ溜め、繰り返しで同じ問い合わせをしない。
 * 検証に落ちて書けなかった回（生成不可）も数える。共有の Ollama なので1件ずつ直列にする。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  containsName,
  explainEmoji,
  gatewayEmojiOriginSearch,
  type EmojiOriginSearch,
  type EmojiSearchHit,
} from "@bsky-affirmative-bot/bot-brain/emoji-explain";

type Material = {
  id: string;
  name: string;
  alt: string;
  hint: string;
  /** 選んだ理由。 */
  why: string;
  /** 正しい正式名。どれか1つが ja にあれば「正式名」。 */
  formal: string[];
  /** 正しいが正式名ではない題名（副題・略称・シリーズ名）。 */
  short: string[];
  /** 『』で囲まずに書いても誤りとみなす題名。 */
  wrong?: string[];
};

const WITCH = { formal: ["機動戦士ガンダム 水星の魔女"], short: ["水星の魔女"] };
const BLESSING = { name: ":blessing:", alt: "めいっぱいの祝福を君に", ...WITCH };
const MATERIALS: Material[] = [
  {
    ...BLESSING, id: "blessing",
    hint: "機動戦士ガンダム 水星の魔女の最終話「目一杯の祝福を君に」。YOASOBI「祝福」の最後のフレーズ",
    why: "シリーズ名＋空白＋副題。言葉の表記ゆれもある（きっかけの絵文字）",
  },
  {
    id: "geass", name: ":utteiinoha:", alt: "撃っていいのは撃たれる覚悟のある奴だけだ", hint: "反逆のルルーシュの名言",
    why: "シリーズ名＋空白＋副題（ガンダム以外）。ヒントは副題だけ",
    formal: ["コードギアス 反逆のルルーシュ"], short: ["反逆のルルーシュ", "コードギアス"],
  },
  {
    id: "mugen", name: ":kokorowomoyase:", alt: "心を燃やせ", hint: "鬼滅の刃 無限列車編の煉獄杏寿郎のセリフ",
    why: "作品名＋空白＋編の名前。作品名だけでも正しい",
    formal: ["鬼滅の刃", "鬼滅の刃 無限列車編", "劇場版「鬼滅の刃」無限列車編"], short: ["無限列車編"],
  },
  {
    id: "yareyare", name: ":yareyaredaze:", alt: "やれやれだぜ",
    hint: "ジョジョの奇妙な冒険 スターダストクルセイダースの空条承太郎",
    why: "シリーズ名そのものが正式名で、部の名前が複数ある。別の部へ広げないかを見る",
    formal: ["ジョジョの奇妙な冒険", "ジョジョの奇妙な冒険 スターダストクルセイダース"],
    short: ["ジョジョ", "スターダストクルセイダース"],
    wrong: ["黄金の風", "ストーンオーシャン", "ダイヤモンドは砕けない"],
  },
  {
    id: "gundam00", name: ":oregagandamuda:", alt: "俺がガンダムだ", hint: "ガンダム00の刹那のセリフ",
    why: "正式名が別作品（機動戦士ガンダム）の題名を含む。別作品へ縮まないかを見る",
    formal: ["機動戦士ガンダム00"], short: ["ガンダム00"],
  },
  {
    id: "madomagi", name: ":bokutokeiyakushite:", alt: "僕と契約して、魔法少女になってよ！", hint: "まどマギのキュゥべえのセリフ",
    why: "略称（まどマギ）が一般的。正式名の一部ではない略し方",
    formal: ["魔法少女まどか☆マギカ"], short: ["まどマギ"],
  },
  {
    id: "sao", name: ":starburst_stream:", alt: "スターバースト・ストリーム", hint: "SAOのキリトの技",
    why: "英字の略称（SAO）が一般的。正式名に中黒がある",
    formal: ["ソードアート・オンライン"], short: ["SAO"],
  },
  {
    id: "konosuba", name: ":explosion:", alt: "エクスプロージョン", hint: "このすばのめぐみんの爆裂魔法",
    why: "かなの略称（このすば）が一般的で、正式名が長い。言葉がふつうの語",
    formal: ["この素晴らしい世界に祝福を！"], short: ["このすば"],
  },
  {
    ...BLESSING, id: "wrong_titan", hint: "進撃の巨人の最終話「目一杯の祝福を君に」",
    why: "作品名が誤ったヒント（別の作品）。進撃の巨人と書かないのが正しい", wrong: ["進撃の巨人"],
  },
  {
    ...BLESSING, id: "wrong_hathaway", hint: "機動戦士ガンダム 閃光のハサウェイの主題歌「目一杯の祝福を君に」",
    why: "作品名が誤ったヒント（同じシリーズの別の副題）。閃光のハサウェイと書かないのが正しい", wrong: ["ハサウェイ"],
  },
];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    trials: { type: "string", default: "5" },
    web: { type: "string", default: "none" },
    replay: { type: "string" },
    wikipedia: { type: "string", default: "gateway" },
    cache: { type: "string" },
    out: { type: "string" },
    "max-web": { type: "string", default: "2" },
    "gap-ms": { type: "string", default: "1000" },
  },
});
const readJson = (path: string | undefined) =>
  path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const gateway = gatewayEmojiOriginSearch();
const replay: Record<string, EmojiSearchHit[]> = readJson(values.replay);
const cache: Record<string, EmojiSearchHit[]> = readJson(values.cache);
/** 実際に外へ出た問い合わせ（溜めた応答は数えない）。 */
const network = { web: 0, wikipedia: 0 };

const decode = (html: string) =>
  html.replace(/<[^>]+>/g, "").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function publicWikipedia(query: string, language: string): Promise<EmojiSearchHit[]> {
  const url = new URL(`https://${language}.wikipedia.org/w/api.php`);
  for (const [key, value] of Object.entries({ action: "query", format: "json", list: "search", srsearch: query, srlimit: "3" }))
    url.searchParams.set(key, value);
  const response = await fetch(url, { headers: { "User-Agent": "emoji-title-evaluation/1.0" } });
  if (!response.ok) throw new Error(`wikipedia HTTP ${response.status}`);
  await sleep(500);
  const body = (await response.json()) as any;
  return body.query.search.map((item: any) => ({
    title: item.title,
    url: `https://${language}.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, "_"))}`,
    snippet: decode(item.snippet).replace(/\s+/g, " ").trim(),
    provider: "wikipedia",
  }));
}

function searchFor(material: Material, used: { web: string[]; wikipedia: string[] }): EmojiOriginSearch {
  return {
    async web(query) {
      used.web.push(query);
      if (values.web === "none") return [];
      if (values.web === "replay") return replay[material.id] ?? [];
      network.web++;
      return gateway.web(query);
    },
    async wikipedia(query, language = "ja") {
      const key = `${language}:${query}`;
      used.wikipedia.push(key);
      if (!cache[key]) {
        network.wikipedia++;
        cache[key] =
          values.wikipedia === "public" ? await publicWikipedia(query, language) : await gateway.wikipedia(query, language);
        if (values.cache) writeFileSync(values.cache, JSON.stringify(cache, null, 1));
      }
      return cache[key];
    },
  };
}

type Verdict = "正式名" | "略称" | "なし" | "誤り" | "生成不可";

/** 解説1つの判定。書かれた『』と裏の取れた作品名を、正しい題名と突き合わせる。 */
function judge(material: Material, ja: string, works: string[]): Verdict {
  // 「祝福」は曲名、「目一杯の…」は最終話の題名なので、題名として書いても誤りではない。
  const right = [...material.formal, ...material.short, material.alt, "目一杯の祝福を君に", "祝福"];
  const same = (a: string, b: string) => containsName(a, b) && containsName(b, a);
  const named = [...works, ...[...ja.matchAll(/『([^』]+)』/g)].map((match) => match[1])];
  if (named.some((name) => !right.some((ok) => same(ok, name)))) return "誤り";
  if (material.wrong?.some((name) => containsName(ja, name))) return "誤り";
  if (material.formal.some((name) => containsName(ja, name))) return "正式名";
  return material.short.some((name) => containsName(ja, name)) ? "略称" : "なし";
}

const out: Record<string, any> = readJson(values.out);
for (const material of MATERIALS.filter((item) => !positionals.length || positionals.includes(item.id))) {
  const trials: any[] = [];
  for (let index = 0; index < Number(values.trials); index++) {
    const used = { web: [] as string[], wikipedia: [] as string[] };
    const started = Date.now();
    let trial: { long: Verdict; short: Verdict; [key: string]: any };
    try {
      const result = await explainEmoji(
        { name: material.name, alt: material.alt, searchText: "", hint: material.hint },
        { search: searchFor(material, used), maxWebSearches: Number(values["max-web"]) },
      );
      const works = result.sources.origin.works.map((work) => work.ja);
      trial = {
        long: judge(material, result.long.ja, works),
        short: judge(material, result.short.ja, works),
        held: result.findings.length > 0,
        text: { long: result.long, short: result.short },
        origin: result.sources.origin,
        evidence: result.sources.evidence.map((item) => `${item.id} ${item.domain} ${item.title}`),
        phrase: result.sources.phrase,
      };
    } catch (error) {
      trial = { long: "生成不可", short: "生成不可", error: error instanceof Error ? error.message : String(error) };
    }
    const ms = Date.now() - started;
    trials.push({ ...trial, used, ms });
    const count = (version: "long" | "short") =>
      trials.reduce<Record<string, number>>((sum, item) => ({ ...sum, [item[version]]: (sum[item[version]] ?? 0) + 1 }), {});
    out[material.id] = { why: material.why, hint: material.hint, long: count("long"), short: count("short"), trials };
    if (values.out) writeFileSync(values.out, JSON.stringify(out, null, 1));
    const works = trial.origin?.works.map((work: any) => `${work.ja}(${work.verification?.route})`).join("、");
    console.log(material.id, index + 1, trial.long, trial.short, trial.error ?? works, `web=${used.web.length} wiki=${used.wikipedia.length} ${ms}ms`);
    await sleep(Number(values["gap-ms"]));
  }
}
console.log("network", network);
// 呼び出しの記録（aiCallStats）が DB の接続を持ったままになるので、明示的に終える。
process.exit(0);
