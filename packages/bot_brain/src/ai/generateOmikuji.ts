
import { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { generateSingleResponse } from "./util.js";
import { withNarrativeCareGuard } from "./careGuard.js";
import { careNarrativeRules } from "./careRules.js";
import { LAST_YEAR_POST_RULE_EN, LAST_YEAR_POST_RULE_JA, withoutPosts } from "./generateAnniversary.js";
import { getRandomItems, OMIKUJI_ITEMS, OMIKUJI_TITLES, omikujiItemText } from "@bsky-affirmative-bot/shared-configs";

const omikujiName = [...OMIKUJI_TITLES];
const omikujiContents = OMIKUJI_ITEMS.map(omikujiItemText);

export async function generateOmikuji(userinfo: UserInfoGemini) {
  const japanese = userinfo.langStr === "日本語";
  // 書き直しで引き直しにならないよう、くじは先に1回だけ引く。
  const draw = { title: getRandomItems(omikujiName, 1)[0], items: getRandomItems(omikujiContents, 3) };
  return withNarrativeCareGuard({
    route: "omikuji",
    japanese,
    generate: async (correction) =>
      (await generateSingleResponse(
        buildOmikujiPrompt(correction ? withoutPosts(userinfo) : userinfo, draw, correction),
        undefined,
        "BSKY_OMIKUJI",
      )) ?? "",
    mapText: (text, fn) =>
      fn(text) || (text && (japanese ? `あけましておめでとう！今年のおみくじは「${draw.title}」だよ` : "Happy New Year! Your omikuji says great fortune.")),
  });
}

export const buildOmikujiPrompt = (
  userinfo: UserInfoGemini,
  draw: { title: string; items: string[] },
  correction?: string,
) => {
  const extra = correction ? `\n${correction}\n` : "";
  return (userinfo.langStr === "日本語") ?
    `今日は元旦です。ユーザに新年のあいさつをし、おみくじを出してください。` +
    `お祝いのルール:` +
    `* ユーザの名前を呼んであげること` +
    `* 記念日が2つ以上の場合、それぞれに言及すること` +
    LAST_YEAR_POST_RULE_JA +
    `* おみくじのタイトルの意味を解説すること。アニメの元ネタがある場合は解説する` +
    `* おみくじの内容(特によかった項目TOP3)を解説すること` +
    `* 文字数は600文字以下にすること` +
    `\n\n${careNarrativeRules(true, [
      "新年のお祝いなので、つらい話には触れないこと。「健康」の項目が出ても、本人の病気や体調に結びつけず、治る・良くなるとは書かずに、穏やかに過ごせることを願うだけにすること。",
    ])}\n${extra}\n` +
    `---以下、ユーザ情報---` +
    `* ユーザ名: ${userinfo.follower.displayName ?? ""}` +
    `* 記念日: ${userinfo.anniversary?.map(item => item.names.ja).join(", ")}` +
    `* 1年前のユーザのポスト: ${userinfo.lastYearPosts?.[0] ?? "なし"}` +
    `* おみくじの内容(タイトル): ${draw.title}` +
    `* おみくじの内容(特によかった項目TOP3): ${draw.items}` :
    `Today is an anniversary. Celebrate the user to the fullest!` +
    `**Please output in ${userinfo.langStr}**` +
    `Celebration Rules:` +
    `* Call the user name.` +
    `* If the anniversary is a common one (New Year's Day, New Year's Eve, etc.), briefly explain the origin of the anniversary.` +
    `* If there are two or more anniversaries, mention each one.` +
    LAST_YEAR_POST_RULE_EN +
    `* Explain the meaning of the omikuji title.` +
    `* Explain the top 3 items of the omikuji content.` +
    `* Character count must be 600 characters or less.` +
    `\n\n${careNarrativeRules(false, [
      "This is a New Year's greeting, so do not bring up the painful topic. If the health item appears, do not connect it to the user's own illness or condition, and do not say anything will be cured; just wish them calm days.",
    ])}\n${extra}\n` +
    `---User Information Below---` +
    `* User Name: ${userinfo.follower.displayName ?? ""}` +
    `* Anniversary: ${userinfo.anniversary?.map(item => item.names.en).join(", ")}` +
    `* User Posts from a Year Ago: ${userinfo.lastYearPosts?.[0] ?? "None"}` +
    `* Omikuji Title: ${draw.title}` +
    `* Omikuji Content: ${draw.items}`
    ;
}


