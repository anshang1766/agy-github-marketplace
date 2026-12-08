#!/usr/bin/env node
/**
 * Builds & updates `server/data/weekly-trending.json`, `docs/weekly-trending.json`,
 * and `server/data/star-history-snapshot.json`.
 *
 * Runs automatically every Monday at 00:00 UTC (08:00 Beijing Time) via GitHub Actions
 * (`.github/workflows/weekly-trending-update.yml`) or locally via `npm run build:trending`.
 */

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CatalogRegistry } from "../server/lib/catalog-sync.mjs";
import { GitHubClient } from "../server/lib/github-client.mjs";
import { MarketplaceStore } from "../server/lib/store.mjs";
import { DescriptionTranslator, hasChinese } from "../server/lib/translator.mjs";
import { computeLiveWeeklyTrendingDataset } from "../server/lib/trending-recommender.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const OUT_SERVER_TRENDING = path.join(ROOT, "server", "data", "weekly-trending.json");
const OUT_DOCS_TRENDING = path.join(ROOT, "docs", "weekly-trending.json");
const STAR_SNAPSHOT_FILE = path.join(ROOT, "server", "data", "star-history-snapshot.json");
const ZH_OVERRIDES_FILE = path.join(ROOT, "server", "data", "zh-translations.json");
const DAY_MS = 24 * 60 * 60 * 1000;

async function main() {
  const tmpDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-build-trending-"));
  try {
    const store = new MarketplaceStore({ dataDir: tmpDataDir });
    await store.init();

    const localPluginDataCache = path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "plugin_data",
      "agy-github-marketplace",
      "translations-cache.json"
    );
    if (existsSync(localPluginDataCache)) {
      await fs
        .copyFile(localPluginDataCache, path.join(tmpDataDir, "translations-cache.json"))
        .catch(() => {});
    }

    const translator = new DescriptionTranslator({ dataDir: tmpDataDir });
    await translator.init();
    const github = new GitHubClient({ store });
    const catalog = new CatalogRegistry({ store, translator, github });
    await catalog.init();

    // Load curated zh-translations.json map by uid / repoId
    let zhByKey = {};
    if (existsSync(ZH_OVERRIDES_FILE)) {
      try {
        zhByKey = JSON.parse(await fs.readFile(ZH_OVERRIDES_FILE, "utf8")) || {};
      } catch {
        zhByKey = {};
      }
    }

    // Load multi-week snapshot history and select baseline snapshot >= 3 days old (closest to 7 days ago)
    let existingSnapshots = [];
    let previousSnapshotStars = {};
    if (existsSync(STAR_SNAPSHOT_FILE)) {
      try {
        const prev = JSON.parse(await fs.readFile(STAR_SNAPSHOT_FILE, "utf8"));
        if (Array.isArray(prev?.snapshots)) {
          existingSnapshots = prev.snapshots;
          const now = Date.now();
          const targetTs = now - 7 * DAY_MS;
          const older = existingSnapshots.filter((s) => {
            const ts = Date.parse(s?.recordedAt || "");
            return Number.isFinite(ts) && now - ts >= 3 * DAY_MS;
          });
          if (older.length > 0) {
            let best = older[0];
            for (const s of older) {
              if (
                Math.abs(Date.parse(s.recordedAt) - targetTs) <
                Math.abs(Date.parse(best.recordedAt) - targetTs)
              ) {
                best = s;
              }
            }
            previousSnapshotStars = best.stars || {};
          }
        }
      } catch {
        existingSnapshots = [];
      }
    }

    console.log("[trending] Computing 7-day GitHub Star Surge dataset...");
    const { dataset, snapshotStars } = await computeLiveWeeklyTrendingDataset({
      github,
      translator,
      catalogItems: catalog.getAllItems(),
      previousSnapshotStars,
    });

    if (!dataset.items.length) {
      throw new Error("Generated 0 trending items; aborting overwrite to preserve existing dataset.");
    }

    // Apply any exact uid/repoId Chinese curated descriptions from zh-translations.json
    for (const item of dataset.items) {
      const override =
        zhByKey[item.uid] ||
        zhByKey[`plugin:${item.repoId}`] ||
        zhByKey[`skill:${item.repoId}`] ||
        zhByKey[item.repoId];
      if (override && hasChinese(override)) {
        item.description = override;
      }
    }

    const nonZh = dataset.items.filter((x) => !hasChinese(x.description));
    if (nonZh.length > 0) {
      throw new Error(`Found ${nonZh.length} items without Chinese descriptions.`);
    }

    const jsonText = JSON.stringify(dataset, null, 2) + "\n";
    await fs.mkdir(path.dirname(OUT_SERVER_TRENDING), { recursive: true });
    await fs.mkdir(path.dirname(OUT_DOCS_TRENDING), { recursive: true });
    await fs.writeFile(OUT_SERVER_TRENDING, jsonText, "utf8");
    await fs.writeFile(OUT_DOCS_TRENDING, jsonText, "utf8");

    // Persist rolling weekly snapshots (up to 8 weeks, deduplicated by weekMonday)
    const nextSnapshots = [
      ...existingSnapshots.filter((s) => s?.weekMonday && s.weekMonday !== dataset.weekMonday),
      {
        weekMonday: dataset.weekMonday,
        recordedAt: dataset.updatedAt,
        totalRepos: Object.keys(snapshotStars).length,
        stars: snapshotStars,
      },
    ].slice(-8);

    await fs.writeFile(
      STAR_SNAPSHOT_FILE,
      JSON.stringify(
        {
          updatedAt: dataset.updatedAt,
          snapshots: nextSnapshots,
        },
        null,
        2
      ) + "\n",
      "utf8"
    );

    const pluginsCount = dataset.items.filter((x) => x.kind !== "skill").length;
    const skillsCount = dataset.items.filter((x) => x.kind === "skill").length;
    console.log(
      `[trending] ✅ Generated weekly-trending.json for week ${dataset.weekMonday} ~ ${dataset.weekSunday}: ` +
        `${dataset.items.length} items (${pluginsCount} plugins + ${skillsCount} skills, from ${dataset.totalSurgingCount} surging repos)`
    );
    for (const top of dataset.items.slice(0, 12)) {
      console.log(
        `  #${top.weeklyRank} [${top.kind}] ${top.repoId} (+${top.weeklyStarGain} ⭐ / 7d, total ${top.stars}, score ${top.surgeScore}) — ${top.displayName}`
      );
    }
  } finally {
    await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("[trending] ❌ Failed updating weekly trending dataset:", err);
  process.exit(1);
});
