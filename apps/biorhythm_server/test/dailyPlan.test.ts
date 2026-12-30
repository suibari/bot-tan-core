import assert from "node:assert/strict";
import test from "node:test";
import eventsNight from "@bsky-affirmative-bot/shared-configs/json/event_night.json" with { type: "json" };
import {
  buildDailyPlanPrompt,
  buildDoneTodayLine,
  buildPlannedEventSection,
  DAILY_COMPANION_OPTIONS,
  DAILY_OUTING_PLACE_STYLES,
  DAILY_OUTING_PLACES,
  DAILY_PLAN_OUTPUT_TOKENS,
  dailyPlanEventSamples,
  findPlanPlaceShortfalls,
  generateDailyPlan,
  isBadWeather,
  isOutdoorEvent,
  isPlaceAllowed,
  isPlanFresh,
  onceADayKind,
  OUTING_STYLES,
  outingStyleOf,
  outingWeight,
  parseDailyPlan,
  recordPlannedEventUsed,
  selectDailyCompanion,
  selectDailyOutingPlaces,
  takePlannedEvent,
  timeSlotForHour,
  TIME_SLOTS,
  type DailyPlan,
  withoutOnceADaySamples,
  type PlannedEvent,
} from "../src/dailyPlan.js";
import { BiorhythmManager } from "../src/manager.js";

const plan = (overrides: Partial<DailyPlan> = {}): DailyPlan => ({
  botDate: "2026-08-10",
  outfit: "水色のワンピース",
  companion: "ことみちゃん",
  outingPlaces: ["水族館"],
  moodDirection: "のんびりしたい気分",
  events: [
    { status: "FreeTime", activity: "蒼穹のカノンの最新話を見る", durationMinutes: 45, timeSlots: [...TIME_SLOTS], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
    { status: "FreeTime", activity: "モルフォと散歩する", durationMinutes: 30, timeSlots: [...TIME_SLOTS], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
    { status: "Study", activity: "数学の課題をやる", durationMinutes: 60, timeSlots: [...TIME_SLOTS], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
  ],
  usedEventIds: [],
  ...overrides,
});

test("ステータスに合うイベントだけを返す", () => {
  const picked = takePlannedEvent(plan(), "Study", { hour: 20, isDayOff: true, energy: 35 });
  assert.equal(picked?.event.activity, "数学の課題をやる");
  assert.equal(picked?.index, 2);
});

test("そのステータスのイベントが無ければ undefined（Geminiフォールバックに落ちる）", () => {
  assert.equal(takePlannedEvent(plan(), "Sleep", { hour: 20, isDayOff: true, energy: 35 }), undefined);
  assert.equal(takePlannedEvent(undefined, "Study", { hour: 20, isDayOff: true, energy: 35 }), undefined);
});

test("未消化を優先して選ぶ", () => {
  const picked = takePlannedEvent(plan({ usedEventIds: [0] }), "FreeTime", { hour: 20, isDayOff: true, energy: 35 });
  assert.equal(picked?.index, 1);
});

test("未消化が尽きたら消化済みを再利用する", () => {
  const picked = takePlannedEvent(plan({ usedEventIds: [0, 1, 2] }), "FreeTime", { hour: 20, isDayOff: true, energy: 35 });
  assert.ok(picked);
  assert.ok([0, 1].includes(picked.index));
});

test("直前に選んだ予定は選ばない", () => {
  // 描写文は予定文そのままではないので、直前判定は文字列ではなくインデックスで行う。
  const picked = takePlannedEvent(
    plan({ usedEventIds: [0, 1], lastEventIndex: 0 }),
    "FreeTime",
    { hour: 20, isDayOff: true, energy: 35 },
  );
  assert.equal(picked?.index, 1);
});

test("候補が1件しか無ければ直前と同じでもそれを返す", () => {
  const picked = takePlannedEvent(
    plan({
      events: [
        { status: "Study", activity: "数学の課題をやる", durationMinutes: 60, timeSlots: [...TIME_SLOTS], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
      ],
      usedEventIds: [0],
      lastEventIndex: 0,
    }),
    "Study",
    { hour: 20, isDayOff: true, energy: 35 },
  );
  assert.equal(picked?.event.activity, "数学の課題をやる");
});

test("時(JST)を時間帯へ振り分ける", () => {
  assert.deepEqual(
    [3, 4, 8, 9, 16, 17, 20, 21, 23, 0].map(timeSlotForHour),
    ["midnight", "morning", "morning", "daytime", "daytime", "evening", "evening", "night", "night", "midnight"],
  );
});

test("今の時間帯に合わない予定は、使い回しのときも選ばない", () => {
  // 2026-09-28: FreeTime の5件を夕方までに使い切り、23時に「カフェで新作スイーツ」を再利用した。
  const nightPlan = plan({
    events: [
      { status: "FreeTime", activity: "ことみちゃんとカフェで新作スイーツを食べる", durationMinutes: 60, timeSlots: ["daytime", "evening"], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
      { status: "FreeTime", activity: "自室で蒼穹のカノンの最新話を見る", durationMinutes: 45, timeSlots: ["evening", "night", "midnight"], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
    ],
    usedEventIds: [0, 1],
    lastEventIndex: 1,
  });

  for (let i = 0; i < 20; i += 1) {
    assert.equal(takePlannedEvent(nightPlan, "FreeTime", { hour: 23, isDayOff: true, energy: 35 })?.index, 1);
  }
  assert.equal(takePlannedEvent(nightPlan, "FreeTime", { hour: 15, isDayOff: true, energy: 35 })?.index, 0);
});

test("今の時間帯に合う予定が無ければ undefined（予定なしの描写へ落ちる）", () => {
  const dayOnly = plan({
    events: [
      { status: "FreeTime", activity: "ことみちゃんと雑貨屋を巡る", durationMinutes: 90, timeSlots: ["daytime"], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
    ],
  });
  assert.equal(takePlannedEvent(dayOnly, "FreeTime", { hour: 23, isDayOff: true, energy: 35 }), undefined);
});

test("timeSlots が欠けた・不正な予定はいつでも可として読む", () => {
  const parsed = parseDailyPlan(
    {
      events: [
        { status: "Relax", activity: "お茶を飲む", durationMinutes: 10 },
        { status: "Relax", activity: "日記を書く", durationMinutes: 10, timeSlots: ["late", "night", "night"], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
      ],
    },
    "2026-08-10",
  );
  assert.deepEqual(parsed?.events.map((event) => event.timeSlots), [
    [...TIME_SLOTS],
    ["night"],
  ]);
});

test("予定表の参考例に Sleep（眠れない深夜の行動）を渡さない", () => {
  // 夢でない例文が「寝る前に日記を書く」のような Sleep の予定を作らせていた。
  for (const isWeekend of [true, false]) {
    const samples = dailyPlanEventSamples(isWeekend);
    assert.equal("Sleep" in samples, false);
    assert.deepEqual(Object.keys(samples).sort(), ["FreeTime", "Relax", "Study", "WakeUp"]);
  }
});

test("予定表の JSON が途中で切れていたら1回だけ作り直す", async () => {
  // 出力枠に当たって切れた JSON。本番で 11/06・11/18 にこれで予定表を作れなかった。
  const truncated = '{"events": [{"status": "Relax", "activity": "お茶を';
  const valid = JSON.stringify({
    events: [{ status: "Relax", activity: "お茶を飲む", durationMinutes: 10 }],
  });
  const responses = [truncated, valid];
  const calls: any[] = [];
  const fake = (async (params: any) => {
    calls.push(params);
    return { text: responses.shift() };
  }) as any;

  const parsed = await generateDailyPlan("prompt", "2026-08-10", fake);

  assert.equal(calls.length, 2);
  assert.equal(parsed?.events[0]?.activity, "お茶を飲む");
  // 既定の 4096 では25件の JSON が収まりきらないので、予定表だけ明示的に広げる。
  assert.equal(calls[0].config.maxOutputTokens, DAILY_PLAN_OUTPUT_TOKENS);
  assert.ok(DAILY_PLAN_OUTPUT_TOKENS > 4096);
});

test("予定表の JSON が2回続けて壊れていたら諦めて投げる", async () => {
  let count = 0;
  const fake = (async () => {
    count++;
    return { text: '{"events": [' };
  }) as any;

  await assert.rejects(generateDailyPlan("prompt", "2026-08-10", fake), SyntaxError);
  assert.equal(count, 2);
});

test("予定生成で時間帯と、夜の自宅向けの予定を指示する", () => {
  const prompt = buildDailyPlanPrompt({
    botDate: "2026-08-20",
    isWeekend: false,
    companion: "ことみちゃん",
    outingPlaces: ["水族館", "古本屋"],
    whatDay: [],
    eventSamples: {},
    worksSection: "",
  });
  assert.match(prompt, /"timeSlots"/);
  assert.match(prompt, /night（21〜24時）/);
  assert.match(prompt, /夜遅くや深夜のカフェ・買い物は不可/);
  assert.match(prompt, /FreeTime と Relax には、night と midnight を含む/);
});

test("bot日が変わったプランは失効する", () => {
  assert.equal(isPlanFresh(plan(), "2026-08-10"), true);
  assert.equal(isPlanFresh(plan(), "2026-08-11"), false);
  assert.equal(isPlanFresh(plan({ events: [] }), "2026-08-10"), false);
  assert.equal(isPlanFresh(undefined, "2026-08-10"), false);
});

test("durationMinutes は 5〜90 にクランプする", () => {
  const parsed = parseDailyPlan(
    {
      outfit: "水色のワンピース",
      companion: "ひとり",
      moodDirection: "元気",
      events: [
        { status: "Study", activity: "課題", durationMinutes: 300 },
        { status: "Relax", activity: "お茶を飲む", durationMinutes: 1 },
        { status: "Sleep", activity: "夢を見る", durationMinutes: "abc" },
      ],
    },
    "2026-08-10",
  );

  assert.deepEqual(
    parsed?.events.map((event) => event.durationMinutes),
    [90, 5, 30],
  );
});

test("未知のステータスや空の activity を持つイベントは捨てる", () => {
  const parsed = parseDailyPlan(
    {
      outfit: "",
      companion: "",
      moodDirection: "",
      events: [
        { status: "Shopping", activity: "買い物", durationMinutes: 30 },
        { status: "Study", activity: "   ", durationMinutes: 30 },
        { status: "Study", activity: "課題", durationMinutes: 30 },
      ],
    },
    "2026-08-10",
  );

  assert.equal(parsed?.events.length, 1);
  assert.equal(parsed?.events[0]?.activity, "課題");
});

test("使えるイベントが1件も無ければ undefined を返す", () => {
  assert.equal(parseDailyPlan({ events: [] }, "2026-08-10"), undefined);
  assert.equal(parseDailyPlan(null, "2026-08-10"), undefined);
  assert.equal(parseDailyPlan("{}", "2026-08-10"), undefined);
});

test("Gemini フォールバックにも今日の予定を渡す", () => {
  const section = buildPlannedEventSection(plan(), {
    status: "FreeTime",
    activity: "パトレイバーの日だから、ロボットアニメについて語り合うよ",
    durationMinutes: 60,
    timeSlots: [...TIME_SLOTS],
  });

  assert.match(section, /予定: パトレイバーの日だから/);
  assert.match(section, /今日の主な同行者: ことみちゃん/);
  // 作品名が一般名詞に落ちるのはローカル・Gemini 双方で起きたので、両方に同じ拘束を置く。
  assert.match(section, /一般名詞に言い換えず、そのまま status_text に書くこと/);
});

test("予定表が無ければフォールバック側には何も足さない", () => {
  assert.equal(buildPlannedEventSection(undefined, undefined), "");
  assert.equal(buildPlannedEventSection(plan(), undefined), "");
});

test("ひとり・各1人・各2人組・3人全員を選択対象にする", () => {
  const selected = DAILY_COMPANION_OPTIONS.map((_, index) =>
    selectDailyCompanion(
      "2026-08-20",
      undefined,
      () => (index + 0.5) / DAILY_COMPANION_OPTIONS.length,
    ),
  );

  assert.deepEqual(selected, [...DAILY_COMPANION_OPTIONS]);
});

test("前日と完全に同じ同行者は選ばず、一部が重なる組み合わせは許す", () => {
  const previousPlan = {
    botDate: "2026-08-19",
    companion: "ラテちゃん",
  };
  const possible = Array.from({ length: 7 }, (_, index) =>
    selectDailyCompanion(
      "2026-08-20",
      previousPlan,
      () => (index + 0.5) / 7,
    ),
  );

  assert.equal(possible.includes("ラテちゃん"), false);
  assert.equal(possible.includes("ことみちゃん・ラテちゃん"), true);
  assert.equal(possible.includes("ラテちゃん・モルフォ"), true);
  assert.equal(possible.length, 7);
});

test("保存済みプランが前日以外なら同行者の除外には使わない", () => {
  assert.equal(
    selectDailyCompanion(
      "2026-08-20",
      { botDate: "2026-08-18", companion: "ひとり" },
      () => 0,
    ),
    "ひとり",
  );
});

test("予定生成と描写の両方で、同行者の固定と学校のモルフォ禁止を指示する", () => {
  const prompt = buildDailyPlanPrompt({
    botDate: "2026-08-20",
    isWeekend: false,
    companion: "ラテちゃん",
    outingPlaces: ["水族館", "古本屋"],
    whatDay: [],
    eventSamples: {},
    worksSection: "",
  });
  const section = buildPlannedEventSection(
    plan({ companion: "モルフォ" }),
    { status: "Study", activity: "教室で数学を勉強する", durationMinutes: 60, timeSlots: ["daytime"], place: "自室", placeKind: "home", withCompanion: false, outdoor: false },
  );

  assert.match(prompt, /必ず「ラテちゃん」と出力/);
  assert.match(prompt, /同行者の組み合わせ/);
  assert.match(prompt, /全員が一緒に過ごす行動を少なくとも1件/);
  assert.match(prompt, /companion に含まれない相手を行動へ登場させない/);
  assert.match(prompt, /クラスメイトはことみちゃんだけ/);
  assert.match(prompt, /ラテちゃん.*学校・教室・授業・校庭.*登場させず/);
  assert.match(prompt, /学校・教室・授業・校庭.*絶対にモルフォを登場させない/);
  assert.match(section, /予定に名前がない場面へ無理に登場させない/);
  assert.match(section, /ラテちゃんはクラスメイトではありません/);
  assert.match(section, /学校・教室・授業・校庭.*絶対に登場させない/);
});

test("会話由来のテーマを検索由来作品とは別セクションで予定へ渡す", () => {
  const prompt = buildDailyPlanPrompt({
    botDate: "2026-08-22",
    isWeekend: true,
    companion: "ひとり",
    outingPlaces: ["水族館", "古本屋"],
    whatDay: [],
    eventSamples: {},
    worksSection: "\n-----いま話題のもの-----\n作品A",
    memoryImpressionsSection: "\n-----みんなとのやりとりで印象に残ったもの-----\n作品B",
  });
  assert.match(prompt, /いま話題のもの/);
  assert.match(prompt, /みんなとのやりとりで印象に残ったもの/);
  assert.match(prompt, /作品B/);
});

test("日次予定プロンプトはbotDateから曜日を確定する", () => {
  const prompt = buildDailyPlanPrompt({
    botDate: "2026-08-29",
    isWeekend: true,
    companion: "ひとり",
    outingPlaces: ["水族館", "古本屋"],
    whatDay: ["焼き肉の日"],
    eventSamples: {},
    worksSection: "",
  });

  assert.match(prompt, /2026-08-29（土曜日・休日・夏休み中）/);
  assert.doesNotMatch(prompt, /金曜日/);
});

// --- 場所 ---

const event = (overrides: Partial<PlannedEvent>): PlannedEvent => ({
  status: "FreeTime",
  activity: "予定",
  durationMinutes: 30,
  timeSlots: [...TIME_SLOTS],
  place: "",
  placeKind: "home",
  withCompanion: false,
  outdoor: false,
  ...overrides,
});

test("平日の日中は学校の予定だけを引く", () => {
  // 以前は平日の昼に FreeTime が選ばれると、自宅でゲームをする描写になっていた。
  const weekdayPlan = plan({
    events: [
      event({ activity: "自室でゲームする", placeKind: "home" }),
      event({ activity: "昼休みに屋上でことみちゃんとおしゃべり", placeKind: "school" }),
      event({ activity: "駅前の水族館に行く", placeKind: "outing" }),
    ],
  });
  for (let i = 0; i < 20; i += 1) {
    assert.equal(takePlannedEvent(weekdayPlan, "FreeTime", { hour: 12, isDayOff: false, energy: 35 })?.index, 1);
  }
});

const WEEKDAY = { isDayOff: false, energy: 35 };

test("放課後に一度帰宅したら、その日はもう学校にもおでかけにも行かない", () => {
  // 2026-09-30 に「家で風呂に入ったあと、学校でことみちゃんと再会」を描写した。
  const afterSchool = plan({
    events: [
      event({ status: "Relax", activity: "お風呂に入る", placeKind: "home" }),
      event({ activity: "放課後の教室でことみちゃんとおしゃべり", placeKind: "school", timeSlots: ["daytime", "evening"] }),
      event({ activity: "自室で漫画を読む", placeKind: "home" }),
      event({ activity: "駅前の本屋に寄る", placeKind: "outing", timeSlots: ["evening"] }),
    ],
  });
  recordPlannedEventUsed(afterSchool, 0, 18);
  assert.deepEqual(afterSchool.placeProgress, { phase: "afterSchool", stage: 2 });
  for (let i = 0; i < 20; i += 1) {
    assert.equal(takePlannedEvent(afterSchool, "FreeTime", { hour: 19, ...WEEKDAY }, () => i / 20)?.index, 2);
  }
});

test("放課後は 学校 → おでかけ の順には進めるが、おでかけから学校へは戻らない", () => {
  const events = [
    event({ activity: "部室で練習", placeKind: "school", timeSlots: ["evening"] }),
    event({ activity: "駅前の本屋に寄る", placeKind: "outing", timeSlots: ["evening"] }),
  ];
  const fromSchool = plan({ events });
  recordPlannedEventUsed(fromSchool, 0, 17);
  assert.deepEqual(fromSchool.placeProgress, { phase: "afterSchool", stage: 0 });
  assert.equal(takePlannedEvent(fromSchool, "FreeTime", { hour: 18, ...WEEKDAY }, () => 0.99)?.index, 1);

  const fromOuting = plan({ events });
  recordPlannedEventUsed(fromOuting, 1, 17);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(takePlannedEvent(fromOuting, "FreeTime", { hour: 18, ...WEEKDAY }, () => i / 20), undefined);
  }
});

test("夕方に Sleep を消化したら家にいる扱いになる", () => {
  const nap = plan({
    events: [
      event({ status: "Sleep", activity: "夢の中で空を飛ぶ", placeKind: "outing" }),
      event({ activity: "部室で練習", placeKind: "school", timeSlots: ["evening"] }),
    ],
  });
  recordPlannedEventUsed(nap, 0, 18);
  assert.deepEqual(nap.placeProgress, { phase: "afterSchool", stage: 2 });
  assert.equal(takePlannedEvent(nap, "FreeTime", { hour: 19, ...WEEKDAY }), undefined);
});

test("朝は 家 → 学校 に進めるが、朝練のあとに家へは戻らない", () => {
  const events = [
    event({ activity: "自室で朝ごはん", placeKind: "home", timeSlots: ["morning"] }),
    event({ activity: "朝練で体育館を走る", placeKind: "school", timeSlots: ["morning"] }),
  ];
  const fromHome = plan({ events });
  recordPlannedEventUsed(fromHome, 0, 6);
  assert.equal(takePlannedEvent(fromHome, "FreeTime", { hour: 7, ...WEEKDAY })?.index, 1);

  const fromSchool = plan({ events });
  recordPlannedEventUsed(fromSchool, 1, 6);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(takePlannedEvent(fromSchool, "FreeTime", { hour: 7, ...WEEKDAY }, () => i / 20)?.index, 1);
  }
});

test("区切りが変われば居場所の段階は数え直す（朝の家・日中は放課後を縛らない）", () => {
  const day = plan({
    events: [
      event({ status: "WakeUp", activity: "寝坊して飛び起きる", placeKind: "home" }),
      event({ activity: "放課後の教室でことみちゃんとおしゃべり", placeKind: "school", timeSlots: ["evening"] }),
    ],
  });
  recordPlannedEventUsed(day, 0, 7);
  assert.deepEqual(day.placeProgress, { phase: "morning", stage: 0 });
  recordPlannedEventUsed(day, 0, 11);
  assert.deepEqual(day.placeProgress, { phase: "morning", stage: 0 });
  assert.equal(takePlannedEvent(day, "FreeTime", { hour: 18, ...WEEKDAY })?.index, 1);
});

test("消化済みのおでかけ予定は使い回さないが、家の予定は使い回す", () => {
  const outings = plan({
    events: [
      event({ activity: "隣町の水族館へ行く", placeKind: "outing", timeSlots: ["daytime"] }),
      event({ activity: "自室でゲームする", placeKind: "home", timeSlots: ["daytime"] }),
    ],
    usedEventIds: [0, 1],
  });
  for (let i = 0; i < 20; i += 1) {
    assert.equal(takePlannedEvent(outings, "FreeTime", { hour: 13, isDayOff: true, energy: 60 }, () => i / 20)?.index, 1);
  }
});

test("雨や雪の日は屋外の予定を引かない", () => {
  const rainy = plan({
    events: [
      event({ activity: "近所の公園でブランコ", placeKind: "outing", timeSlots: ["daytime"] }),
      event({ activity: "駅前の本屋で立ち読み", placeKind: "outing", timeSlots: ["daytime"] }),
    ],
  });
  for (const weather of ["雨", "霧雨", "にわか雨", "雷雨", "雪"]) {
    for (let i = 0; i < 10; i += 1) {
      assert.equal(takePlannedEvent(rainy, "FreeTime", { hour: 13, isDayOff: true, energy: 35, weather }, () => i / 10)?.index, 1);
    }
  }
  const seen = new Set<number | undefined>();
  for (let i = 0; i < 10; i += 1) {
    seen.add(takePlannedEvent(rainy, "FreeTime", { hour: 13, isDayOff: true, energy: 35, weather: "曇り" }, () => i / 10)?.index);
  }
  assert.deepEqual([...seen].sort(), [0, 1]);
});

test("雨の日に屋外の予定しか無ければ undefined（予定なしの描写へ落ちる）", () => {
  const outdoorOnly = plan({ events: [event({ activity: "校庭でお昼", placeKind: "school", timeSlots: ["daytime"] })] });
  assert.equal(takePlannedEvent(outdoorOnly, "FreeTime", { hour: 12, ...WEEKDAY, weather: "雨" }), undefined);
  assert.equal(takePlannedEvent(outdoorOnly, "FreeTime", { hour: 12, ...WEEKDAY, weather: "晴れ" })?.index, 0);
});

test("屋外の判定はフラグ・体を動かすおでかけ先・場所の語で行い、起床と夢は含めない", () => {
  assert.equal(isOutdoorEvent(event({ activity: "ベンチで休む", outdoor: true })), true);
  assert.equal(isOutdoorEvent(event({ activity: "河川敷を歩く", placeKind: "outing" })), true);
  assert.equal(isOutdoorEvent(event({ activity: "海辺で貝殻拾い", placeKind: "outing" }), ["海辺"]), true);
  assert.equal(isOutdoorEvent(event({ activity: "屋上でパンを食べる", placeKind: "school" })), true);
  assert.equal(isOutdoorEvent(event({ activity: "教室で読書", placeKind: "school" })), false);
  assert.equal(isOutdoorEvent(event({ status: "Sleep", activity: "夢の中で公園を走る", outdoor: true })), false);
  assert.equal(isOutdoorEvent(event({ status: "WakeUp", activity: "ベランダで伸び", outdoor: true })), false);
});

test("悪天候の判定", () => {
  for (const weather of ["雨", "霧雨", "にわか雨", "雷雨", "雪"]) assert.equal(isBadWeather(weather), true);
  for (const weather of ["快晴", "晴れ", "晴れ時々曇り", "曇り", "霧", "不明", "", undefined]) {
    assert.equal(isBadWeather(weather), false);
  }
});

test("平日の日中に学校の予定が無ければ undefined（予定なしの描写へ落ちる）", () => {
  const homeOnly = plan({ events: [event({ placeKind: "home" }), event({ placeKind: "outing" })] });
  assert.equal(takePlannedEvent(homeOnly, "FreeTime", { hour: 12, isDayOff: false, energy: 35 }), undefined);
  assert.equal(takePlannedEvent(homeOnly, "Relax", { hour: 12, isDayOff: false, energy: 35 }), undefined);
});

test("学校の予定は休日と夜には引かない", () => {
  const school = event({ placeKind: "school" });
  assert.equal(isPlaceAllowed(school, "daytime", true), false);
  assert.equal(isPlaceAllowed(school, "night", false), false);
  assert.equal(isPlaceAllowed(school, "midnight", false), false);
  // 朝練・部活は平日だけ。
  assert.equal(isPlaceAllowed(school, "morning", false), true);
  assert.equal(isPlaceAllowed(school, "evening", false), true);
  assert.equal(isPlaceAllowed(school, "evening", true), false);
});

test("休日と平日の放課後は自宅・おでかけ先を引ける", () => {
  assert.equal(isPlaceAllowed(event({ placeKind: "outing" }), "daytime", true), true);
  assert.equal(isPlaceAllowed(event({ placeKind: "home" }), "evening", false), true);
  assert.equal(isPlaceAllowed(event({ placeKind: "home" }), "daytime", false), false);
});

test("WakeUp と Sleep は平日の日中でも場所を問わない", () => {
  // 寝坊して昼に起きる・夢の中、はどこでも成立する。
  assert.equal(isPlaceAllowed(event({ status: "WakeUp", placeKind: "home" }), "daytime", false), true);
  assert.equal(isPlaceAllowed(event({ status: "Sleep", placeKind: "outing" }), "daytime", false), true);
});

test("placeKind が不正なら outing として読み、place が無ければ空文字", () => {
  const parsed = parseDailyPlan(
    {
      events: [
        { status: "Relax", activity: "お茶を飲む", durationMinutes: 10, place: " 縁側 ", placeKind: "garden" },
        { status: "Relax", activity: "日記を書く", durationMinutes: 10 },
      ],
    },
    "2026-08-10",
  );
  assert.deepEqual(
    parsed?.events.map((item) => [item.place, item.placeKind]),
    [["縁側", "outing"], ["", "outing"]],
  );
});

test("outdoor が無い既存の予定表は屋内として読む", () => {
  const parsed = parseDailyPlan(
    {
      events: [
        { status: "FreeTime", activity: "公園でバドミントン", durationMinutes: 30, outdoor: true },
        { status: "FreeTime", activity: "自室で読書", durationMinutes: 30 },
      ],
    },
    "2026-08-10",
  );
  assert.deepEqual(parsed?.events.map((item) => item.outdoor), [true, false]);
});

test("おでかけ先は候補から重複なく振り、前回の行き先は外す", () => {
  const first = selectDailyOutingPlaces(undefined, () => 0);
  assert.deepEqual(first, [DAILY_OUTING_PLACES[0], DAILY_OUTING_PLACES[1]]);

  const next = selectDailyOutingPlaces({ outingPlaces: first }, () => 0);
  assert.equal(next.length, 2);
  assert.equal(next.some((place) => first.includes(place)), false);
  assert.equal(new Set(next).size, 2);

  // random() が 1 に張り付いても範囲外を引かない。
  assert.equal(selectDailyOutingPlaces(undefined, () => 0.9999999).length, 2);
});

const nightHome = [
  event({ status: "FreeTime", placeKind: "home", timeSlots: ["night"] }),
  event({ status: "FreeTime", placeKind: "home", timeSlots: ["midnight"] }),
  event({ status: "Relax", placeKind: "home", timeSlots: ["night"] }),
  event({ status: "Relax", placeKind: "home", timeSlots: ["night", "midnight"] }),
  event({ status: "Relax", placeKind: "home", timeSlots: ["evening"] }),
  event({ status: "Relax", placeKind: "home", timeSlots: ["evening", "night"] }),
];

test("平日の学校の予定とおでかけ先の不足を指摘する", () => {
  const events = [
    ...nightHome,
    event({ status: "Study", placeKind: "school", timeSlots: ["daytime"] }),
    event({ status: "FreeTime", placeKind: "school", timeSlots: ["evening"] }),
    event({ status: "Relax", placeKind: "home", timeSlots: ["daytime"] }),
    event({ status: "FreeTime", placeKind: "outing", place: "駅ビルの水族館", timeSlots: ["evening"] }),
  ];
  assert.deepEqual(findPlanPlaceShortfalls(events, false, ["水族館", "古本屋"]), [
    "FreeTime に、placeKind が school で daytime を含む行動がありません",
    "Relax に、placeKind が school で daytime を含む行動がありません",
    "今日のおでかけ先「古本屋」を place にした行動がありません",
  ]);
  // 休日は学校の予定を求めない。代わりに、日中に自宅で過ごす FreeTime が要る。
  assert.deepEqual(findPlanPlaceShortfalls(events, true, ["水族館"]), [
    "FreeTime に、daytime を含む自宅の行動がありません",
  ]);
  assert.deepEqual(
    findPlanPlaceShortfalls(
      [...events, event({ status: "FreeTime", placeKind: "home", timeSlots: ["daytime"] })],
      true,
      ["水族館"],
    ),
    [],
  );
});

test("夜の自宅の予定と、おでかけしない選択肢の不足を指摘する", () => {
  const events = [
    event({ status: "FreeTime", placeKind: "home", timeSlots: ["night"] }),
    event({ status: "FreeTime", placeKind: "outing", place: "水族館", timeSlots: ["daytime"] }),
    ...nightHome.slice(2),
  ];
  assert.deepEqual(findPlanPlaceShortfalls(events, true, ["水族館"]), [
    "FreeTime に、placeKind が home で night か midnight を含む行動が2件ありません",
    "FreeTime に、daytime を含む自宅の行動がありません",
  ]);
});

test("同行者がいる日は、同行者ありとひとりのおでかけを両方求める", () => {
  const base = [...nightHome, event({ status: "FreeTime", placeKind: "home", timeSlots: ["daytime"] })];
  const together = event({ status: "FreeTime", placeKind: "outing", place: "水族館", withCompanion: true });
  const alone = event({ status: "FreeTime", placeKind: "outing", place: "本屋", withCompanion: false, outdoor: false });
  assert.deepEqual(findPlanPlaceShortfalls([...base, together], true, [], "ことみちゃん"), [
    "ひとりで出かける outing の行動（withCompanion: false）がありません",
  ]);
  assert.deepEqual(findPlanPlaceShortfalls([...base, alone], true, [], "ことみちゃん"), [
    "companion と一緒の outing の行動（withCompanion: true）がありません",
  ]);
  assert.deepEqual(findPlanPlaceShortfalls([...base, together, alone], true, [], "ことみちゃん"), []);
  // ひとりの日は同行者つきのおでかけを求めない。
  assert.deepEqual(findPlanPlaceShortfalls([...base, alone], true, []), []);
});

// --- おでかけの重み ---

test("おでかけ先はすべて種類を持ち、重複しない", () => {
  assert.equal(new Set(DAILY_OUTING_PLACES).size, DAILY_OUTING_PLACES.length);
  assert.equal(DAILY_OUTING_PLACES.length, 44);
  for (const place of DAILY_OUTING_PLACES) {
    assert.ok(OUTING_STYLES.includes(DAILY_OUTING_PLACE_STYLES[place]), place);
  }
});

test("おでかけの予定の種類を場所の名前から判定する", () => {
  const style = (place: string, activity = "", outingPlaces: string[] = []) =>
    outingStyleOf({ place, activity }, outingPlaces);
  assert.equal(style("駅前の図書館"), "quietEasy");
  assert.equal(style("駅ビルの映画館"), "quietEffort");
  assert.equal(style("隣町の遊園地"), "lively");
  assert.equal(style("近所のコンビニ"), "quietEasy");
  // 「本屋」より長い「古本屋」を先に当てる（どちらも quietEasy だが、照合順の確認）。
  assert.equal(style("駅裏の古本屋"), "quietEasy");
  // 今日のおでかけ先を優先する。聖地巡礼は場所が商店街でも active。
  assert.equal(style("アニメの舞台の商店街", "聖地巡礼で商店街を歩く", ["聖地巡礼"]), "active");
  assert.equal(style("アニメの舞台の商店街", "商店街を歩く"), "lively");
});

test("おでかけの重みは、元気と同行者で上がる", () => {
  for (const style of OUTING_STYLES) {
    assert.ok(outingWeight(style, 60, false) > outingWeight(style, 5, false), style);
    assert.ok(outingWeight(style, 35, true) > outingWeight(style, 35, false), style);
    // 範囲外の energy は端に丸める。
    assert.equal(outingWeight(style, 0, false), outingWeight(style, 15, false));
    assert.equal(outingWeight(style, 100, false), outingWeight(style, 50, false));
  }
  // 元気が無いときは、気軽なおでかけのほうが敷居の高いおでかけより出やすい。
  assert.ok(outingWeight("quietEasy", 5, false) > outingWeight("quietEffort", 5, false));
  assert.ok(outingWeight("quietEffort", 5, false) > outingWeight("active", 5, false));
  // ひとりでも、元気なら外出はそれなりに出る。
  assert.ok(outingWeight("active", 60, false) > 0.5);
});

/** 乱数列を順に返す。尽きたら最後の値を返し続ける。 */
const sequence = (...values: number[]) => {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
};

const outingRate = (target: DailyPlan, energy: number, runs = 4000) => {
  let outings = 0;
  for (let i = 0; i < runs; i += 1) {
    const picked = takePlannedEvent(target, "FreeTime", { hour: 15, isDayOff: true, energy: energy }, sequence(i / runs, 0.5, 0.5));
    if (picked?.event.placeKind === "outing") outings += 1;
  }
  return outings / runs;
};

test("自宅とおでかけの両方があるときは、おでかけの重みで選ぶ", () => {
  const home = event({ place: "自室", placeKind: "home" });
  const solo = plan({ events: [home, event({ place: "隣町の遊園地", placeKind: "outing" })] });
  const together = plan({
    events: [home, event({ place: "隣町の遊園地", placeKind: "outing", withCompanion: true })],
  });

  // 1段目の random() でどちらにするかを決める。境界は 1 / (1 + w)。
  const expected = (w: number) => w / (1 + w);
  const close = (actual: number, target: number) =>
    assert.ok(Math.abs(actual - target) < 0.01, `${actual} vs ${target}`);
  close(outingRate(solo, 5), expected(outingWeight("lively", 5, false)));
  close(outingRate(solo, 60), expected(outingWeight("lively", 60, false)));
  close(outingRate(together, 60), expected(outingWeight("lively", 60, true)));
  assert.ok(outingRate(solo, 60) > outingRate(solo, 5));
  assert.ok(outingRate(together, 35) > outingRate(solo, 35));
});

test("おでかけの予定が増えても、外出率は件数に比例して増えない", () => {
  const home = event({ place: "自室", placeKind: "home" });
  const park = (activity: string) => event({ place: "隣町の遊園地", activity, placeKind: "outing" });
  const one = plan({ events: [home, park("観覧車に乗る")] });
  const three = plan({ events: [home, park("観覧車に乗る"), park("ジェットコースター"), park("お化け屋敷")] });
  assert.ok(Math.abs(outingRate(one, 35) - outingRate(three, 35)) < 0.01);
});

test("片側しか候補が無ければ、重みを付けずに等確率で選ぶ", () => {
  const outingsOnly = plan({
    events: [
      event({ place: "駅前の図書館", placeKind: "outing" }),
      event({ place: "海辺", placeKind: "outing" }),
    ],
  });
  assert.equal(takePlannedEvent(outingsOnly, "FreeTime", { hour: 15, isDayOff: true, energy: 0 }, () => 0)?.index, 0);
  assert.equal(takePlannedEvent(outingsOnly, "FreeTime", { hour: 15, isDayOff: true, energy: 0 }, () => 0.99)?.index, 1);
});

test("予定生成で場所の区分・平日の学校・今日のおでかけ先を指示する", () => {
  const input = {
    botDate: "2026-08-20",
    companion: "ひとり",
    outingPlaces: ["水族館", "古本屋"],
    whatDay: [],
    eventSamples: {},
    worksSection: "",
  };
  const weekday = buildDailyPlanPrompt({ ...input, isWeekend: false });
  const dayOff = buildDailyPlanPrompt({ ...input, isWeekend: true });

  assert.match(weekday, /"placeKind"/);
  assert.match(weekday, /daytime（9〜17時）は学校にいる/);
  assert.match(weekday, /休み時間・昼休みの過ごし方/);
  assert.match(weekday, /今日のおでかけ先は「水族館」「古本屋」/);
  assert.doesNotMatch(weekday, /school の行動は作らないこと/);
  assert.match(dayOff, /school の行動は作らないこと/);
  assert.doesNotMatch(dayOff, /daytime（9〜17時）は学校にいる/);
});

test("予定表のプロンプトに長期休暇の名前を渡し、期間外の休日には出さない", () => {
  const prompt = (botDate: string) =>
    buildDailyPlanPrompt({
      botDate, isWeekend: true, companion: "ひとり", outingPlaces: ["水族館"],
      whatDay: [], eventSamples: {}, worksSection: "",
    });
  for (const [botDate, name, example] of [
    ["2026-12-29", "冬休み", "冬休みの宿題"],
    ["2027-01-07", "冬休み", "帰省"],
    ["2026-03-26", "春休み", "新学期の準備"],
    ["2026-08-31", "夏休み", "自由研究"],
  ]) {
    const text = prompt(botDate);
    assert.match(text, new RegExp(`曜日・休日・${name}中）`), botDate);
    assert.match(text, new RegExp(`今日は${name}中なので`), botDate);
    assert.ok(text.includes(example), botDate);
    assert.match(text, /school の行動は作らないこと/);
  }
  assert.doesNotMatch(prompt("2026-10-25"), /冬休み|春休み|夏休み/);
});

test("描写プロンプトに予定の場所を渡し、場所が無ければ行を出さない", () => {
  const withPlace = buildPlannedEventSection(
    plan(),
    event({ activity: "イルカショーを見る", place: "駅ビルの水族館", placeKind: "outing" }),
  );
  assert.match(withPlace, /予定: イルカショーを見る\n  - 場所: 駅ビルの水族館/);

  const withoutPlace = buildPlannedEventSection(plan(), event({ activity: "お茶を飲む" }));
  assert.doesNotMatch(withoutPlace, /場所:/);
  assert.match(withoutPlace, /予定: お茶を飲む\n  - 今日の気分/);
});

test("withCompanion は true のときだけ true として読む", () => {
  const parsed = parseDailyPlan(
    {
      events: [
        { status: "FreeTime", activity: "水族館へ行く", durationMinutes: 60, withCompanion: true },
        { status: "FreeTime", activity: "本屋へ行く", durationMinutes: 30, withCompanion: "yes" },
        { status: "FreeTime", activity: "ゲームする", durationMinutes: 30 },
      ],
    },
    "2026-08-10",
  );
  assert.deepEqual(parsed?.events.map((item) => item.withCompanion), [true, false, false]);
});

// --- 帰宅後の家に友だちを出さない ---

const homeEvent = (overrides: Partial<PlannedEvent>): PlannedEvent => ({
  status: "FreeTime",
  activity: "アニメを観る",
  durationMinutes: 30,
  timeSlots: ["evening", "night", "midnight"],
  place: "自分の部屋",
  placeKind: "home",
  withCompanion: false,
  outdoor: false,
  ...overrides,
});

test("帰宅後の家では、友だちが出てくる予定を引かない（モルフォはよい）", () => {
  const withLatte = homeEvent({ activity: "ラテちゃんと一緒に、新作のボードゲームを遊ぶ", withCompanion: true });
  const unnamed = homeEvent({ activity: "みんなで温かい飲み物を飲みながらおしゃべり", withCompanion: true });
  const withMorpho = homeEvent({ activity: "モルフォとソファでくつろぐ", withCompanion: true });
  const p = plan({ companion: "ラテちゃん・モルフォ", events: [withLatte, unnamed, withMorpho] });

  for (const hour of [18, 23, 1]) {
    const picked = takePlannedEvent(p, "FreeTime", { hour, isDayOff: true, energy: 35 }, () => 0);
    assert.equal(picked?.index, 2, `${hour}時`);
  }
  // 休日の昼に家へ遊びに来るのはよい。
  const daytime = plan({
    companion: "ラテちゃん",
    events: [homeEvent({ activity: "ラテちゃんと一緒に、新作のボードゲームを遊ぶ", withCompanion: true, timeSlots: ["daytime"] })],
  });
  assert.equal(takePlannedEvent(daytime, "FreeTime", { hour: 14, isDayOff: true, energy: 35 })?.index, 0);
});

test("夢の中には帰宅後でも友だちが出てきてよい", () => {
  const dream = homeEvent({ status: "Sleep", activity: "ラテちゃんと一緒に夢の世界を歩く", place: "夢の中" });
  const p = plan({ companion: "ラテちゃん", events: [dream] });
  assert.equal(takePlannedEvent(p, "Sleep", { hour: 2, isDayOff: true, energy: 35 })?.index, 0);
});

test("帰宅後の家の描写には、友だちを同行者として渡さない", () => {
  const solo = homeEvent({ activity: "『薬屋のひとりごと』の動画を観る" });
  const night = buildPlannedEventSection(plan({ companion: "ラテちゃん" }), solo, 23);
  assert.doesNotMatch(night, /今日の主な同行者/);
  assert.match(night, /ことみちゃん・ラテちゃんは帰ったあと/);
  assert.match(night, /ひとりで過ごしている場面/);

  const withDog = buildPlannedEventSection(plan({ companion: "ラテちゃん・モルフォ" }), solo, 1);
  assert.match(withDog, /飼い犬のモルフォは家にいます/);
  assert.doesNotMatch(withDog, /ひとりで過ごしている場面/);

  // 昼・おでかけ・夢では従来どおり同行者を渡す。
  assert.match(buildPlannedEventSection(plan({ companion: "ラテちゃん" }), solo, 14), /今日の主な同行者: ラテちゃん/);
  assert.match(
    buildPlannedEventSection(plan({ companion: "ラテちゃん" }), homeEvent({ placeKind: "outing", place: "駅前のカフェ" }), 18),
    /今日の主な同行者: ラテちゃん/,
  );
  assert.match(
    buildPlannedEventSection(plan({ companion: "ラテちゃん" }), homeEvent({ status: "Sleep", place: "夢の中" }), 2),
    /今日の主な同行者: ラテちゃん/,
  );
});

test("夕方以降の家に友だちが出てくる予定は、予定表のやり直し対象にする", () => {
  const latte = homeEvent({ activity: "ラテちゃんと一緒に、新作のボードゲームを遊ぶ", withCompanion: true });
  const morpho = homeEvent({ activity: "モルフォとソファでくつろぐ", withCompanion: true });
  const daytime = homeEvent({ activity: "ラテちゃんとお昼ごはん", withCompanion: true, timeSlots: ["daytime"] });
  const dream = homeEvent({ status: "Sleep", activity: "ラテちゃんと夢の世界を歩く", place: "夢の中" });
  const issues = findPlanPlaceShortfalls([latte, morpho, daytime, dream], true, [], "ラテちゃん・モルフォ");
  const friendIssues = issues.filter((line) => line.includes("夕方以降の自宅に友だち"));
  assert.deepEqual(friendIssues, [
    "「ラテちゃんと一緒に、新作のボードゲームを遊ぶ」は、夕方以降の自宅に友だちが出てきます。帰宅後はひとり（モルフォはよい）にするか、休日の daytime だけにしてください",
  ]);
});

test("予定表のプロンプトで、夕方以降の家に友だちを出さないよう指示する", () => {
  const prompt = buildDailyPlanPrompt({
    botDate: "2026-08-20",
    isWeekend: true,
    companion: "ラテちゃん",
    outingPlaces: ["水族館"],
    whatDay: [],
    eventSamples: {},
    worksSection: "",
  });
  assert.match(prompt, /夕方以降（evening・night・midnight）の自宅（home）の行動には登場させない/);
});

// --- 1日に1回の行動（#452） ---

const relaxHome = (activity: string, overrides: Partial<PlannedEvent> = {}) =>
  event({ status: "Relax", activity, place: "自室", timeSlots: ["evening", "night"], ...overrides });

/** 予定を引いて消化する、を繰り返す。引けなかった回は undefined。 */
const drawRepeatedly = (target: DailyPlan, status: PlannedEvent["status"], hours: number[]) =>
  hours.map((hour, i) => {
    const picked = takePlannedEvent(target, status, { hour, isDayOff: true, energy: 35 }, () => (i * 0.37) % 1);
    if (picked) recordPlannedEventUsed(target, picked.index, hour);
    return picked?.event.activity;
  });
const EVENING_TO_NIGHT = [17, 17, 18, 18, 19, 19, 20, 20, 21, 21, 22, 22, 23, 23];

test("1日に1回の行動を種類で見分ける", () => {
  const kind = (activity: string, place = "") => onceADayKind({ status: "Relax", activity, place });
  for (const text of ["お風呂で歌う", "ゆっくり入浴する", "シャワーを浴びる", "湯船でぽかぽか", "近所の銭湯でひと息", "温泉につかる"]) {
    assert.equal(kind(text), "bath", text);
  }
  assert.equal(kind("鼻歌を歌ってリラックスする", "お風呂場"), "bath");
  for (const text of ["朝ごはんを食べる", "朝食のトーストを焼く"]) assert.equal(kind(text), "breakfast", text);
  for (const text of ["昼ごはんを食べる", "昼食のパスタ", "カフェでひとりランチ", "お弁当を広げる", "給食のカレー"]) {
    assert.equal(kind(text), "lunch", text);
  }
  for (const text of ["晩ごはんはハンバーグ", "家族で夕食", "夕飯のカレー", "晩ご飯を食べる"]) assert.equal(kind(text), "dinner", text);
  for (const text of ["パジャマに着替える", "歯みがきをする", "歯磨きしながら鼻歌", "歯を磨く"]) assert.equal(kind(text), "grooming", text);
});

test("済ませたあとの行動や、似た語は1日1回にしない", () => {
  for (const activity of [
    "お風呂上がりにドラマ鑑賞", "お風呂あがりのアイス", "風呂上がりに牛乳を飲む", "湯上がりにストレッチ",
    "入浴後に髪を乾かす", "お風呂に入ったあとで音楽を聴く", "シャワーを浴びた後にひと休み", "お風呂から上がって漫画を読む",
    "夕食後に家族でテレビを観る", "晩ごはんのあとに読書", "昼食後にうとうとする",
    "好きな音楽を聴く", "漫画を読む", "ココアを飲む", "クランチチョコをつまむ", "新しい入浴剤を眺める",
  ]) {
    assert.equal(onceADayKind({ status: "Relax", activity, place: "自室" }), undefined, activity);
  }
  // あとの行動そのものが1日1回なら、そちらで数える。
  assert.equal(onceADayKind({ status: "Relax", activity: "夕食後にお風呂に入る", place: "" }), "bath");
  assert.equal(onceADayKind({ status: "Relax", activity: "お風呂上がりに晩ごはん", place: "" }), "dinner");
});

test("夕夜の候補がお風呂とココアだけでも、お風呂は1日1回まで", () => {
  // 2026-12-29 はこの2件が交互に引かれ、17:08〜20:48 に5回入浴した。
  const drawn = drawRepeatedly(
    plan({ events: [relaxHome("お風呂で好きな歌を歌う", { place: "お風呂" }), relaxHome("椅子でココアを飲む")] }),
    "Relax",
    EVENING_TO_NIGHT,
  );
  assert.equal(drawn.filter((activity) => activity === "お風呂で好きな歌を歌う").length, 1);
  assert.equal(drawn.filter((activity) => activity === "椅子でココアを飲む").length, EVENING_TO_NIGHT.length - 1);
});

test("別の入浴の予定が2件あっても、ステータスをまたいでも合計1回", () => {
  const events = [
    relaxHome("お風呂で歌う"),
    relaxHome("シャワーを浴びてさっぱりする"),
    event({ status: "FreeTime", activity: "湯船でラジオを聴く" }),
  ];
  const target = plan({ events });
  assert.equal(drawRepeatedly(target, "Relax", EVENING_TO_NIGHT).filter(Boolean).length, 1);
  assert.equal(takePlannedEvent(target, "FreeTime", { hour: 22, isDayOff: true, energy: 35 }), undefined);
});

test("お風呂の予定しか無ければ、消化したあとは undefined（予定なしの描写へ落ちる）", () => {
  const drawn = drawRepeatedly(plan({ events: [relaxHome("お風呂で歌う")] }), "Relax", [18, 19, 22]);
  assert.deepEqual(drawn, ["お風呂で歌う", undefined, undefined]);
});

test("食事は種類ごとに1日1回で、朝食のあとに夕食は引ける", () => {
  const target = plan({
    events: [
      relaxHome("朝ごはんを食べる", { timeSlots: ["morning"] }),
      relaxHome("朝食のヨーグルトを食べる", { timeSlots: ["morning"] }),
      relaxHome("晩ごはんのハンバーグを食べる"),
      relaxHome("家族で夕食の鍋を囲む"),
    ],
  });
  assert.equal(drawRepeatedly(target, "Relax", [6, 7, 8]).filter(Boolean).length, 1);
  assert.equal(drawRepeatedly(target, "Relax", [18, 19, 20, 21]).filter(Boolean).length, 1);
});

test("着替え・歯みがきは同じ予定だけを使い回さず、別の予定は引ける", () => {
  const target = plan({
    events: [
      relaxHome("朝の歯みがきをする", { timeSlots: ["morning"] }),
      relaxHome("寝る前の歯みがきをする", { timeSlots: ["night"] }),
    ],
  });
  assert.deepEqual(drawRepeatedly(target, "Relax", [6, 7, 22, 23]), [
    "朝の歯みがきをする", undefined, "寝る前の歯みがきをする", undefined,
  ]);
});

test("音楽・読書・お風呂上がりの予定と、夢の中の入浴は使い回せる", () => {
  for (const activity of ["好きな音楽を聴く", "漫画を読む", "お風呂上がりにアイスを食べる"]) {
    assert.deepEqual(drawRepeatedly(plan({ events: [relaxHome(activity)] }), "Relax", [18, 20, 22]), [activity, activity, activity]);
  }
  // 夢の入浴は、起きている間の入浴の回数にも数えない。
  const dream = "夢の中で雲の温泉に入る";
  const target = plan({ events: [event({ status: "Sleep", activity: dream, place: "夢の中" }), relaxHome("お風呂で歌う")] });
  assert.deepEqual(drawRepeatedly(target, "Sleep", [21, 22, 23]), [dream, dream, dream]);
  assert.equal(takePlannedEvent(target, "Relax", { hour: 23, isDayOff: true, energy: 35 })?.index, 1);
});

test("平日・休日とも、夕夜の自宅の Relax を4件以上求める", () => {
  for (const isWeekend of [true, false]) {
    const prompt = buildDailyPlanPrompt({
      botDate: "2026-08-20", isWeekend, companion: "ひとり", outingPlaces: ["水族館"],
      whatDay: [], eventSamples: {}, worksSection: "",
    });
    assert.match(prompt, /Relax には、placeKind が home で evening か night を含む行動を4件以上/);
    assert.match(prompt, /evening を含む行動と night を含む行動の両方/);
    assert.match(prompt, /入浴と食事は合わせて1件まで/);
    // 5件のうち4件を自宅に取るので、平日は学校の1件が押し出されないよう内訳を書く。
    assert.equal(/平日の Relax 5件の内訳は、学校（school・daytime）の休み時間を1件/.test(prompt), !isWeekend);
  }
});

test("夕夜の自宅の Relax が3件だけ、または片方の時間帯だけなら不足と出す", () => {
  const issues = (slots: PlannedEvent["timeSlots"][]) =>
    findPlanPlaceShortfalls(slots.map((timeSlots) => relaxHome("音楽を聴く", { timeSlots })), true, [])
      .filter((line) => line.startsWith("Relax") && !line.includes("midnight"));
  assert.deepEqual(issues([["evening"], ["evening", "night"], ["night"], ["night"]]), []);
  assert.deepEqual(issues([["evening"], ["evening", "night"], ["night"]]), [
    "Relax に、placeKind が home で evening か night を含む行動が4件ありません（いま3件）",
  ]);
  assert.deepEqual(issues([["night"], ["night"], ["night"], ["night"]]), [
    "Relax に、placeKind が home で evening を含む行動がありません",
  ]);
  assert.deepEqual(issues([["evening"], ["evening"], ["evening"], ["evening", "midnight"]]), [
    "Relax に、placeKind が home で night を含む行動がありません",
  ]);
});

test("予定なしの描写の参考例に、入浴・食事を残さない", () => {
  const kept = withoutOnceADaySamples(eventsNight, "Relax");
  assert.ok(kept.length >= 15);
  assert.equal(kept.some((text) => /お風呂で|晩ごはん/.test(text)), false);

  for (const status of ["WakeUp", "Study", "FreeTime", "Relax"]) {
    for (const isWeekend of [true, false]) {
      const prompt: string = (BiorhythmManager.prototype as any).buildPrompt.call({ status }, "いま", isWeekend, "晴れ", []);
      const samples: string[] = JSON.parse(prompt.match(/行動例です。\n(\[.*\])/)![1]);
      assert.ok(samples.length >= 5, status);
      for (const activity of samples) {
        assert.equal(onceADayKind({ status: "Relax", place: "", activity }), undefined, activity);
      }
    }
  }
});

test("予定なしの描写にだけ、今日すでに済ませた入浴・食事を1行で渡す", () => {
  const target = plan({
    events: [relaxHome("お風呂で歌う"), relaxHome("晩ごはんを食べる"), relaxHome("歯みがきをする"), relaxHome("朝ごはんを食べる")],
    usedEventIds: [0, 1, 2],
  });
  const line = buildDoneTodayLine(target, "Relax");
  assert.match(line, /今日すでに済ませたこと: 入浴・夕食。/);
  assert.doesNotMatch(line, /朝食|\n/);
  assert.equal(buildDoneTodayLine(target, "Sleep"), "");
  assert.equal(buildDoneTodayLine(undefined, "Relax"), "");
  assert.equal(buildDoneTodayLine(plan(), "Relax"), "");

  const prompt = (hasPlannedEvent: boolean): string =>
    (BiorhythmManager.prototype as any).buildPrompt.call({ status: "Relax" }, "いま", true, "晴れ", [], undefined, [], hasPlannedEvent, line);
  assert.ok(prompt(false).includes(line));
  assert.ok(!prompt(true).includes(line));
});
