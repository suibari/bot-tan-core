import assert from "node:assert/strict";
import test from "node:test";
import { createWeatherSync } from "../src/weatherSync.js";

const silentLogger = {
  info() {},
  warn() {},
};

test("成功した更新だけをキャッシュへ反映し、失敗時は前回値を残す", async () => {
  let weather = "晴れ";
  let attempt = 0;
  const sync = createWeatherSync(
    { setWeather: (value) => { weather = value; } },
    {
      fetchWeather: async () => {
        attempt++;
        if (attempt === 1) throw new Error("timeout");
        return "雨";
      },
      persistWeather: async () => {},
      logger: silentLogger,
    },
  );

  await sync.run();
  assert.equal(weather, "晴れ");

  await sync.run();
  assert.equal(weather, "雨");
});

test("実行中の更新を重複起動しない", async () => {
  let resolveFetch!: (value: string) => void;
  let calls = 0;
  const sync = createWeatherSync(
    { setWeather() {} },
    {
      fetchWeather: () => {
        calls++;
        return new Promise((resolve) => { resolveFetch = resolve; });
      },
      persistWeather: async () => {},
      logger: silentLogger,
    },
  );

  const first = sync.run();
  const second = sync.run();
  assert.equal(calls, 1);
  assert.equal(first, second);

  resolveFetch("曇り");
  await first;
});

test("取れた天気を Nagi 向けに保存し、保存の失敗では手元の値を巻き戻さない", async () => {
  let weather = "";
  const saved: string[] = [];
  const warnings: string[] = [];
  let failSave = false;
  const sync = createWeatherSync(
    { setWeather: (value) => { weather = value; } },
    {
      fetchWeather: async () => (failSave ? "雪" : "雨"),
      persistWeather: async (value) => {
        if (failSave) throw new Error("db down");
        saved.push(value);
      },
      logger: { info() {}, warn: (message: string) => void warnings.push(message) },
    },
  );

  await sync.run();
  assert.deepEqual(saved, ["雨"]);

  failSave = true;
  await sync.run();
  assert.equal(weather, "雪");
  assert.deepEqual(saved, ["雨"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not save for Nagi/);
});
