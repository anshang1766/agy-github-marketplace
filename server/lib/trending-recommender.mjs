/**
 * Dual-Linked Weekly 7-Day Star Surge & Daily Recommendation Engine (`TrendingRecommender`).
 *
 * Product Mechanism:
 * 1. Weekly 7-Day Star Surge Pool (`weeklyPool`, updated every Monday in UTC+8 Beijing Time):
 *    - Diffs exact 7-day star history from `domush/antigravity-plugin-registry` (`registry-data` branch,
 *      zero GitHub REST API quota!) across 580+ Antigravity plugins.
 *    - Diffs historical star snapshots (`star-history-snapshot.json` + local `star-snapshots.json`)
 *      across 1,260+ catalog plugins & skills.
 *    - Discovers brand-new fast-rising Antigravity plugins & standalone `SKILL.md` skills created
 *      or surging on GitHub within the past 7–14 days.
 *    - Prioritizes native Antigravity Plugins while including top surging Agent Skills (filterable in UI).
 * 2. Daily Rotating Spotlight (`dailyPicks`, rotated deterministically every day Mon..Sun):
 *    - Selects Today's 6 featured extensions from the current Monday week's fast-rising Star pool,
 *      rotating the #1 Crown Pick across days of the week and ensuring multi-category diversity.
 *    - Supports instant user-triggered inspiration rotation (`rotationOffset`) and kind filtering.
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sanitizeSlug } from "./repo-scanner.mjs";
import { hasChinese } from "./translator.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SEED_TRENDING_PATH = path.resolve(__dirname, "../data/weekly-trending.json");
const SEED_STAR_SNAPSHOT_PATH = path.resolve(__dirname, "../data/star-history-snapshot.json");

const COMMUNITY_REPO_OWNER = "anshang1766";
const COMMUNITY_REPO_NAME = "agy-github-marketplace";
const UPSTREAM_REGISTRY_GIT = "https://github.com/domush/antigravity-plugin-registry.git";
const LIVE_DENYLIST_URL = "https://domush.github.io/antigravity-plugin-registry/denylist.json";

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

const UNSAFE_OR_EXCLUDED_RE =
  /\bdsh[-_]|[-_]dsh\b|\bdsh\b|deepseek[\s_-]*harness|jailbreak|crack|keygen|pirate|cheat[-_]|破甲|破解|外挂/i;

const EXTENSION_SIGNAL_RE =
  /plugin|skill|sidecar|mcp|theme|quota|observer|cockpit|bridge|router|kit|agent|extension|i18n|status|panel|splash|boot|animation|wallpaper|background|patch|mod|launcher|cleaner|hud|studio|monitor|harness|插件|技能|汉化|皮肤|主题|配额|额度|监控|挂件|桌宠|观察|路由|助手|开机|启动|动画|壁纸|美化|清理|状态栏/i;

export function sanitizeTrendingText(text = "") {
  return String(text || "")
    .replace(/[、,，/\s]*(?:与|和|and)?\s*DeepSeek\s*Harness/gi, "")
    .replace(/DeepSeek\s*Harness\s*[↔/-]*\s*/gi, "多终端智能体 ")
    .replace(/\bCodex\/DSH-style\b/gi, "Modern")
    .replace(/\bdsh\b[,\s/-]*/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function isBlockedOrUnsafeRepo(repoId = "", description = "", blockedSet = new Set()) {
  if (!repoId) return true;
  const lower = String(repoId).toLowerCase().trim();
  if (
    blockedSet.has(lower) ||
    lower === "agy-github-marketplace" ||
    lower.endsWith("/agy-github-marketplace")
  ) {
    return true;
  }
  const blob = `${repoId} ${description || ""}`;
  if (UNSAFE_OR_EXCLUDED_RE.test(blob)) {
    return true;
  }
  if (/\bspring\s*boot\b/i.test(blob) && !/antigravity|skill\.md|agent/i.test(blob)) {
    return true;
  }
  return false;
}

function formatUtcDateKey(ms) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Computes deterministic Monday-anchored week cycle metadata in UTC+8 (Asia/Shanghai).
 */
export function getWeekCycleInfo(nowInput = Date.now()) {
  const rawTs = typeof nowInput === "number" ? nowInput : Date.parse(String(nowInput));
  const safeTs = Number.isFinite(rawTs) ? rawTs : Date.now();
  const shanghaiMs = safeTs + SHANGHAI_OFFSET_MS;
  const shanghaiDate = new Date(shanghaiMs);

  // Convert JS UTC day (0=Sun, 1=Mon, .. 6=Sat) -> Monday-based index (0=Mon .. 6=Sun)
  const weekdayIndex = (shanghaiDate.getUTCDay() + 6) % 7;
  const todayMidnightShanghaiMs = Date.UTC(
    shanghaiDate.getUTCFullYear(),
    shanghaiDate.getUTCMonth(),
    shanghaiDate.getUTCDate()
  );

  const mondayMs = todayMidnightShanghaiMs - weekdayIndex * DAY_MS;
  const sundayMs = mondayMs + 6 * DAY_MS;
  const nextMondayMs = mondayMs + 7 * DAY_MS;

  return {
    todayKey: formatUtcDateKey(todayMidnightShanghaiMs),
    weekdayIndex,
    weekdayLabel: WEEKDAY_LABELS[weekdayIndex],
    isMondayToday: weekdayIndex === 0,
    weekMonday: formatUtcDateKey(mondayMs),
    weekSunday: formatUtcDateKey(sundayMs),
    nextMonday: formatUtcDateKey(nextMondayMs),
    daysUntilNextMonday: 7 - weekdayIndex,
  };
}

function hashSeed(str = "") {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function nextRand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeSurgeScore({
  kind = "plugin",
  weeklyStarGain = 0,
  weeklyGrowthPct = 0,
  isNewThisWeek = false,
  hasUi = false,
  isAntigravityNative = false,
  curated = false,
}) {
  const gain = Math.max(0, Number(weeklyStarGain) || 0);
  if (gain <= 0) return 0;

  const volumeTerm = Math.log10(gain + 1) * 62 + Math.min(gain, 800) * 0.08;
  const velocityTerm =
    Math.min(Math.max(Number(weeklyGrowthPct) || 0, 0), 260) * 0.14 +
    (isNewThisWeek && gain >= 12 ? 16 : 0);
  const pluginPriority = kind !== "skill" ? 34 : 0;
  const agyBonus = isAntigravityNative ? 14 : 0;
  const uiBonus = hasUi ? 8 : 0;
  const curatedBonus = curated ? 5 : 0;

  return (
    Math.round(
      (volumeTerm + velocityTerm + pluginPriority + agyBonus + uiBonus + curatedBonus) * 10
    ) / 10
  );
}

export function hasMostlyEnglish(text = "") {
  const s = String(text || "");
  const cjkCount = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  const latinCount = (s.match(/[A-Za-z]/g) || []).length;
  if (cjkCount === 0) return true;
  return cjkCount < 10 && latinCount > cjkCount * 3.5;
}

function formatGrowthDisplay(pct, prevStars, isNewThisWeek) {
  if (isNewThisWeek || prevStars <= 5) return "";
  if (pct >= 300) {
    const mult = ((pct + 100) / 100).toFixed(1).replace(/\.0$/, "");
    return `翻涨 ${mult} 倍`;
  }
  return `周涨幅 +${pct}%`;
}

export function buildRecommendMetadata({
  weeklyStarGain = 0,
  weeklyGrowthPct = 0,
  stars = 0,
  prevStars = 0,
  isNewThisWeek = false,
  hasUi = false,
  kind = "plugin",
}) {
  const gain = Math.max(1, Math.round(Number(weeklyStarGain) || 0));
  const dailyVel = (gain / 7).toFixed(gain >= 70 ? 0 : 1);
  const pct = Math.max(1, Math.round(Number(weeklyGrowthPct) || 0));
  const effectiveNew = Boolean(isNewThisWeek) || Number(prevStars) <= 3;
  const growthText = formatGrowthDisplay(pct, Number(prevStars) || 0, effectiveNew);

  let surgeBadge = "⚡ 周度高热飙升";
  if (effectiveNew && gain >= 40) {
    surgeBadge = "🚀 本周黑马新秀";
  } else if (effectiveNew) {
    surgeBadge = "✨ 本周新晋上榜";
  } else if (gain >= 200) {
    surgeBadge = "🔥 七日暴涨焦点";
  } else if (pct >= 300) {
    const mult = ((pct + 100) / 100).toFixed(1).replace(/\.0$/, "");
    surgeBadge = `📈 七日暴涨 ${mult}x`;
  } else if (pct >= 45) {
    surgeBadge = `📈 七日飙升 +${pct}%`;
  }

  let recommendReason = "";
  if (effectiveNew) {
    recommendReason = `本周新晋爆发，7 天斩获 +${gain.toLocaleString()} ⭐（日均 +${dailyVel} 星），${
      hasUi ? "自带可视化界面，" : ""
    }社区关注度飙升`;
  } else if (gain >= 200) {
    recommendReason = `近 7 天星标暴涨 +${gain.toLocaleString()} ⭐${
      growthText ? `（${growthText}）` : ""
    }，稳居本周全站热度前列`;
  } else if (pct >= 45) {
    recommendReason = `过去 7 天新增 +${gain.toLocaleString()} ⭐${
      growthText ? `（${growthText}）` : ""
    }，近期安装与讨论度显著跃升`;
  } else {
    recommendReason = `近 7 天持续增长 +${gain.toLocaleString()} ⭐（累计 ${Number(
      stars || gain
    ).toLocaleString()} 星），${kind === "skill" ? "热门开源 Agent 技能" : "高口碑反重力插件"}`;
  }

  return {
    surgeBadge,
    dailyStarVelocity: Number(dailyVel),
    recommendReason,
  };
}

function inferCategoryAndKind(rawItem = {}) {
  const blob = `${rawItem.repoId || rawItem.fullName || ""} ${rawItem.displayName || ""} ${
    rawItem.description || ""
  } ${(rawItem.tags || rawItem.topics || []).join(" ")}`.toLowerCase();

  const isSkill =
    rawItem.forcePlugin
      ? false
      : rawItem.kind === "skill" ||
        (/\bskill(s)?\b|skill\.md|技能/.test(blob) &&
          !/\bplugin(s)?\b|sidecar|theme|asar|挂件|桌宠|皮肤|插件|mcp-app|hooks/.test(blob));

  const hasUi =
    Boolean(rawItem.hasUi) ||
    /sidecar|sidebar|panel|hud|statusline|theme|skin|quota|observer|cockpit|monitor|beautify|看板|面板|侧栏|皮肤|主题|汉化|挂件|桌宠|观察|美化/.test(
      blob
    );

  const hasMcp =
    (Array.isArray(rawItem.components) &&
      (rawItem.components.includes("mcp_stdio") || rawItem.components.includes("mcp_remote"))) ||
    /\bmcp\b|mcp-server|mcp_config/.test(blob);

  const hasHooks =
    (Array.isArray(rawItem.components) && rawItem.components.includes("hooks")) ||
    /asar|patch|inject|hook|补丁|注入/.test(blob);

  let category = rawItem.category || "workflow-dev";
  if (!rawItem.category) {
    if (hasUi) category = "ui-monitor";
    else if (hasMcp) category = "mcp-connectors";
    else if (/react|vue|css|ui|design|pixel|film|motion|collage|animation|3d|前端|动效|设计/.test(blob))
      category = "frontend-ui";
    else if (/pdf|docx|xlsx|pptx|office|data|rag|cot|翻译|文档/.test(blob)) category = "ai-data";
    else if (/security|audit|verify|formal|guard|安全/.test(blob)) category = "security-ops";
    else if (isSkill) category = "antigravity-skills";
  }

  const components = Array.isArray(rawItem.components) && rawItem.components.length
    ? rawItem.components
    : [
        ...(hasUi ? ["sidecar"] : []),
        ...(hasMcp ? ["mcp_stdio"] : []),
        ...(isSkill ? ["skills"] : []),
      ];

  const riskTier =
    rawItem.riskTier || (hasHooks ? "yellow" : hasUi || hasMcp ? "blue" : "green");

  return {
    kind: isSkill ? "skill" : "plugin",
    hasUi,
    category,
    components,
    riskTier,
  };
}

/**
 * Deterministically selects Today's Daily Recommendations (`dailyPicks`) from the current week's
 * 7-day Star Surge Pool (`pool`), rotating daily across Monday..Sunday and prioritizing Plugins.
 */
export function selectDailyPicks({
  pool = [],
  weekMonday = "",
  dayKey = "",
  weekdayIndex = 0,
  kindFilter = "all",
  rotationOffset = 0,
  count = 6,
} = {}) {
  const candidates = pool.filter((it) => {
    if (!it?.repoId) return false;
    if (kindFilter === "plugin") return it.kind !== "skill";
    if (kindFilter === "skill") return it.kind === "skill";
    return true;
  });

  if (candidates.length === 0) return [];
  const targetCount = Math.min(count, candidates.length);

  const safeOffset = Math.max(0, Math.floor(Number(rotationOffset) || 0));
  const seedStr = `${weekMonday}|${dayKey}|${kindFilter}|offset:${safeOffset}`;
  const rng = mulberry32(hashSeed(seedStr));

  // 1. Crown Pick (#1): Rotate deterministically across the Top 7 surging items (preferring plugins in "all" mode)
  const pluginTop = candidates.filter((x) => x.kind !== "skill");
  const crownPoolSource =
    kindFilter === "all" && pluginTop.length >= 3 ? pluginTop : candidates;
  const crownWindow = crownPoolSource.slice(0, Math.min(7, crownPoolSource.length));
  const crownIdx = (weekdayIndex + safeOffset * 2) % crownWindow.length;
  const crownPick = crownWindow[crownIdx];

  const picked = [crownPick];
  const pickedUids = new Set([crownPick.uid]);
  const seenCategories = new Set([crownPick.category]);

  // 2. Build weighted candidate pools for remaining slots (Plugins prioritized ~75% in "all" mode)
  const remaining = candidates.filter((x) => !pickedUids.has(x.uid));
  const scoredShuffle = remaining
    .map((item, rankIdx) => {
      // Top items get strong base weight while daily PRNG jitter rotates items cleanly day-to-day
      const rankWeight = Math.max(10, 100 - rankIdx * 2.2);
      const jitter = rng() * 52;
      return { item, drawScore: rankWeight + jitter };
    })
    .sort((a, b) => b.drawScore - a.drawScore)
    .map((x) => x.item);

  const maxSkillsInAll = kindFilter === "all" ? Math.max(1, Math.floor(targetCount * 0.34)) : targetCount;
  let skillCount = crownPick.kind === "skill" ? 1 : 0;

  // Pass 1: Maximize category diversity while respecting plugin priority
  for (const item of scoredShuffle) {
    if (picked.length >= targetCount) break;
    if (kindFilter === "all" && item.kind === "skill" && skillCount >= maxSkillsInAll) continue;
    if (seenCategories.has(item.category)) continue;

    picked.push(item);
    pickedUids.add(item.uid);
    seenCategories.add(item.category);
    if (item.kind === "skill") skillCount++;
  }

  // Pass 2: Fill any remaining slots with highest daily drawScore respecting skill ratio
  for (const item of scoredShuffle) {
    if (picked.length >= targetCount) break;
    if (pickedUids.has(item.uid)) continue;
    if (kindFilter === "all" && item.kind === "skill" && skillCount >= maxSkillsInAll) continue;

    picked.push(item);
    pickedUids.add(item.uid);
    if (item.kind === "skill") skillCount++;
  }

  // Pass 3: Fallback fill if pool had fewer plugins than targetCount - maxSkillsInAll
  for (const item of scoredShuffle) {
    if (picked.length >= targetCount) break;
    if (pickedUids.has(item.uid)) continue;
    picked.push(item);
    pickedUids.add(item.uid);
  }

  return picked.map((it, idx) => ({
    ...it,
    dailyRank: idx + 1,
    isCrownPick: idx === 0,
  }));
}

/**
 * Fetches exact 7-day star diff from `domush/antigravity-plugin-registry` (`registry-data` branch)
 * using treeless shallow Git history (zero GitHub REST API quota required).
 */
export async function fetchRegistrySevenDayDiff({ gitMirrorPrefix = "" } = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-weekly-reg-"));
  try {
    const cleanMirror = String(gitMirrorPrefix || "").trim().replace(/\/+$/, "");
    const urls = cleanMirror
      ? [`${cleanMirror}/${UPSTREAM_REGISTRY_GIT}`, UPSTREAM_REGISTRY_GIT]
      : [UPSTREAM_REGISTRY_GIT];

    let cloned = false;
    for (const cloneUrl of urls) {
      try {
        await execFileAsync(
          "git",
          [
            "clone",
            "--filter=blob:none",
            "--no-checkout",
            "--single-branch",
            "--branch",
            "registry-data",
            "--depth",
            "48",
            cloneUrl,
            tempDir,
          ],
          { timeout: 35_000 }
        );
        cloned = true;
        break;
      } catch {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        await fs.mkdir(tempDir, { recursive: true });
      }
    }

    if (!cloned) return null;

    const { stdout: logOut } = await execFileAsync(
      "git",
      ["-C", tempDir, "log", "--pretty=format:%H|%cI", "-n", "48"],
      { timeout: 8000 }
    );
    const commits = logOut
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, iso] = line.split("|");
        return { sha, iso, ts: Date.parse(iso) };
      })
      .filter((c) => c.sha && Number.isFinite(c.ts));

    if (commits.length === 0) return null;

    const headCommit = commits[0];
    const targetBaselineTs = headCommit.ts - 7 * DAY_MS;
    let baselineCommit = commits[commits.length - 1];
    for (const c of commits) {
      if (Math.abs(c.ts - targetBaselineTs) < Math.abs(baselineCommit.ts - targetBaselineTs)) {
        baselineCommit = c;
      }
    }

    const [{ stdout: headBlob }, { stdout: baseBlob }] = await Promise.all([
      execFileAsync("git", ["-C", tempDir, "show", `${headCommit.sha}:public/index.json`], {
        timeout: 15_000,
        maxBuffer: 15 * 1024 * 1024,
      }),
      execFileAsync("git", ["-C", tempDir, "show", `${baselineCommit.sha}:public/index.json`], {
        timeout: 15_000,
        maxBuffer: 15 * 1024 * 1024,
      }),
    ]);

    const headIdx = JSON.parse(headBlob);
    const baseIdx = JSON.parse(baseBlob);

    const baselineStarsByRepo = new Map();
    for (const p of baseIdx.plugins || []) {
      if (p?.id) {
        baselineStarsByRepo.set(p.id.toLowerCase(), Number(p.stats?.stars) || 0);
      }
    }

    return {
      latestAt: headCommit.iso,
      baselineAt: baselineCommit.iso,
      plugins: headIdx.plugins || [],
      baselineStarsByRepo,
    };
  } catch {
    return null;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Core 3-source Weekly 7-Day Star Surge builder (shared by CLI Monday Action & runtime refresh).
 */
export async function computeLiveWeeklyTrendingDataset({
  github = null,
  translator = null,
  catalogItems = [],
  previousSnapshotStars = {},
  gitMirrorPrefix = "",
  now = Date.now(),
} = {}) {
  const cycle = getWeekCycleInfo(now);

  // 1. Load denylist
  const blocked = new Set(["agy-github-marketplace", "anshang1766/agy-github-marketplace"]);
  try {
    const denyRes = await fetch(LIVE_DENYLIST_URL, { signal: AbortSignal.timeout(8000) });
    if (denyRes.ok) {
      const denyJson = await denyRes.json();
      for (const r of denyJson.blockedRepos || []) {
        blocked.add(String(r).toLowerCase());
      }
    }
  } catch {
    // ignore offline denylist
  }

  // Index existing localized catalog entries by repoId so rich Chinese titles/descriptions carry over
  const catalogByRepo = new Map();
  for (const item of catalogItems) {
    if (!item?.repoId) continue;
    const lower = item.repoId.toLowerCase();
    if (!item.subpath || !catalogByRepo.has(lower)) {
      catalogByRepo.set(lower, item);
    }
  }

  const candidateByRepo = new Map();
  const nextSnapshotStars = { ...previousSnapshotStars };

  function upsertCandidate(raw) {
    const repoId = String(raw.repoId || "").trim();
    if (!repoId || !repoId.includes("/")) return;
    if (isBlockedOrUnsafeRepo(repoId, raw.description, blocked)) return;
    if (raw.riskTier === "red") return;

    const lower = repoId.toLowerCase();
    const stars = Math.max(0, Number(raw.stars) || 0);
    const weeklyStarGain = Math.max(0, Math.round(Number(raw.weeklyStarGain) || 0));
    nextSnapshotStars[lower] = Math.max(Number(nextSnapshotStars[lower]) || 0, stars);

    if (weeklyStarGain < 3 || stars < 4) return;

    const prevStars =
      raw.prevStars !== null && raw.prevStars !== undefined
        ? Math.max(0, Number(raw.prevStars) || 0)
        : Math.max(0, stars - weeklyStarGain);
    const isNewThisWeek = Boolean(raw.isNewThisWeek) || prevStars === 0;
    const baseForPct = Math.max(prevStars, isNewThisWeek ? Math.max(1, Math.round(stars * 0.25)) : 1);
    const weeklyGrowthPct = isNewThisWeek
      ? 100
      : Math.max(1, Math.round((weeklyStarGain / baseForPct) * 100));

    const existingCat = catalogByRepo.get(lower);
    const inferred = inferCategoryAndKind({
      ...existingCat,
      ...raw,
      category: existingCat?.category || raw.category || "",
    });
    if (inferred.riskTier === "red") return;

    const [owner, repo] = repoId.split("/");
    const hay = `${repoId} ${raw.displayName || ""} ${raw.description || ""} ${(raw.tags || []).join(
      " "
    )}`;
    const isAntigravityNative = /antigravity|\bagy\b|反重力/i.test(hay);

    const surgeScore = computeSurgeScore({
      kind: inferred.kind,
      weeklyStarGain,
      weeklyGrowthPct,
      isNewThisWeek,
      hasUi: inferred.hasUi,
      isAntigravityNative,
      curated: Boolean(existingCat?.curated || raw.curated),
    });

    const prevEntry = candidateByRepo.get(lower);
    if (prevEntry && prevEntry.weeklyStarGain > weeklyStarGain) {
      return;
    }

    const rawDesc = sanitizeTrendingText(
      raw.description || existingCat?.description || "Antigravity 热门开源扩展"
    ).slice(0, 240);
    const zhDesc =
      existingCat && !hasMostlyEnglish(existingCat.description)
        ? sanitizeTrendingText(existingCat.description)
        : prevEntry && !hasMostlyEnglish(prevEntry.description)
        ? prevEntry.description
        : rawDesc;

    const recMeta = buildRecommendMetadata({
      weeklyStarGain,
      weeklyGrowthPct,
      stars,
      prevStars,
      isNewThisWeek,
      hasUi: inferred.hasUi,
      kind: inferred.kind,
    });

    const uid = existingCat?.uid && !existingCat.subpath
      ? existingCat.uid
      : `${inferred.kind}:${repoId}`;

    candidateByRepo.set(lower, {
      uid,
      kind: inferred.kind,
      repoId,
      owner: existingCat?.owner || owner,
      repo: existingCat?.repo || repo,
      subpath: "",
      slug: existingCat?.slug || sanitizeSlug(raw.slug || repo),
      displayName: sanitizeTrendingText(
        existingCat?.displayName || raw.displayName || repo
      ).slice(0, 60),
      description: zhDesc,
      descriptionEn: existingCat?.descriptionEn || (!hasChinese(rawDesc) ? rawDesc : ""),
      stars,
      prevStars,
      weeklyStarGain,
      weeklyGrowthPct,
      dailyStarVelocity: recMeta.dailyStarVelocity,
      isNewThisWeek,
      isAntigravityNative,
      surgeScore,
      surgeBadge: recMeta.surgeBadge,
      recommendReason: recMeta.recommendReason,
      updatedAt: raw.updatedAt || existingCat?.updatedAt || new Date(now).toISOString(),
      category: inferred.category,
      riskTier: inferred.riskTier,
      hasUi: inferred.hasUi,
      components: inferred.components,
      tags: (existingCat?.tags?.length ? existingCat.tags : raw.tags || [])
        .map((t) => sanitizeTrendingText(t))
        .filter(Boolean)
        .slice(0, 4),
      curated: Boolean(existingCat?.curated || raw.curated),
    });
  }

  // Source 1: Exact 7-Day Git History Diff on `domush/antigravity-plugin-registry` (`registry-data`)
  const regDiff = await fetchRegistrySevenDayDiff({ gitMirrorPrefix });
  if (regDiff && Array.isArray(regDiff.plugins)) {
    for (const p of regDiff.plugins) {
      const repoId = p.id;
      if (!repoId) continue;
      const lower = repoId.toLowerCase();
      const curStars = Number(p.stats?.stars) || 0;
      const hasBase = regDiff.baselineStarsByRepo.has(lower);
      const baseStars = hasBase
        ? regDiff.baselineStarsByRepo.get(lower)
        : previousSnapshotStars[lower] !== undefined
        ? Number(previousSnapshotStars[lower]) || 0
        : null;

      const delta = curStars - (baseStars ?? 0);
      nextSnapshotStars[lower] = Math.max(Number(nextSnapshotStars[lower]) || 0, curStars);
      if (delta <= 0) continue;

      upsertCandidate({
        repoId,
        kind: "plugin",
        forcePlugin: true,
        slug: p.pluginName || repoId.split("/")[1],
        displayName: p.name || repoId.split("/")[1],
        description: p.summary || "",
        stars: curStars,
        prevStars: baseStars,
        weeklyStarGain: delta,
        isNewThisWeek: baseStars === null,
        hasUi: Boolean(p.surface?.hasSidebarUi),
        components: p.surface?.components || [],
        tags: p.tags || [],
        updatedAt: p.stats?.pushedAt || p.release?.publishedAt || "",
      });
    }
  }

  // Source 2: Diff catalog items against saved `previousSnapshotStars`
  for (const item of catalogItems) {
    if (!item?.repoId || item.subpath) continue;
    const lower = item.repoId.toLowerCase();
    const curStars = Number(item.stars) || 0;
    nextSnapshotStars[lower] = Math.max(Number(nextSnapshotStars[lower]) || 0, curStars);
    if (candidateByRepo.has(lower)) continue;

    const snapStars = previousSnapshotStars[lower];
    if (snapStars !== undefined && curStars > Number(snapStars)) {
      upsertCandidate({
        ...item,
        stars: curStars,
        prevStars: Number(snapStars),
        weeklyStarGain: curStars - Number(snapStars),
        isNewThisWeek: Number(snapStars) === 0,
      });
    }
  }

  // Source 3: Live GitHub Search for brand-new / fast-surging Plugins & `SKILL.md` repos in past 7–14 days
  if (github) {
    const sevenDaysIso = new Date(now - 7 * DAY_MS).toISOString().slice(0, 10);
    const fourteenDaysIso = new Date(now - 14 * DAY_MS).toISOString().slice(0, 10);

    const surgeQueries = [
      { q: `antigravity created:>=${fourteenDaysIso}`, kindHint: "auto", perPage: 30 },
      { q: `topic:google-antigravity pushed:>=${sevenDaysIso}`, kindHint: "plugin", perPage: 30 },
      { q: `topic:antigravity-plugin pushed:>=${sevenDaysIso}`, kindHint: "plugin", perPage: 25 },
      { q: `"agent skill" OR "agent-skill" OR "agent-skills" created:>=${fourteenDaysIso} stars:>=15`, kindHint: "skill", perPage: 25 },
      { q: `topic:agent-skills OR topic:claude-skills created:>=${fourteenDaysIso} stars:>=10`, kindHint: "skill", perPage: 25 },
    ];

    const batches = await Promise.all(
      surgeQueries.map((spec) =>
        github
          .searchRepositories({
            query: spec.q,
            preset: "raw",
            sort: "stars",
            page: 1,
            perPage: spec.perPage,
          })
          .then((res) => ({ items: res.items || [], kindHint: spec.kindHint }))
          .catch(() => ({ items: [], kindHint: spec.kindHint }))
      )
    );

    for (const batch of batches) {
      for (const r of batch.items) {
        const repoId = r.fullName;
        if (!repoId) continue;
        const lower = repoId.toLowerCase();
        if (isBlockedOrUnsafeRepo(repoId, r.description, blocked)) continue;

        const textBlob = `${repoId} ${r.description || ""} ${(r.topics || []).join(" ")}`;
        if (batch.kindHint !== "skill" && !EXTENSION_SIGNAL_RE.test(textBlob)) {
          continue;
        }
        if (
          batch.kindHint === "skill" &&
          !/\bskill(s)?\b|skill\.md|agent|mcp|antigravity/i.test(textBlob)
        ) {
          continue;
        }

        const curStars = Number(r.stars) || 0;
        nextSnapshotStars[lower] = Math.max(Number(nextSnapshotStars[lower]) || 0, curStars);
        if (curStars < 6) continue;

        const createdTs = r.createdAt ? Date.parse(r.createdAt) : NaN;
        const ageDays = Number.isFinite(createdTs)
          ? Math.max(1, (now - createdTs) / DAY_MS)
          : null;

        let gain = 0;
        let prevStars = null;
        let isNewThisWeek = false;

        if (ageDays !== null && ageDays <= 7.5) {
          gain = curStars;
          prevStars = 0;
          isNewThisWeek = true;
        } else if (ageDays !== null && ageDays <= 14) {
          gain = Math.max(4, Math.round(curStars * (7 / ageDays)));
          prevStars = Math.max(0, curStars - gain);
          isNewThisWeek = ageDays <= 8.5;
        } else if (previousSnapshotStars[lower] !== undefined) {
          prevStars = Number(previousSnapshotStars[lower]) || 0;
          gain = Math.max(0, curStars - prevStars);
        } else {
          const catExisting = catalogByRepo.get(lower);
          if (catExisting && curStars > (Number(catExisting.stars) || 0)) {
            prevStars = Number(catExisting.stars) || 0;
            gain = curStars - prevStars;
          }
        }

        if (gain < 4) continue;

        upsertCandidate({
          repoId,
          kind: batch.kindHint === "skill" ? "skill" : undefined,
          displayName: r.displayName || r.repo,
          description: r.description || "",
          stars: curStars,
          prevStars,
          weeklyStarGain: gain,
          isNewThisWeek,
          tags: r.topics || [],
          updatedAt: r.updatedAt || "",
        });
      }
    }
  }

  const allCandidates = [...candidateByRepo.values()].sort((a, b) => b.surgeScore - a.surgeScore);

  // Keep balanced top pool: up to 34 top plugins + up to 14 top skills (sorted overall by surgeScore)
  const topPlugins = allCandidates.filter((x) => x.kind !== "skill").slice(0, 34);
  const topSkills = allCandidates.filter((x) => x.kind === "skill").slice(0, 14);
  const finalPool = [...topPlugins, ...topSkills].sort((a, b) => b.surgeScore - a.surgeScore);

  // Translate any remaining non-Chinese or mostly-English descriptions into Simplified Chinese
  if (translator && finalPool.length > 0) {
    const needZh = finalPool.filter((it) => hasMostlyEnglish(it.description));
    for (const item of needZh) {
      // Restore clean English source before translating so partial "(反重力)" tags don't short-circuit translator
      const srcEn = (item.descriptionEn || item.description || "")
        .replace(/\(反重力\s*\/?\s*agy\)/gi, "for Google Antigravity")
        .replace(/反重力\s*\(Antigravity\)/g, "Google Antigravity");
      item.descriptionEn = srcEn;
      item.description = srcEn.replace(/[\u4e00-\u9fa5]+/g, "").trim() || srcEn;
    }
    if (needZh.length > 0) {
      await translator.translateItems(needZh, { maxOnline: 48, concurrency: 3 });
    }
  }

  // Assign 1-based weekly rank & ensure 100% Chinese description guarantee
  const rankedItems = finalPool.map((it, idx) => {
    const cleanDesc = sanitizeTrendingText(it.description);
    return {
      ...it,
      description: hasChinese(cleanDesc)
        ? cleanDesc
        : `近期 GitHub 星标快速飙升的热门${it.kind === "skill" ? " Agent 技能" : "反重力扩展"}：${cleanDesc}`,
      weeklyRank: idx + 1,
    };
  });

  return {
    dataset: {
      schemaVersion: 1,
      weekMonday: cycle.weekMonday,
      weekSunday: cycle.weekSunday,
      nextMonday: cycle.nextMonday,
      updatedAt: new Date(now).toISOString(),
      baselineAt: regDiff?.baselineAt || new Date(now - 7 * DAY_MS).toISOString(),
      updateRule: "每周一自动更新近 7 天 GitHub Star 飙升扩展池，每日推荐从中智能轮换主打款",
      totalSurgingCount: allCandidates.length,
      items: rankedItems,
    },
    snapshotStars: nextSnapshotStars,
  };
}

export class TrendingRecommender {
  constructor({ store, translator, github, catalog }) {
    this.store = store;
    this.translator = translator;
    this.github = github;
    this.catalog = catalog;
    this._cachePath = "";
    this._localSnapshotsPath = "";
    this._dataset = null;
    this._refreshInFlight = null;
  }

  async init() {
    this._cachePath = path.join(this.store.dataDir, "weekly-trending-cache.json");
    this._localSnapshotsPath = path.join(this.store.dataDir, "star-snapshots.json");

    let seedData = null;
    if (existsSync(SEED_TRENDING_PATH)) {
      try {
        seedData = JSON.parse(await fs.readFile(SEED_TRENDING_PATH, "utf8"));
      } catch (err) {
        console.error("[agy-market] Failed reading seed weekly-trending.json:", err.message);
      }
    }

    let cachedData = null;
    if (existsSync(this._cachePath)) {
      try {
        cachedData = JSON.parse(await fs.readFile(this._cachePath, "utf8"));
      } catch {
        // ignore corrupt cache
      }
    }

    // Choose whichever dataset has the newer `weekMonday` (or more recent `updatedAt` within same week)
    if (seedData?.items?.length && cachedData?.items?.length) {
      const seedWeek = String(seedData.weekMonday || "");
      const cacheWeek = String(cachedData.weekMonday || "");
      if (cacheWeek > seedWeek) {
        this._dataset = cachedData;
      } else if (seedWeek > cacheWeek) {
        this._dataset = seedData;
      } else {
        this._dataset =
          String(cachedData.updatedAt || "") > String(seedData.updatedAt || "")
            ? cachedData
            : seedData;
      }
    } else {
      this._dataset = cachedData?.items?.length ? cachedData : seedData;
    }

    if (!this._dataset || !Array.isArray(this._dataset.items)) {
      const cycle = getWeekCycleInfo();
      this._dataset = {
        schemaVersion: 1,
        weekMonday: "",
        weekSunday: cycle.weekSunday,
        nextMonday: cycle.nextMonday,
        updatedAt: "",
        items: [],
      };
    }

    if (this._dataset.items.length > 0 && this.catalog?.ingestTrendingEntries) {
      await this.catalog.ingestTrendingEntries(this._dataset.items, { persist: false });
    }
    this._syncTrendMetricsIntoCatalog();
  }

  /**
   * Returns true whenever a new Monday has arrived (`dataset.weekMonday < currentWeekMonday`)
   * or if the pool is empty.
   */
  isMondayUpdateDue(now = Date.now()) {
    if (!this._dataset?.items?.length || !this._dataset.weekMonday) return true;
    const cycle = getWeekCycleInfo(now);
    return String(this._dataset.weekMonday) < cycle.weekMonday;
  }

  getRepoTrendMap() {
    const map = new Map();
    for (const it of this._dataset?.items || []) {
      if (!it?.repoId) continue;
      map.set(it.repoId.toLowerCase(), {
        weeklyStarGain: it.weeklyStarGain || 0,
        weeklyGrowthPct: it.weeklyGrowthPct || 0,
        dailyStarVelocity: it.dailyStarVelocity || 0,
        isNewThisWeek: Boolean(it.isNewThisWeek),
        surgeScore: it.surgeScore || 0,
        surgeBadge: it.surgeBadge || "",
        weeklyRank: it.weeklyRank || 0,
      });
    }
    return map;
  }

  _syncTrendMetricsIntoCatalog() {
    if (!this.catalog || typeof this.catalog.applyWeeklyTrendMap !== "function") return;
    this.catalog.applyWeeklyTrendMap(this.getRepoTrendMap());
  }

  async _loadBaselineStarSnapshot() {
    const merged = {};
    const targetTs = Date.now() - 7 * DAY_MS;

    function pickOlderSnapshot(snapshots) {
      if (!Array.isArray(snapshots) || snapshots.length === 0) return null;
      // Prefer snapshots at least 3 days old (closest to 7 days ago) so same-day refreshes stay idempotent
      const older = snapshots.filter((s) => {
        const ts = Date.parse(s?.recordedAt || s?.date || "");
        return Number.isFinite(ts) && Date.now() - ts >= 3 * DAY_MS;
      });
      const pool = older.length > 0 ? older : [];
      if (pool.length === 0) return null;
      let best = pool[0];
      for (const s of pool) {
        const ts = Date.parse(s.recordedAt || s.date || "");
        const bestTs = Date.parse(best.recordedAt || best.date || "");
        if (Math.abs(ts - targetTs) < Math.abs(bestTs - targetTs)) {
          best = s;
        }
      }
      return best;
    }

    if (existsSync(SEED_STAR_SNAPSHOT_PATH)) {
      try {
        const seedSnap = JSON.parse(await fs.readFile(SEED_STAR_SNAPSHOT_PATH, "utf8"));
        const picked = pickOlderSnapshot(seedSnap?.snapshots);
        if (picked?.stars && typeof picked.stars === "object") {
          Object.assign(merged, picked.stars);
        }
      } catch {
        // ignore
      }
    }

    if (existsSync(this._localSnapshotsPath)) {
      try {
        const raw = JSON.parse(await fs.readFile(this._localSnapshotsPath, "utf8"));
        const picked = pickOlderSnapshot(raw?.snapshots);
        if (picked?.stars && typeof picked.stars === "object") {
          Object.assign(merged, picked.stars);
        }
      } catch {
        // ignore
      }
    }
    return merged;
  }

  async recordDailyStarSnapshot(starsMapObj = null) {
    try {
      const cycle = getWeekCycleInfo();
      const stars = starsMapObj || {};
      if (!starsMapObj && this.catalog) {
        for (const it of this.catalog.getAllItems()) {
          if (it?.repoId && !it.subpath && Number(it.stars) > 0) {
            stars[it.repoId.toLowerCase()] = Number(it.stars);
          }
        }
      }
      if (Object.keys(stars).length === 0) return;

      let history = [];
      if (existsSync(this._localSnapshotsPath)) {
        try {
          const parsed = JSON.parse(await fs.readFile(this._localSnapshotsPath, "utf8"));
          if (Array.isArray(parsed?.snapshots)) history = parsed.snapshots;
        } catch {
          history = [];
        }
      }

      const filtered = history.filter((s) => s?.date !== cycle.todayKey).slice(-29);
      filtered.push({
        date: cycle.todayKey,
        recordedAt: new Date().toISOString(),
        stars,
      });

      await fs.writeFile(
        this._localSnapshotsPath,
        JSON.stringify({ updatedAt: new Date().toISOString(), snapshots: filtered }),
        "utf8"
      );
    } catch {
      // best effort
    }
  }

  /**
   * Refreshes the weekly 7-day Star Surge pool:
   * - On scheduled Monday rollover (`forceLive = false`), first checks upstream official repo
   *   `server/data/weekly-trending.json` (published every Monday by GitHub Actions).
   * - Falls back to (or directly runs when `forceLive = true`) live local 3-source computation!
   */
  async refreshWeeklyTrending({ forceLive = false } = {}) {
    if (this._refreshInFlight) return this._refreshInFlight;
    this._refreshInFlight = this._doRefreshWeeklyTrending({ forceLive }).finally(() => {
      this._refreshInFlight = null;
    });
    return this._refreshInFlight;
  }

  async _doRefreshWeeklyTrending({ forceLive = false } = {}) {
    const cycle = getWeekCycleInfo();

    // 1. Try fast cloud pull from official GitHub repo if Monday GitHub Action already published this week's file
    if (!forceLive && this.github) {
      try {
        const remoteTxt = await this.github.getFileText(
          COMMUNITY_REPO_OWNER,
          COMMUNITY_REPO_NAME,
          "server/data/weekly-trending.json",
          "main"
        );
        const remoteJson = JSON.parse(remoteTxt);
        if (
          remoteJson?.weekMonday >= cycle.weekMonday &&
          Array.isArray(remoteJson.items) &&
          remoteJson.items.length >= 8
        ) {
          this._dataset = remoteJson;
          await fs
            .writeFile(this._cachePath, JSON.stringify(remoteJson, null, 2), "utf8")
            .catch(() => {});
          this._syncTrendMetricsIntoCatalog();
          return this.getPayload();
        }
      } catch {
        // Proceed to live local 7-day surge calculation
      }
    }

    // 2. Live 3-source 7-day Star Surge calculation
    const baselineSnap = await this._loadBaselineStarSnapshot();
    const gitMirrorPrefix = this.store?.getSettings?.()?.gitMirrorPrefix || "";
    const catalogItems = this.catalog ? this.catalog.getAllItems() : [];

    const { dataset, snapshotStars } = await computeLiveWeeklyTrendingDataset({
      github: this.github,
      translator: this.translator,
      catalogItems,
      previousSnapshotStars: baselineSnap,
      gitMirrorPrefix,
    });

    if (dataset.items.length > 0) {
      this._dataset = dataset;
      await fs
        .writeFile(this._cachePath, JSON.stringify(dataset, null, 2), "utf8")
        .catch(() => {});
      await this.recordDailyStarSnapshot(snapshotStars);

      // Ingest any brand-new surging extensions into CatalogRegistry so search finds them too
      if (this.catalog && typeof this.catalog.ingestTrendingEntries === "function") {
        await this.catalog.ingestTrendingEntries(dataset.items).catch(() => {});
      }
      this._syncTrendMetricsIntoCatalog();
    }

    return this.getPayload();
  }

  /**
   * Builds the instantaneous UI & MCP payload combining Today's rotated Daily Picks
   * and this week's Monday-anchored 7-Day Star Surge Leaderboard.
   */
  getPayload({
    kindFilter = "all", // "all" | "plugin" | "skill"
    leaderboardSort = "surge", // "surge" | "gain" | "rate"
    rotationOffset = 0,
    dailyCount = 6,
    leaderboardLimit = 30,
    now = Date.now(),
  } = {}) {
    const cycle = getWeekCycleInfo(now);
    const allItems = Array.isArray(this._dataset?.items) ? this._dataset.items : [];

    const pluginCount = allItems.filter((x) => x.kind !== "skill").length;
    const skillCount = allItems.filter((x) => x.kind === "skill").length;

    const dailyPicks = selectDailyPicks({
      pool: allItems,
      weekMonday: this._dataset?.weekMonday || cycle.weekMonday,
      dayKey: cycle.todayKey,
      weekdayIndex: cycle.weekdayIndex,
      kindFilter,
      rotationOffset,
      count: dailyCount,
    });

    const filteredLeaderboard = allItems.filter((it) => {
      if (kindFilter === "plugin") return it.kind !== "skill";
      if (kindFilter === "skill") return it.kind === "skill";
      return true;
    });

    const sortedLeaderboard = [...filteredLeaderboard].sort((a, b) => {
      if (leaderboardSort === "gain") {
        return (b.weeklyStarGain || 0) - (a.weeklyStarGain || 0);
      }
      if (leaderboardSort === "rate") {
        const diff = (b.weeklyGrowthPct || 0) - (a.weeklyGrowthPct || 0);
        return diff !== 0 ? diff : (b.weeklyStarGain || 0) - (a.weeklyStarGain || 0);
      }
      return (b.surgeScore || 0) - (a.surgeScore || 0);
    });

    const weeklyLeaderboard = sortedLeaderboard
      .slice(0, Math.max(6, Math.min(Number(leaderboardLimit) || 30, 48)))
      .map((it, idx) => ({
        ...it,
        displayRank: idx + 1,
      }));

    return {
      todayKey: cycle.todayKey,
      weekdayLabel: cycle.weekdayLabel,
      isMondayToday: cycle.isMondayToday,
      weekMonday: this._dataset?.weekMonday || cycle.weekMonday,
      weekSunday: this._dataset?.weekSunday || cycle.weekSunday,
      nextMonday: cycle.nextMonday,
      daysUntilNextMonday: cycle.daysUntilNextMonday,
      updatedAt: this._dataset?.updatedAt || "",
      baselineAt: this._dataset?.baselineAt || "",
      kindFilter,
      leaderboardSort,
      rotationOffset: Math.max(0, Math.floor(Number(rotationOffset) || 0)),
      counts: {
        totalPool: allItems.length,
        plugins: pluginCount,
        skills: skillCount,
      },
      dailyPicks,
      weeklyLeaderboard,
    };
  }
}
