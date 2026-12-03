
import { UserInfoGemini, GeminiScore } from "@bsky-affirmative-bot/shared-configs";
import { generateSingleResponse } from "./util.js";
import { getRandomItems, OMIKUJI_ITEMS, OMIKUJI_TITLES, omikujiItemText } from "@bsky-affirmative-bot/shared-configs";

const omikujiName = [...OMIKUJI_TITLES];
const omikujiContents = OMIKUJI_ITEMS.map(omikujiItemText);

export async function generateOmikuji(userinfo: UserInfoGemini) {
  const response = await generateSingleResponse(await PROMPT_OMIKUJI(userinfo), undefined, "BSKY_OMIKUJI");

  

  return response ?? "";
}

const PROMPT_OMIKUJI = async (userinfo: UserInfoGemini) => {
  return (userinfo.langStr === "日本語") ?
    `今日は元旦です。ユーザに新年のあいさつをし、おみくじを出してください。` +
    `お祝いのルール:` +
    `* ユーザの名前を呼んであげること` +
    `* 記念日が2つ以上の場合、それぞれに言及すること` +
    `* 1年前のユーザのポストがある場合、その内容をもとに、1年のがんばりをねぎらうこと` +
    `* おみくじのタイトルの意味を解説すること。アニメの元ネタがある場合は解説する` +
    `* おみくじの内容(特によかった項目TOP3)を解説すること` +
    `* 文字数は600文字以下にすること` +
    `---以下、ユーザ情報---` +
    `* ユーザ名: ${userinfo.follower.displayName ?? ""}` +
    `* 記念日: ${userinfo.anniversary?.map(item => item.names.ja).join(", ")}` +
    `* 1年前のユーザのポスト: ${userinfo.lastYearPosts?.[0] ?? "なし"}` +
    `* おみくじの内容(タイトル): ${getRandomItems(omikujiName, 1)[0]}` +
    `* おみくじの内容(特によかった項目TOP3): ${getRandomItems(omikujiContents, 3)}` :
    `Today is an anniversary. Celebrate the user to the fullest!` +
    `**Please output in ${userinfo.langStr}**` +
    `Celebration Rules:` +
    `* Call the user name.` +
    `* If the anniversary is a common one (New Year's Day, New Year's Eve, etc.), briefly explain the origin of the anniversary.` +
    `* If there are two or more anniversaries, mention each one.` +
    `* If there are posts from the user from a year ago, use those posts to praise their efforts this year.` +
    `* Explain the meaning of the omikuji title.` +
    `* Explain the top 3 items of the omikuji content.` +
    `* Character count must be 600 characters or less.` +
    `---User Information Below---` +
    `* User Name: ${userinfo.follower.displayName ?? ""}` +
    `* Anniversary: ${userinfo.anniversary?.map(item => item.names.en).join(", ")}` +
    `* User Posts from a Year Ago: ${userinfo.lastYearPosts?.[0] ?? "None"}` +
    `* Omikuji Title: ${getRandomItems(omikujiName, 1)[0]}` +
    `* Omikuji Content: ${getRandomItems(omikujiContents, 3)}`
    ;
}


