/**
 * #423 のラベル付けの表（`label --serve`）。ブラウザで開き、投稿ごとにボタンを押すとその場で保存する。
 * オーナーが JSON を手で書かずに済むようにするためのもの。
 *
 * - 見せるのは投稿だけ。グループ・要約・本人の反応の有無は出さない（判断を引っ張らないため）。
 * - 127.0.0.1 だけで待ち受け、起動のたびに作る合言葉（URL の t=）が無い書き込みは拒否する。
 * - 本文は JSON に埋めて textContent で入れる。HTML として解釈させない。
 */
import type { EvalActor, ExtractedData, Label, LabelFile } from "./core.mts";

export const LABEL_CHOICES: readonly { value: Label; text: string; hint: string }[] = [
  { value: "must", text: "逃したくない", hint: "見落としていたら困った・後から知って残念に思う" },
  { value: "want", text: "見たかった", hint: "見られてよかったが、見落としても困りはしない" },
  { value: "either", text: "どちらでも", hint: "流れていっても気にならない" },
];

export type SheetRow = {
  uri: string;
  at: string;
  author: string;
  handle: string;
  text: string;
  tags: string[];
  url: string;
};

/** Nagi で開くための URL（画像・動画を確かめたいとき用）。 */
export function nagiThreadUrl(uri: string): string {
  const [did, , rkey] = uri.replace(/^at:\/\//, "").split("/");
  return `https://nagi.suibari.com/thread/${encodeURIComponent(did)}/${encodeURIComponent(rkey)}`;
}

export function sheetRows(data: ExtractedData): SheetRow[] {
  const actors = new Map<string, EvalActor>(data.members.map((member) => [member.did, member]));
  return [...data.posts]
    .sort((a, b) => a.indexedAt.localeCompare(b.indexedAt) || a.uri.localeCompare(b.uri))
    .map((post) => {
      const actor = actors.get(post.did);
      return {
        uri: post.uri,
        at: new Date(post.indexedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" }),
        author: actor?.displayName?.trim() || actor?.handle || post.did,
        handle: actor?.handle ?? post.did,
        text: post.text,
        tags: [
          post.images ? `画像${post.images}` : "",
          post.video ? "動画" : "",
          post.links.length || post.quoteUri ? "リンク" : "",
          post.replyParentUri ? "返信" : "",
        ].filter(Boolean),
        url: nagiThreadUrl(post.uri),
      };
    });
}

/** ボタン1回ぶんの書き込みを検める。知らない投稿・知らないラベルは拒否する。 */
export function applyLabel(file: LabelFile, data: ExtractedData, body: unknown): LabelFile {
  const { uri, label } = (body ?? {}) as { uri?: unknown; label?: unknown };
  if (typeof uri !== "string" || !data.posts.some((post) => post.uri === uri)) throw new Error("unknown post");
  if (!LABEL_CHOICES.some((choice) => choice.value === label)) throw new Error("unknown label");
  return { ...file, labels: { ...file.labels, [uri]: label as Label } };
}

/** 確定。全件そろっていなければ、remainingAsEither のときだけ残りを「どちらでも」にする。 */
export function completeLabels(file: LabelFile, data: ExtractedData, remainingAsEither: boolean): LabelFile {
  const left = data.posts.filter((post) => !file.labels[post.uri]).length;
  if (left && !remainingAsEither) throw new Error(`まだ ${left} 件残っています`);
  const labels = { ...file.labels };
  for (const post of data.posts) labels[post.uri] ??= "either";
  return { ...file, source: "owner", labels };
}

/** `<` を逃がして <script> の中へ安全に埋める。 */
export const embedJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

export function renderLabelPage(data: ExtractedData, file: LabelFile, token: string): string {
  const payload = { rows: sheetRows(data), labels: file.labels, choices: LABEL_CHOICES, token };
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ホーム要約の評価：ラベル付け</title>
<style>
body{font:15px/1.6 system-ui,sans-serif;margin:0;background:#f6f6f4;color:#222}
header{position:sticky;top:0;background:#fff;border-bottom:1px solid #ddd;padding:12px 16px;z-index:1}
header h1{font-size:16px;margin:0 0 4px}
.legend{font-size:13px;color:#555;margin:0}
.progress{font-weight:600}
main{max-width:860px;margin:0 auto;padding:12px 16px 120px}
.row{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;margin:10px 0}
.row.done{border-color:#9bc59d;background:#fbfdfb}
.meta{font-size:13px;color:#666;display:flex;gap:8px;flex-wrap:wrap;align-items:baseline}
.meta a{color:#2a6}
.tag{background:#eee;border-radius:4px;padding:0 6px}
.text{white-space:pre-wrap;word-break:break-word;margin:6px 0 10px}
.choices{display:flex;gap:8px;flex-wrap:wrap}
.choices button{font:inherit;padding:6px 12px;border:1px solid #bbb;border-radius:6px;background:#fff;cursor:pointer}
.choices button[aria-pressed=true]{background:#2a6;border-color:#2a6;color:#fff}
footer{position:fixed;bottom:0;left:0;right:0;background:#fff;border-top:1px solid #ddd;padding:10px 16px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
footer button{font:inherit;padding:6px 14px}
.status{font-size:13px;color:#a33}
</style></head><body>
<header>
<h1>ホーム要約の評価：ラベル付け <span class="progress" id="progress"></span></h1>
<p class="legend" id="legend"></p>
<p class="legend">「3日ぶりにホームを開いた」つもりで、上から順に1件ずつ選んでください。すでに見た投稿も、見ていなかったとしたらどうか、で選びます。押すとその場で保存されます。途中で閉じても、同じ URL を開けば続きから始まります。</p>
</header>
<main id="list"></main>
<footer>
<button id="finish">すべて付けたので確定する</button>
<button id="finishRest">残りを「どちらでも」にして確定する</button>
<span class="status" id="status"></span>
</footer>
<script>
const DATA = ${embedJson(payload)};
const labels = DATA.labels;
const list = document.getElementById("list");
const status = document.getElementById("status");
document.getElementById("legend").textContent = DATA.choices.map((c) => c.text + "：" + c.hint).join("　／　");
function progress() {
  const done = DATA.rows.filter((r) => labels[r.uri]).length;
  document.getElementById("progress").textContent = "（" + done + " / " + DATA.rows.length + "）";
}
async function post(path, body) {
  const res = await fetch(path + "?t=" + encodeURIComponent(DATA.token), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(await res.text());
  return res.text();
}
for (const [i, row] of DATA.rows.entries()) {
  const box = document.createElement("section");
  box.className = "row" + (labels[row.uri] ? " done" : "");
  const meta = document.createElement("div");
  meta.className = "meta";
  const add = (tag, text, cls) => { const el = document.createElement(tag); el.textContent = text; if (cls) el.className = cls; meta.append(el); return el; };
  add("span", "#" + (i + 1));
  add("span", row.at);
  add("strong", row.author);
  add("span", "@" + row.handle);
  for (const tag of row.tags) add("span", tag, "tag");
  const link = add("a", "Nagi で開く");
  link.href = row.url; link.target = "_blank"; link.rel = "noopener noreferrer";
  const text = document.createElement("div");
  text.className = "text";
  text.textContent = row.text;
  const choices = document.createElement("div");
  choices.className = "choices";
  for (const choice of DATA.choices) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = choice.text;
    b.title = choice.hint;
    b.setAttribute("aria-pressed", String(labels[row.uri] === choice.value));
    b.addEventListener("click", async () => {
      try {
        await post("/label", { uri: row.uri, label: choice.value });
        labels[row.uri] = choice.value;
        for (const other of choices.children) other.setAttribute("aria-pressed", String(other === b));
        box.classList.add("done");
        status.textContent = "";
        progress();
      } catch (e) { status.textContent = "保存できませんでした：" + e.message; }
    });
    choices.append(b);
  }
  box.append(meta, text, choices);
  list.append(box);
}
progress();
async function finish(rest) {
  const left = DATA.rows.filter((r) => !labels[r.uri]).length;
  if (left && !rest) { status.textContent = "まだ " + left + " 件残っています。"; return; }
  try {
    status.textContent = await post("/finish", { remainingAsEither: rest });
    for (const b of document.querySelectorAll("button")) b.disabled = true;
  } catch (e) { status.textContent = "確定できませんでした：" + e.message; }
}
document.getElementById("finish").addEventListener("click", () => finish(false));
document.getElementById("finishRest").addEventListener("click", () => finish(true));
</script></body></html>`;
}
