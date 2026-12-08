import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  TrendingRecommender,
  getWeekCycleInfo,
  selectDailyPicks,
} from "../server/lib/trending-recommender.mjs";
import { MarketplaceStore } from "../server/lib/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const HAS_CJK_RE = /[\u4e00-\u9fa5]/;

test("Monday Week Cycle Math & Daily Recommendation Rotation", async (t) => {
  // 1. Monday 08:00 Beijing Time (00:00 UTC) on 2026-12-07
  const mon = getWeekCycleInfo("2026-12-07T00:05:00Z");
  assert.equal(mon.todayKey, "2026-12-07");
  assert.equal(mon.weekdayLabel, "周一");
  assert.equal(mon.isMondayToday, true);
  assert.equal(mon.weekMonday, "2026-12-07");
  assert.equal(mon.weekSunday, "2026-12-13");
  assert.equal(mon.nextMonday, "2026-12-14");
  assert.equal(mon.daysUntilNextMonday, 7);

  // Tuesday 15:25 Beijing Time on 2026-12-08
  const tue = getWeekCycleInfo("2026-12-08T15:25:35+08:00");
  assert.equal(tue.todayKey, "2026-12-08");
  assert.equal(tue.weekdayLabel, "周二");
  assert.equal(tue.isMondayToday, false);
  assert.equal(tue.weekMonday, "2026-12-07");
  assert.equal(tue.weekSunday, "2026-12-13");
  assert.equal(tue.nextMonday, "2026-12-14");
  assert.equal(tue.daysUntilNextMonday, 6);

  // Sunday 23:50 Beijing Time on 2026-12-13 still belongs to week 2026-12-07
  const sun = getWeekCycleInfo("2026-12-13T23:50:00+08:00");
  assert.equal(sun.weekMonday, "2026-12-07");
  assert.equal(sun.daysUntilNextMonday, 1);

  // Next Monday 00:01 Beijing Time on 2026-12-14 rolls over cleanly to new week 2026-12-14!
  const nextMon = getWeekCycleInfo("2026-12-14T00:01:00+08:00");
  assert.equal(nextMon.weekMonday, "2026-12-14");
  assert.equal(nextMon.isMondayToday, true);

  // 2. Validate built-in weekly-trending.json quality & invariants
  const raw = await fs.readFile(path.join(ROOT, "server/data/weekly-trending.json"), "utf8");
  assert.ok(!/\bdsh\b|deepseek\s*harness/i.test(raw), "weekly-trending.json must be brand-clean");
  const dataset = JSON.parse(raw);
  assert.ok(dataset.items.length >= 25, `Expected >= 25 surging items, got ${dataset.items.length}`);
  for (const it of dataset.items) {
    assert.ok(HAS_CJK_RE.test(it.description), `Item ${it.repoId} must have Chinese description`);
    assert.ok(it.weeklyStarGain > 0, `Item ${it.repoId} must have positive 7-day star gain`);
    assert.ok(it.recommendReason && HAS_CJK_RE.test(it.recommendReason));
  }

  // 3. Verify deterministic daily rotation across Mon..Sun & plugin priority
  const crownReposAcrossWeek = new Set();
  for (let d = 0; d < 7; d++) {
    const dayKey = `2026-12-${String(7 + d).padStart(2, "0")}`;
    const picksA = selectDailyPicks({
      pool: dataset.items,
      weekMonday: "2026-12-07",
      dayKey,
      weekdayIndex: d,
      kindFilter: "all",
      rotationOffset: 0,
      count: 6,
    });
    const picksB = selectDailyPicks({
      pool: dataset.items,
      weekMonday: "2026-12-07",
      dayKey,
      weekdayIndex: d,
      kindFilter: "all",
      rotationOffset: 0,
      count: 6,
    });
    assert.equal(picksA.length, 6);
    assert.deepEqual(
      picksA.map((x) => x.uid),
      picksB.map((x) => x.uid),
      "Same day & offset must produce deterministic picks"
    );
    assert.equal(picksA[0].isCrownPick, true);
    assert.equal(picksA[0].kind, "plugin", "Crown pick in 'all' mode must prioritize native plugins");
    crownReposAcrossWeek.add(picksA[0].repoId);
  }
  assert.equal(crownReposAcrossWeek.size, 7, "Mon..Sun should rotate 7 distinct Crown Picks across the week");

  // Rotation offset ("换一批") produces a fresh combination
  const rotated = selectDailyPicks({
    pool: dataset.items,
    weekMonday: "2026-12-07",
    dayKey: "2026-12-08",
    weekdayIndex: 1,
    kindFilter: "all",
    rotationOffset: 1,
    count: 6,
  });
  const baseTue = selectDailyPicks({
    pool: dataset.items,
    weekMonday: "2026-12-07",
    dayKey: "2026-12-08",
    weekdayIndex: 1,
    kindFilter: "all",
    rotationOffset: 0,
    count: 6,
  });
  assert.notDeepEqual(
    rotated.map((x) => x.uid),
    baseTue.map((x) => x.uid),
    "rotationOffset=1 must rotate daily picks"
  );

  // 4. Verify Monday rollover detection (`isMondayUpdateDue`)
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-trend-unit-"));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });
  const store = new MarketplaceStore({ dataDir: tmpDir });
  await store.init();
  const recommender = new TrendingRecommender({ store, translator: null, github: null, catalog: null });
  await recommender.init();

  const sameWeekTs = Date.parse(`${dataset.weekMonday}T12:00:00+08:00`) + 2 * 86400 * 1000;
  assert.equal(recommender.isMondayUpdateDue(sameWeekTs), false, "Should not trigger mid-week");

  const nextWeekMondayTs = Date.parse(`${dataset.nextMonday}T08:01:00+08:00`);
  assert.equal(recommender.isMondayUpdateDue(nextWeekMondayTs), true, "Must trigger on next Monday");
});
