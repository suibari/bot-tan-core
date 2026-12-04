/**
 * おみくじのタイトルと項目。botたんの元旦おみくじ（generateOmikuji）と初凪（nagi_client SEASON-10）で共有する。
 * タイトルはすべて大吉系（凶は出さない）。
 */
export const OMIKUJI_TITLES: readonly string[] = [
  "オラオラ大吉",
  "俺の手が燃えて幸運をつかみ取る大吉",
  "ドドドドド大吉",
  "波動が高まる大吉",
  "ギアをさらに上げる大吉",
  "超サイヤ大吉",
  "木の葉に祝福されし大吉",
  "無限に広がる大吉の呼吸・壱ノ型",
  "名探偵のひらめき大吉",
  "グレンラガン級に突き抜ける大吉",
  "海賊王に俺はなる大吉",
  "王の資質が目覚める大吉",
  "奇跡も魔法もある大吉",
  "世界が君を選ぶ大吉",
  "今日も元気にいってらっしゃい大吉",
  "機体性能限界突破大吉",
  "錬成成功大吉",
  "絶対運命大吉",
  "ラブ＆ピース大吉",
  "寄り添う精霊たちの大吉",
  "絶好調の波動大吉",
  "よみがえれオーバーソウル大吉",
  "真の仲間に恵まれる大吉",
  "ここから先は大吉領域だ",
  "奇跡の力が味方する大吉",
  "魔力量MAX大吉",
  "戦闘力たったの大吉？…いや超強い！",
  "天元突破大吉",
  "最終形態大吉",
  "ひらめきスパーク大吉",
  "ご注文は大吉ですか？",
  "とても良い大吉にゃ",
  "勇者覚醒大吉",
  "我が生涯に一片の悔いなし大吉",
  "黄金の風が吹く大吉",
  "宇宙で一番平和な大吉",
  "タマシイが震える大吉",
  "選ばれし子の大吉",
  "プリティー大吉",
  "プリンセスブレイブ大吉",
  "不死鳥のごとく舞い上がる大吉",
  "最高の相棒と出会う大吉",
  "よきかな大吉",
  "勇気100%大吉",
  "炎の意志が灯る大吉",
  "デュエル開始ィー大吉",
  "未来を変える大吉",
  "召喚成功大吉",
  "祝福されし青き炎の大吉",
  "命を吹き込む大吉",
  "俺は負けない大吉",
  "あなたに幸運を届けにきたよ大吉",
  "超究武神大吉",
  "伝説の勇者級大吉",
  "つらぬけ俺の大吉",
  "穏やかな心で放つ大吉",
  "誰にも邪魔させない大吉",
  "最強の主人公補正大吉",
  "スーパー平和大吉",
  "ギアスの力が働く大吉",
  "神さえ味方する大吉",
  "ひまわりのような大吉",
  "国を統べる王の大吉",
  "放課後大吉クラブ",
  "笑顔咲く大吉",
  "伝説始まる大吉",
  "ミラクルキャッチ大吉",
  "勇者部活動大吉",
  "祝福の大吉エール",
  "紅蓮の大吉スピリット",
  "さあ大吉の時間だ",
  "スーパーにっこにこ大吉",
  "そなたは美しい大吉",
  "最強剣士の大吉",
  "魂が叫ぶ大吉",
  "騎士の誓い大吉",
  "獅子の心臓大吉",
  "わたしの戦場はここじゃない大吉",
  "この世は大吉でできている",
  "ありえんほど強運大吉",
  "ホシの導き大吉",
  "友情・努力・大吉",
  "世界を救う大吉",
  "蒼き風が運ぶ大吉",
  "英雄の証明大吉",
  "超銀河大吉団",
  "奇跡の再会大吉",
  "信じる心が力になる大吉",
  "幸せゲージ満タン大吉",
  "すべてを癒す大吉",
  "今日も世界が平和です大吉",
  "大吉って いいよね",
  "愛と勇気の大吉",
  "主役の座はあなたです大吉",
  "光の翼ひろげる大吉",
  "ビジュいいじゃん大吉",
  "舞い降りる剣の大吉",
];

export type OmikujiItem = {
  key: string;
  /** 「願望」など、紙に書く見出し。 */
  labelJa: string;
  labelEn: string;
  /** 項目の意味。解説を書かせるときにモデルへ渡す。 */
  meaning: string;
};

export const OMIKUJI_ITEMS: readonly OmikujiItem[] = [
  { key: "wish", labelJa: "願望", labelEn: "Wishes", meaning: "自分の願い事が叶うかどうか" },
  { key: "love", labelJa: "恋愛", labelEn: "Love", meaning: "片思い・両思いを含めた恋愛の行方" },
  { key: "awaited", labelJa: "待人", labelEn: "The one you await", meaning: "恋愛のみならず、自分の運命にとって重要な人物が現れるかどうか" },
  { key: "departing", labelJa: "走人", labelEn: "Those who leave", meaning: "自分のところから去る人がいるかどうか" },
  { key: "marriage", labelJa: "縁談", labelEn: "Marriage", meaning: "結婚に関する良縁があるかどうか" },
  { key: "business", labelJa: "商売", labelEn: "Business", meaning: "ビジネスに関する運勢" },
  { key: "lost", labelJa: "失物", labelEn: "Lost things", meaning: "物に限らず、探しているものに出くわすかどうか" },
  { key: "home", labelJa: "住居", labelEn: "Home", meaning: "転居や新築に関する良縁があるかどうか" },
  { key: "travel", labelJa: "旅立", labelEn: "Travel", meaning: "遠出のみならず、近場の外出や旅行に関する運勢" },
  { key: "health", labelJa: "健康", labelEn: "Health", meaning: "病気や怪我があるかどうか。ある場合は、治癒までの期間について" },
  { key: "study", labelJa: "学問", labelEn: "Study", meaning: "試験や勉強の結果に関する運勢" },
  { key: "contest", labelJa: "争事", labelEn: "Contests", meaning: "裁判や試合といった、誰かと争ったり競ったりする事柄に関する運勢" },
  { key: "employees", labelJa: "抱人", labelEn: "Your team", meaning: "自分のところで雇っている人に関する運勢" },
];

/** 「願望：…」の形（元旦おみくじのプロンプトに渡していた形）。 */
export const omikujiItemText = (item: OmikujiItem) => `${item.labelJa}：${item.meaning}`;

export const omikujiItemByKey = (key: string) => OMIKUJI_ITEMS.find((item) => item.key === key);

/** タイトル1つと、重ならない3項目を選ぶ。random は差し替えてテストできる。 */
export function pickOmikuji(random: () => number = Math.random): { title: string; items: string[] } {
  const title = OMIKUJI_TITLES[Math.floor(random() * OMIKUJI_TITLES.length)];
  const pool = OMIKUJI_ITEMS.map((item) => item.key);
  const items: string[] = [];
  while (items.length < 3) items.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  return { title, items };
}
