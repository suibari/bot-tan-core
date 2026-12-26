/**
 * DJ とラジオの選曲を、本番と同じ外部サービス（Ollama・iTunes・Deezer・AnimeThemes・SearXNG）で評価し、
 * オーナーが目視できる HTML レポートを書き出す（#262）。投稿はしない。DB にも書かない。
 *
 *   pnpm mood-song:discovery:evaluate --known=tmp/known-songs.json --out=docs/evaluations/mood-song-catalog
 *
 * --known は `pnpm known-songs:tag --out=...` が書き出した実績プール。省略すると実績プールなしで回す。
 * --case=<id> で1件だけ、--analysis-only で解析だけを回す。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KnownSong } from "../packages/database/src/knownSongs.js";
import {
  analyzeSongDiscovery,
  discoverMoodSongCandidates,
  type RankedSongCandidate,
  type SongDiscoveryAnalysis,
} from "../packages/bot_brain/src/ai/moodSong.js";
import { resolveLinkedMoodSong, resolveNagiRadioSong, type LinkedMoodSong } from "../packages/bot_brain/src/ai/linkedMoodSong.js";
import { resolveSongCard, songCardFromTrack, type SongCard } from "../packages/bot_brain/src/api/catalog/index.js";
import { moodSongApiCallCounts, resetMoodSongApiCallCounts } from "../packages/bot_brain/src/api/moodSongRequest.js";
import { songIdentityKey } from "../packages/bot_brain/src/ai/songIdentity.js";
import { resetAiRouteCache } from "../packages/shared-configs/src/config/aiRoutes.js";

const arg = (name: string) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const analysisOnly = process.argv.includes("--analysis-only");
const selectedCase = arg("case");
const outDir = arg("out") ?? "docs/evaluations/mood-song-catalog";
const knownPath = arg("known");
if (!process.env.OLLAMA_BASE_URL || !process.env.OLLAMA_MODEL) {
  throw new Error("OLLAMA_BASE_URL and OLLAMA_MODEL are required");
}
process.env.AI_ROUTE_COMMON_MOOD_SONG_LOCAL = "ollama-chat";
resetAiRouteCache();

const knownSongs: KnownSong[] = knownPath
  ? (JSON.parse(readFileSync(knownPath, "utf8")) as { songs: KnownSong[] }).songs
  : [];
const knownByKey = new Map(knownSongs.map((song) => [song.songKey, song]));
const artistKey = (artist: string) => artist.normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, "");
const japaneseArtists = new Set(knownSongs.filter((song) => song.sungLanguage === "ja").map((song) => artistKey(song.artist)));

type Case = {
  id: string;
  kind: "dj" | "radio";
  /** 何を確かめたいか（レポートに出す）。 */
  intent: string;
  postText: string;
  recentPosts?: string[];
  language?: "日本語" | "English";
  interestMusicTags?: string[];
};

// DJ の例文は、過去のDJ依頼によくある形（歌手・作品・題材・気分・直近の投稿）を手で書いたもの。
// 利用者の投稿そのものは使わない。
const djCases: Case[] = [
  { id: "dj-artist", kind: "dj", intent: "歌手の指定", postText: "DJお願い！Perfumeの曲で元気出したい" },
  { id: "dj-anime", kind: "dj", intent: "アニメ作品の指定", postText: "DJ、ぼっち・ざ・ろっく！の曲が聴きたいな" },
  { id: "dj-topic", kind: "dj", intent: "題材の指定", postText: "DJお願い、渋谷をモチーフにした曲が聴きたい" },
  { id: "dj-rain", kind: "dj", intent: "情景語（曲名検索）", postText: "DJお願い、雨音を聞きながら穏やかに過ごしてるよ" },
  { id: "dj-tired", kind: "dj", intent: "気分だけ（疲れ）", postText: "DJ〜、仕事終わってくたくた…癒される曲ちょうだい" },
  { id: "dj-morning", kind: "dj", intent: "気分だけ（朝・前向き）", postText: "おはよう！今日から新しい職場、DJで背中押して！" },
  { id: "dj-night", kind: "dj", intent: "気分だけ（夜・しっとり）", postText: "DJお願い。夜の散歩中、ちょっとセンチメンタルな気分" },
  { id: "dj-vocaloid", kind: "dj", intent: "ジャンル（iTunes に無い vocaloid）", postText: "DJ、ボカロ曲でテンション上げたい！" },
  {
    id: "dj-history", kind: "dj", intent: "直近の投稿から（依頼は曖昧）",
    postText: "DJお願い、最近の投稿に合う曲を選んで",
    recentPosts: ["夏休みの旅行で海に行ってきた！", "ドライブしながら歌いまくった", "日焼けしすぎてひりひりする"],
  },
  { id: "dj-english", kind: "dj", intent: "英語の依頼", postText: "DJ please! Need something chill for a lazy Sunday afternoon", language: "English" },
];

// ラジオは「本人の投稿の要約」が選曲の入力になる。ムードやジャンルの条件ごとに書いた。
const radioCases: Case[] = [
  { id: "radio-calm", kind: "radio", intent: "ムード: 穏やか（calm）", postText: "今週は在宅でゆっくり。紅茶を淹れて本を読む時間が増えた。" },
  { id: "radio-energetic", kind: "radio", intent: "ムード: 元気（energetic）", postText: "ジムに通い始めて3週間。走るのが楽しくなってきた！" },
  { id: "radio-melancholic", kind: "radio", intent: "ムード: 切ない（melancholic）", postText: "引っ越しで友達と離れることになった。寂しいけど新生活も楽しみ。" },
  { id: "radio-winter", kind: "radio", intent: "季節: 冬", postText: "初雪が降った。こたつでみかん食べながら窓の外を眺めてる。" },
  { id: "radio-study", kind: "radio", intent: "作業・勉強（study/focus）", postText: "資格試験まであと1か月。毎日図書館で集中して勉強してる。" },
  { id: "radio-anime-interest", kind: "radio", intent: "関心ジャンル: アニメ", postText: "今日は休みで一日ゆっくりしてた。", interestMusicTags: ["anime"] },
  { id: "radio-idol-interest", kind: "radio", intent: "関心ジャンル: アイドル（iTunes に無い）", postText: "推しのライブまであと3日！準備万端！", interestMusicTags: ["idol"] },
  { id: "radio-rock", kind: "radio", intent: "ジャンル: バンド・ロック", postText: "久しぶりにライブハウスでバンドを観た。轟音最高だった。" },
  { id: "radio-citypop", kind: "radio", intent: "ジャンル: シティポップ（iTunes に無い）", postText: "夜の首都高をドライブ。街の灯りがきれいだった。" },
  { id: "radio-english", kind: "radio", intent: "英語の利用者", postText: "Spent the whole weekend hiking in the mountains. Fresh air and sunshine!", language: "English" },
];

const cases = [...djCases, ...radioCases].filter((item) => !selectedCase || item.id === selectedCase);
const japaneseStoreGenres = new Set(["J-Pop", "アニメ", "歌謡曲", "演歌", "Anime"]);
const hasJapanese = (value: string) => /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(value);

/** 日本の曲か。名義・曲名の文字、ストアのジャンル、実績プールの歌唱言語のどれかで判断する。 */
function japaneseEvidence(song: { title: string; artist: string }, card?: SongCard | null, candidate?: RankedSongCandidate) {
  const known = knownByKey.get(songIdentityKey(song));
  if (known?.sungLanguage === "ja") return "実績プール: ja";
  if (japaneseArtists.has(artistKey(song.artist))) return "実績プール: 日本語の歌手";
  if (hasJapanese(`${song.artist}${song.title}`)) return "日本語の文字";
  const genre = card?.genre ?? candidate?.genre;
  if (genre && japaneseStoreGenres.has(genre)) return `ストアのジャンル: ${genre}`;
  return null;
}

type CandidateRow = {
  title: string; artist: string; source: string; tags: string[];
  card: SongCard | null; japanese: string | null;
};

type Result = {
  item: Case;
  ok: boolean;
  elapsedMs: number;
  analysis?: SongDiscoveryAnalysis;
  song?: LinkedMoodSong | null;
  candidates: CandidateRow[];
  apiCalls: Record<string, { ok: number; error: number }>;
  error?: string;
};

const results: Result[] = [];
for (const item of cases) {
  const language = item.language ?? "日本語";
  const input = { postText: item.postText, recentPosts: item.recentPosts ?? [] };
  const startedAt = Date.now();
  resetMoodSongApiCallCounts();
  let analysis: SongDiscoveryAnalysis | undefined;
  let allowed: RankedSongCandidate[] = [];
  try {
    if (analysisOnly) {
      analysis = await analyzeSongDiscovery(input, language);
      results.push({ item, ok: true, elapsedMs: Date.now() - startedAt, analysis, candidates: [], apiCalls: {} });
      continue;
    }
    const deps = {
      getRecentSelections: async () => [],
      interestMusicTags: item.interestMusicTags ?? [],
      discover: async (...args: Parameters<typeof discoverMoodSongCandidates>) => {
        const result = await discoverMoodSongCandidates(args[0], args[1], {
          ...args[2],
          knownSongs: async () => knownSongs,
          analyze: async (value, lang) => (analysis = await analyzeSongDiscovery(value, lang)),
        });
        allowed = result.allowed;
        return result;
      },
    };
    const song = item.kind === "dj"
      ? await resolveLinkedMoodSong(input, language, { purpose: "dj", subjectDid: "did:example:evaluation" }, deps)
      : await resolveNagiRadioSong(input, language, { purpose: "dj", subjectDid: "did:example:evaluation" }, deps);
    // 選ばれなかった候補も、上位8件までジャケットを確かめる（取得済みはキャッシュで再通信しない）。
    const candidates: CandidateRow[] = [];
    for (const candidate of allowed.slice(0, 8)) {
      let card: SongCard | null = null;
      try {
        card = songCardFromTrack(candidate) ?? await resolveSongCard(candidate.title, candidate.artist, { language, album: candidate.album });
      } catch { /* 取得失敗はジャケットなしとして数える */ }
      candidates.push({
        title: candidate.title, artist: candidate.artist,
        source: candidate.selectionBasis ? `${candidate.selectionBasis.source}/${candidate.selectionBasis.kind}:${candidate.selectionBasis.label}` : "",
        tags: candidate.tags, card, japanese: japaneseEvidence(candidate, card, candidate),
      });
    }
    results.push({ item, ok: Boolean(song), elapsedMs: Date.now() - startedAt, analysis, song, candidates, apiCalls: moodSongApiCallCounts() });
  } catch (error) {
    results.push({
      item, ok: false, elapsedMs: Date.now() - startedAt, analysis, candidates: [], apiCalls: moodSongApiCallCounts(),
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const last = results.at(-1)!;
  console.error(`[eval] ${item.id}: ${last.song ? `${last.song.artist} - ${last.song.title}` : last.error ?? "no song"} (${last.elapsedMs}ms)`);
}

// ── 集計 ──
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const allCandidates = results.flatMap((result) => result.candidates);
const jacketRate = allCandidates.length ? allCandidates.filter((row) => row.card).length / allCandidates.length : 0;
const japaneseResults = results.filter((result) => (result.item.language ?? "日本語") === "日本語");
const chosenJa = japaneseResults.filter((result) => result.song);
const chosenWestern = chosenJa.filter((result) => {
  const row = result.candidates.find((candidate) => songIdentityKey(candidate) === songIdentityKey(result.song!));
  return !(row?.japanese ?? japaneseEvidence(result.song!));
});
const jaCandidates = japaneseResults.flatMap((result) => result.candidates);
const westernCandidates = jaCandidates.filter((row) => !row.japanese);
const apiTotals: Record<string, { ok: number; error: number }> = {};
for (const result of results) {
  for (const [key, value] of Object.entries(result.apiCalls)) {
    apiTotals[key] = { ok: (apiTotals[key]?.ok ?? 0) + value.ok, error: (apiTotals[key]?.error ?? 0) + value.error };
  }
}
const totalCalls = sum(Object.values(apiTotals).map((value) => value.ok + value.error));
const summary = {
  generatedAt: new Date().toISOString(),
  cases: results.length,
  songsChosen: results.filter((result) => result.song).length,
  knownSongs: knownSongs.length,
  knownSongsWithMood: knownSongs.filter((song) => song.moodTags.length).length,
  jacketRate,
  jacketChecked: allCandidates.length,
  chosenWesternRateJa: chosenJa.length ? chosenWestern.length / chosenJa.length : 0,
  candidateWesternRateJa: jaCandidates.length ? westernCandidates.length / jaCandidates.length : 0,
  apiTotals,
  apiCallsPerCase: results.length ? totalCalls / results.length : 0,
  medianElapsedMs: [...results.map((result) => result.elapsedMs)].sort((a, b) => a - b)[Math.floor(results.length / 2)] ?? 0,
};

// ── HTML ──
const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/gu, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
const pct = (value: number) => `${(value * 100).toFixed(0)}%`;
const reason = (result: Result) => {
  const basis = result.song?.selectionBasis;
  const parts = [];
  if (basis) parts.push(`${basis.source === "request" ? "依頼" : basis.source === "history" ? "直近の投稿" : "ムード枠"}・${({ anime: "アニメ", artist: "歌手", topic: "題材", mood: "ムード" } as const)[basis.kind]}「${basis.label}」`);
  if (basis?.evidenceUrl) parts.push(`根拠: <a href="${esc(basis.evidenceUrl)}">${esc(basis.evidenceUrl)}</a>`);
  return parts.join("<br>");
};
const analysisText = (analysis?: SongDiscoveryAnalysis) => {
  if (!analysis) return "";
  const mentions = (["request", "history"] as const).flatMap((source) => (["anime", "artist", "topic"] as const)
    .flatMap((kind) => analysis[source][kind] ? [`${source}.${kind}=${analysis[source][kind]!.mentionedName}`] : []));
  return [
    `tags: ${analysis.tags.join(", ")}`,
    `genre: ${analysis.genre ?? "—"}`,
    analysis.titleQuery ? `titleQuery: ${analysis.titleQuery}` : "",
    ...mentions,
  ].filter(Boolean).map(esc).join("<br>");
};
const candidateList = (result: Result) => result.candidates.map((row) => `
  <li class="${row.card ? "" : "nocard"}">
    ${row.card ? `<img src="${esc(row.card.thumbnailUrl)}" alt="" loading="lazy">` : `<span class="noimg">no art</span>`}
    <span><b>${esc(row.title)}</b> / ${esc(row.artist)}<br><small>${esc(row.source)}${row.japanese ? "" : ` · <em>日本の曲の根拠なし</em>`}</small></span>
  </li>`).join("");

const rows = results.map((result) => {
  const song = result.song;
  const chosen = song ? `
    <div class="song">
      <img src="${esc(song.thumbnailUrl)}" alt="${esc(`${song.artist} - ${song.title}`)}">
      <div>
        <div class="title">${esc(song.title)}</div>
        <div>${esc(song.artist)}</div>
        <a href="${esc(song.songUrl)}" target="_blank" rel="noopener">Spotifyで検索</a>
      </div>
    </div>` : `<div class="miss">${esc(result.error ?? "曲を選べなかった")}</div>`;
  const calls = Object.entries(result.apiCalls).map(([key, value]) => `${esc(key)}: ${value.ok}${value.error ? ` (+${value.error} err)` : ""}`).join("<br>");
  return `
  <tr>
    <td><span class="kind ${result.item.kind}">${result.item.kind === "dj" ? "DJ" : "ラジオ"}</span><br><small>${esc(result.item.id)}</small><br>${esc(result.item.intent)}</td>
    <td>${esc(result.item.postText)}${result.item.recentPosts?.length ? `<br><small>直近: ${result.item.recentPosts.map(esc).join(" / ")}</small>` : ""}${result.item.interestMusicTags?.length ? `<br><small>関心: ${esc(result.item.interestMusicTags.join(", "))}</small>` : ""}</td>
    <td>${chosen}${song?.comment ? `<p class="comment">${esc(song.comment)}</p>` : ""}</td>
    <td>${reason(result)}<br><small>${analysisText(result.analysis)}</small></td>
    <td><ol class="cands">${candidateList(result)}</ol></td>
    <td><small>${calls}<br>${(result.elapsedMs / 1000).toFixed(1)}s</small></td>
  </tr>`;
}).join("");

const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>選曲の評価（iTunes / Deezer / 実績プール）</title>
<style>
  :root { --bg: #fff; --fg: #1d1d1f; --muted: #6b6b70; --line: #e3e3e8; --accent: #2a6df4; --warn: #b4442c; }
  @media (prefers-color-scheme: dark) { :root { --bg: #151517; --fg: #ececf0; --muted: #9a9aa2; --line: #2d2d33; --accent: #7aa7ff; --warn: #ff8a6b; } }
  body { margin: 0; padding: 24px 16px; background: var(--bg); color: var(--fg); font: 14px/1.6 system-ui, -apple-system, "Hiragino Sans", sans-serif; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .lead { color: var(--muted); margin: 0 0 20px; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .stat { border: 1px solid var(--line); border-radius: 8px; padding: 12px; }
  .stat b { display: block; font-size: 22px; }
  .stat span { color: var(--muted); font-size: 12px; }
  .wrap { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; min-width: 1100px; }
  th, td { border-top: 1px solid var(--line); padding: 10px 8px; vertical-align: top; text-align: left; }
  th { font-size: 12px; color: var(--muted); font-weight: 600; }
  .song { display: flex; gap: 10px; align-items: flex-start; }
  .song img { width: 96px; height: 96px; object-fit: cover; border-radius: 6px; border: 1px solid var(--line); }
  .title { font-weight: 700; }
  a { color: var(--accent); }
  .miss { color: var(--warn); }
  .comment { margin: 8px 0 0; padding: 6px 8px; border-left: 3px solid var(--line); color: var(--muted); }
  .kind { display: inline-block; padding: 0 6px; border-radius: 4px; font-size: 12px; border: 1px solid var(--line); }
  .cands { margin: 0; padding-left: 18px; }
  .cands li { display: flex; gap: 6px; align-items: center; margin-bottom: 4px; }
  .cands img, .noimg { width: 32px; height: 32px; flex: none; border-radius: 3px; object-fit: cover; }
  .noimg { display: inline-flex; align-items: center; justify-content: center; font-size: 9px; color: var(--warn); border: 1px dashed var(--warn); }
  .nocard { opacity: .7; }
  em { color: var(--warn); font-style: normal; }
  small { color: var(--muted); }
  table.api { min-width: 0; width: auto; }
</style>
</head>
<body>
<h1>選曲の評価：iTunes / Deezer / 実績プール</h1>
<p class="lead">${esc(summary.generatedAt)} 生成。本番と同じ外部サービスで ${summary.cases} 件を選曲（投稿はしていない）。
実績プール ${summary.knownSongs} 曲（ムードのタグ付き ${summary.knownSongsWithMood} 曲）。</p>
<div class="stats">
  <div class="stat"><b>${summary.songsChosen}/${summary.cases}</b><span>曲を選べた件数</span></div>
  <div class="stat"><b>${pct(summary.jacketRate)}</b><span>候補のジャケット取得率（上位8件まで、${summary.jacketChecked} 曲）</span></div>
  <div class="stat"><b>${pct(summary.chosenWesternRateJa)}</b><span>日本語の依頼で、選ばれた曲が洋楽（日本の曲の根拠なし）だった率</span></div>
  <div class="stat"><b>${pct(summary.candidateWesternRateJa)}</b><span>日本語の依頼で、候補に洋楽が混ざった率</span></div>
  <div class="stat"><b>${summary.apiCallsPerCase.toFixed(1)}</b><span>1件あたりの外部API呼び出し（iTunes・Deezer・AnimeThemes）</span></div>
  <div class="stat"><b>${(summary.medianElapsedMs / 1000).toFixed(1)}s</b><span>1件の所要時間（中央値、LLM込み）</span></div>
</div>
<h2>API 呼び出し数（合計）</h2>
<table class="api"><tr><th>サービス 操作</th><th>成功</th><th>失敗</th></tr>
${Object.entries(apiTotals).map(([key, value]) => `<tr><td>${esc(key)}</td><td>${value.ok}</td><td>${value.error}</td></tr>`).join("")}
</table>
<p><small>「洋楽」は、名義・曲名に日本語の文字が無く、ストアのジャンルも J-Pop・アニメでなく、実績プールでも日本語の曲・歌手でない曲。
ローマ字名義の邦楽（例: Perfume を Deezer から引いた場合）も洋楽に数えうるので、目視で確かめてほしい。</small></p>
<h2>結果</h2>
<div class="wrap">
<table>
  <tr><th>種別・確かめたいこと</th><th>入力</th><th>選ばれた曲</th><th>選ばれた理由・解析</th><th>安全確認を通った候補（上位8件）</th><th>API・時間</th></tr>
  ${rows}
</table>
</div>
</body>
</html>
`;

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "report.html"), html);
writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));

// Ollama の呼び出し統計が DB 接続を開いたままにするので、明示的に終える。
process.exit(process.exitCode ?? 0);
