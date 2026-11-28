// 投稿に添える画像（占い・性格分析など）の合成。Bluesky と Fediverse 版で共有する。
// 読み込むとフォントを登録する副作用があるので、bot-brain の本体（index）からは出さない。
export * from "./canvas.js";
export * from "./fortuneImage.js";
