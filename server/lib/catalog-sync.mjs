/**
 * Live + Seed Catalog Manager (`CatalogRegistry`).
 *
 * Combines:
 * 1. Built-in `server/data/seed-catalog.json` (1,000+ Antigravity plugins & standalone Agent Skills,
 *    all with Simplified Chinese descriptions) for instant zero-latency browsing.
 * 2. Automatic 24-hour (`AUTO_SYNC_INTERVAL_MS`) cloud & GitHub real-time ecosystem discovery:
 *    - Upstream public community plugin index (`index.json`)
 *    - Live GitHub repository discovery for newly published/updated Google Antigravity plugins,
 *      themes, quota monitors, Sidecars, MCP tools, and Agent Skills (even without a GitHub Token).
 *    - Automatic Simplified Chinese translation for newly discovered English entries.
 * 3. Sub-millisecond bilingual search (matches both Chinese & English terms), filtering, sorting, and pagination.
 */

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeSlug } from "./repo-scanner.mjs";
import { expandSearchIntent, scoreCatalogItemMatch } from "./search-expander.mjs";
import { hasChinese } from "./translator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PATH = path.resolve(__dirname, "../data/seed-catalog.json");
const COMMUNITY_SEED_PATH = path.resolve(__dirname, "../data/community-submissions.json");
const COMMUNITY_REPO_OWNER = "anshang1766";
const COMMUNITY_REPO_NAME = "agy-github-marketplace";
const LIVE_REGISTRY_URL = "https://domush.github.io/antigravity-plugin-registry/index.json";
const LIVE_DENYLIST_URL = "https://domush.github.io/antigravity-plugin-registry/denylist.json";

/** Default automatic catalog update cycle: 24 hours (1 day). */
export const AUTO_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const HOURLY_CHECK_MS = 60 * 60 * 1000;

const GITHUB_DISCOVERY_QUERIES = [
  { query: "topic:google-antigravity stars:>5", sort: "updated", page: 1 },
  { query: "topic:google-antigravity stars:>5", sort: "updated", page: 2 },
  { query: "topic:google-antigravity", sort: "updated", page: 1 },
  { query: "topic:antigravity-plugin", sort: "updated", page: 1 },
  { query: "antigravity plugin stars:>5", sort: "updated", page: 1 },
  { query: "antigravity plugin stars:>5", sort: "updated", page: 2 },
  { query: "antigravity skill stars:>10", sort: "updated", page: 1 },
  { query: "antigravity splash", sort: "stars", page: 1 },
  { query: "antigravity 开机", sort: "stars", page: 1 },
  { query: "antigravity 启动动画", sort: "stars", page: 1 },
  { query: "antigravity boot animation", sort: "stars", page: 1 },
  { query: "antigravity theme", sort: "stars", page: 1 },
  { query: "antigravity background", sort: "stars", page: 1 },
  { query: "antigravity cleaner", sort: "stars", page: 1 },
];

const EXTENSION_SIGNAL_RE =
  /plugin|skill|sidecar|mcp|theme|quota|observer|cockpit|bridge|router|kit|agent|extension|i18n|status|panel|splash|boot|animation|intro|wallpaper|background|patch|mod|custom|launcher|cleaner|powerline|statusline|mobile|hud|插件|技能|汉化|皮肤|主题|配额|额度|监控|挂件|桌宠|观察|路由|市场|助手|开机|启动|开屏|动画|壁纸|背景|美化|补丁|清理|状态栏/i;

function sanitizeBrandText(text = "") {
  return String(text || "")
    .replace(/[、,，/\s]*(?:与|和|and)?\s*DeepSeek\s*Harness/gi, "")
    .replace(/DeepSeek\s*Harness\s*[↔/-]*\s*/gi, "多终端智能体 ")
    .replace(/\bCodex\/DSH-style\b/gi, "Modern")
    .replace(/\bdsh\b[,\s]*/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function sanitizeEntryBranding(entry) {
  if (!entry) return entry;
  entry.description = sanitizeBrandText(entry.description);
  if (entry.descriptionEn) entry.descriptionEn = sanitizeBrandText(entry.descriptionEn);
  if (Array.isArray(entry.tags)) {
    entry.tags = entry.tags.filter((t) => !/\bdsh\b|deepseek/i.test(String(t)));
  }
  return entry;
}

export const MARKET_CATEGORIES = [
  { id: "all", label: "全部领域" },
  { id: "ui-monitor", label: "侧边栏 / 监控看板" },
  { id: "workflow-dev", label: "编码工程与工作流" },
  { id: "frontend-ui", label: "前端 / UI / 动效" },
  { id: "backend-cloud", label: "后端 / 云 / 数据库" },
  { id: "ai-data", label: "AI / 数据 / 文档处理" },
  { id: "mcp-connectors", label: "MCP 连接器与工具" },
  { id: "security-ops", label: "安全审计与运维" },
  { id: "antigravity-skills", label: "反重力技能包" },
  { id: "official-skills", label: "官方精选技能" },
];

function inferDiscoveredEntryMetadata(repoItem) {
  const blob = `${repoItem.fullName} ${repoItem.description || ""} ${(repoItem.topics || []).join(
    " "
  )}`.toLowerCase();

  const isPureSkill =
    /\bskill(s)?\b|skill\.md|技能/.test(blob) &&
    !/\bplugin(s)?\b|sidecar|theme|asar|挂件|桌宠|皮肤|插件/.test(blob);

  const hasUi =
    /sidecar|sidebar|panel|ui|theme|skin|quota|observer|cockpit|pet|background|wallpaper|看板|面板|侧栏|皮肤|主题|汉化|壁纸|挂件|桌宠|观察/.test(
      blob
    );

  const hasMcp = /\bmcp\b|mcp-server|mcp_config/.test(blob);
  const hasScript = /asar|patch|inject|installer|注入|补丁/.test(blob);

  let category = "workflow-dev";
  if (hasUi) category = "ui-monitor";
  else if (hasMcp) category = "mcp-connectors";
  else if (isPureSkill) category = "antigravity-skills";
  else if (/pdf|docx|xlsx|pptx|data|rag|翻译|文档/.test(blob)) category = "ai-data";
  else if (/security|audit|guard|安全/.test(blob)) category = "security-ops";

  const components = [];
  if (hasUi) components.push("sidecar");
  if (hasMcp) components.push("mcp_stdio");
  if (isPureSkill) components.push("skills");

  const riskTier = hasScript ? "yellow" : hasUi || hasMcp ? "blue" : "green";

  return {
    kind: isPureSkill ? "skill" : "plugin",
    hasUi,
    category,
    components,
    riskTier,
  };
}

export class CatalogRegistry {
  constructor({ store, translator, github = null }) {
    this.store = store;
    this.translator = translator;
    this.github = github;
    this._seedItems = [];
    this._overlayItems = [];
    this._userCustomItems = [];
    this._items = [];
    this._weeklyTrendMap = new Map();
    this._lastSyncedAt = "";
    this._liveCachePath = "";
    this._userCustomPath = "";
    this._syncInFlight = null;
    this._autoSyncTimer = null;
  }

  getAllItems() {
    return this._items;
  }

  applyWeeklyTrendMap(trendMap) {
    this._weeklyTrendMap = trendMap instanceof Map ? trendMap : new Map();
    this._items = this._items.map((item) => this._attachTrendFields(item));
  }

  _attachTrendFields(item) {
    if (!item?.repoId || item.subpath || !this._weeklyTrendMap.size) return item;
    const hit = this._weeklyTrendMap.get(item.repoId.toLowerCase());
    if (!hit) return item;
    return {
      ...item,
      weeklyStarGain: hit.weeklyStarGain,
      weeklyGrowthPct: hit.weeklyGrowthPct,
      dailyStarVelocity: hit.dailyStarVelocity,
      isNewThisWeek: hit.isNewThisWeek,
      surgeScore: hit.surgeScore,
      surgeBadge: hit.surgeBadge,
      weeklyRank: hit.weeklyRank,
    };
  }

  async init() {
    this._liveCachePath = path.join(this.store.dataDir, "live-registry-overlay.json");
    this._userCustomPath = path.join(this.store.dataDir, "user-custom-catalog.json");
    let seedItems = [];
    if (existsSync(SEED_PATH)) {
      try {
        const parsed = JSON.parse(await fs.readFile(SEED_PATH, "utf8"));
        seedItems = Array.isArray(parsed.items) ? parsed.items : [];
        this._lastSyncedAt = parsed.generatedAt || "";
      } catch (err) {
        console.error("[agy-market] Failed reading seed-catalog.json:", err.message);
      }
    }

    if (existsSync(COMMUNITY_SEED_PATH)) {
      try {
        const comm = JSON.parse(await fs.readFile(COMMUNITY_SEED_PATH, "utf8"));
        if (Array.isArray(comm.items) && comm.items.length > 0) {
          seedItems = [...comm.items, ...seedItems];
        }
      } catch {
        // ignore
      }
    }

    let overlayItems = [];
    if (existsSync(this._liveCachePath)) {
      try {
        const parsed = JSON.parse(await fs.readFile(this._liveCachePath, "utf8"));
        overlayItems = Array.isArray(parsed.items) ? parsed.items : [];
        if (parsed.syncedAt) this._lastSyncedAt = parsed.syncedAt;
      } catch {
        // ignore
      }
    }

    let customItems = [];
    if (existsSync(this._userCustomPath)) {
      try {
        const parsed = JSON.parse(await fs.readFile(this._userCustomPath, "utf8"));
        customItems = Array.isArray(parsed.items) ? parsed.items : [];
      } catch {
        // ignore
      }
    }

    this._seedItems = seedItems;
    this._overlayItems = overlayItems;
    this._userCustomItems = customItems;
    this._mergeItems(seedItems, [...overlayItems, ...customItems]);
  }

  async addUserSubmission(entry) {
    const clean = sanitizeEntryBranding({ ...entry, userSubmitted: true, curated: true });
    const filtered = this._userCustomItems.filter(
      (x) => x.uid?.toLowerCase() !== clean.uid?.toLowerCase()
    );
    this._userCustomItems = [clean, ...filtered];
    await fs
      .writeFile(
        this._userCustomPath,
        JSON.stringify({ updatedAt: new Date().toISOString(), items: this._userCustomItems }, null, 2),
        "utf8"
      )
      .catch(() => {});
    this._mergeItems(this._seedItems, [...this._overlayItems, ...this._userCustomItems]);
    return clean;
  }

  isSyncDue(maxAgeMs = AUTO_SYNC_INTERVAL_MS) {
    if (!this._lastSyncedAt) return true;
    const lastTs = Date.parse(this._lastSyncedAt);
    if (!Number.isFinite(lastTs)) return true;
    return Date.now() - lastTs >= maxAgeMs;
  }

  startAutoSyncScheduler({ intervalMs = AUTO_SYNC_INTERVAL_MS, onPeriodicCheck = null } = {}) {
    if (this._autoSyncTimer) return;

    // Trigger immediate non-blocking background sync on startup if >= 24h stale (or never synced)
    if (this.isSyncDue(intervalMs)) {
      this.syncLiveRegistry().catch((err) => {
        console.error("[agy-market] Initial daily auto-sync skipped:", err.message);
      });
    }
    if (typeof onPeriodicCheck === "function") {
      Promise.resolve(onPeriodicCheck()).catch((err) => {
        console.error("[agy-market] Initial Monday trending check skipped:", err?.message || err);
      });
    }

    // Check hourly (survives OS sleep/hibernation) and sync whenever >= 24h has elapsed or Monday rolled over
    const checkPeriod = Math.min(intervalMs, HOURLY_CHECK_MS);
    this._autoSyncTimer = setInterval(() => {
      if (this.isSyncDue(intervalMs)) {
        this.syncLiveRegistry().catch((err) => {
          console.error("[agy-market] Scheduled daily auto-sync error:", err.message);
        });
      }
      if (typeof onPeriodicCheck === "function") {
        Promise.resolve(onPeriodicCheck()).catch((err) => {
          console.error("[agy-market] Scheduled Monday trending check error:", err?.message || err);
        });
      }
    }, checkPeriod);

    if (typeof this._autoSyncTimer.unref === "function") {
      this._autoSyncTimer.unref();
    }
  }

  stopAutoSyncScheduler() {
    if (this._autoSyncTimer) {
      clearInterval(this._autoSyncTimer);
      this._autoSyncTimer = null;
    }
  }

  _mergeItems(seedItems, overlayItems = []) {
    const byUid = new Map();
    const byRepoRoot = new Map();

    for (const item of seedItems) {
      if (!item?.uid) continue;
      const k = item.uid.toLowerCase();
      byUid.set(k, item);
      if (item.repoId && !item.subpath) {
        byRepoRoot.set(item.repoId.toLowerCase(), k);
      }
    }

    for (const item of overlayItems) {
      if (!item?.uid) continue;
      const repoKey = item.repoId && !item.subpath ? item.repoId.toLowerCase() : "";
      const key = (repoKey && byRepoRoot.get(repoKey)) || item.uid.toLowerCase();
      const existing = byUid.get(key);
      if (existing) {
        const keepDesc = hasChinese(existing.description) ? existing.description : item.description;
        byUid.set(key, {
          ...existing,
          description: keepDesc,
          stars: Math.max(existing.stars || 0, item.stars || 0),
          updatedAt: item.updatedAt || existing.updatedAt,
        });
      } else {
        byUid.set(key, item);
        if (repoKey) byRepoRoot.set(repoKey, key);
      }
    }
    this._items = [...byUid.values()].map((item) => this._attachTrendFields(item));
  }

  getStats() {
    let plugins = 0;
    let skills = 0;
    let uiPanels = 0;
    let mcpCount = 0;
    for (const it of this._items) {
      if (it.kind === "skill") skills++;
      else plugins++;
      if (it.hasUi) uiPanels++;
      if (
        Array.isArray(it.components) &&
        (it.components.includes("mcp_stdio") || it.components.includes("mcp_remote"))
      ) {
        mcpCount++;
      }
    }
    const lastTs = this._lastSyncedAt ? Date.parse(this._lastSyncedAt) : NaN;
    const nextSyncAt = Number.isFinite(lastTs)
      ? new Date(lastTs + AUTO_SYNC_INTERVAL_MS).toISOString()
      : "";
    return {
      total: this._items.length,
      plugins,
      skills,
      uiPanels,
      mcpCount,
      lastSyncedAt: this._lastSyncedAt,
      nextSyncAt,
      autoSyncIntervalHours: 24,
    };
  }

  query({
    query = "",
    kindFilter = "all",
    category = "all",
    sort = "recommended",
    page = 1,
    pageSize = 36,
    favorites = [],
  } = {}) {
    const favSet = new Set(favorites);
    const intent = expandSearchIntent(query);
    const hasQuery = Boolean(intent.raw);
    const scoreMap = new Map();

    const matched = this._items.filter((it) => {
      if (kindFilter === "plugin" && it.kind === "skill") return false;
      if (kindFilter === "skill" && it.kind !== "skill") return false;
      if (kindFilter === "ui" && !it.hasUi) return false;
      if (
        kindFilter === "mcp" &&
        !(it.components?.includes("mcp_stdio") || it.components?.includes("mcp_remote"))
      ) {
        return false;
      }
      if (kindFilter === "favorites" && !favSet.has(it.uid) && !favSet.has(it.repoId)) {
        return false;
      }

      if (category !== "all" && it.category !== category) {
        return false;
      }

      if (hasQuery) {
        const sc = scoreCatalogItemMatch(it, intent);
        if (sc <= 0) return false;
        scoreMap.set(it.uid, sc);
      }
      return true;
    });

    matched.sort((a, b) => {
      if (sort === "trending") {
        const surgeDiff = (b.surgeScore || 0) - (a.surgeScore || 0);
        if (surgeDiff !== 0) return surgeDiff;
        const gainDiff = (b.weeklyStarGain || 0) - (a.weeklyStarGain || 0);
        if (gainDiff !== 0) return gainDiff;
        return (b.stars || 0) - (a.stars || 0);
      }
      if (sort === "stars") {
        return (b.stars || 0) - (a.stars || 0);
      }
      if (sort === "updated") {
        return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
      }
      if (sort === "name") {
        return String(a.displayName || "").localeCompare(String(b.displayName || ""));
      }
      const relA = hasQuery ? (scoreMap.get(a.uid) || 0) * 1.8 : 0;
      const relB = hasQuery ? (scoreMap.get(b.uid) || 0) * 1.8 : 0;
      const scoreA =
        relA +
        (a.curated ? 45 : 0) +
        (a.hasUi ? 20 : 0) +
        Math.log10((a.stars || 0) + 1) * 24;
      const scoreB =
        relB +
        (b.curated ? 45 : 0) +
        (b.hasUi ? 20 : 0) +
        Math.log10((b.stars || 0) + 1) * 24;
      return scoreB - scoreA;
    });

    const safePageSize = Math.min(Math.max(Number(pageSize) || 36, 12), 72);
    const totalPages = Math.max(1, Math.ceil(matched.length / safePageSize));
    const safePage = Math.min(Math.max(Number(page) || 1, 1), totalPages);
    const start = (safePage - 1) * safePageSize;
    const pageItems = matched.slice(start, start + safePageSize);

    return {
      items: pageItems,
      totalMatched: matched.length,
      page: safePage,
      pageSize: safePageSize,
      totalPages,
      stats: this.getStats(),
    };
  }

  async syncLiveRegistry() {
    if (this._syncInFlight) {
      return this._syncInFlight;
    }
    this._syncInFlight = this._doSyncLiveRegistry().finally(() => {
      this._syncInFlight = null;
    });
    return this._syncInFlight;
  }

  async _doSyncLiveRegistry() {
    const [idxRes, denyRes] = await Promise.all([
      fetch(LIVE_REGISTRY_URL, { signal: AbortSignal.timeout(16_000) }).catch(() => null),
      fetch(LIVE_DENYLIST_URL, { signal: AbortSignal.timeout(10_000) }).catch(() => null),
    ]);

    const idx = idxRes && idxRes.ok ? await idxRes.json().catch(() => ({})) : {};
    const deny = denyRes && denyRes.ok ? await denyRes.json().catch(() => ({})) : {};
    const blocked = new Set((deny.blockedRepos || []).map((x) => String(x).toLowerCase()));
    blocked.add("agy-github-marketplace");
    blocked.add("anshang1766/agy-github-marketplace");

    const existingByRepo = new Map();
    const existingByUid = new Map();
    for (const x of this._items) {
      existingByUid.set(x.uid.toLowerCase(), x);
      if (x.repoId && !x.subpath) existingByRepo.set(x.repoId.toLowerCase(), x);
    }

    const discoveredMap = new Map();
    // Carry forward previously synced overlay items so daily runs accumulate ecosystem growth
    for (const prev of this._overlayItems) {
      if (prev?.uid && !blocked.has(String(prev.repoId || "").toLowerCase())) {
        discoveredMap.set(prev.uid.toLowerCase(), prev);
      }
    }

    const needTranslation = [];

    // 0. Pull live user-submitted extensions from official GitHub repo (`community-submissions.json`)
    if (this.github) {
      try {
        const rawComm = await this.github.getFileText(
          COMMUNITY_REPO_OWNER,
          COMMUNITY_REPO_NAME,
          "server/data/community-submissions.json",
          "main"
        );
        const commJson = JSON.parse(rawComm);
        if (Array.isArray(commJson.items)) {
          for (const item of commJson.items) {
            if (!item?.uid || !item?.repoId) continue;
            if (blocked.has(item.repoId.toLowerCase())) continue;
            const entry = sanitizeEntryBranding({ ...item, communitySubmitted: true });
            discoveredMap.set(entry.uid.toLowerCase(), entry);
            if (!hasChinese(entry.description)) {
              needTranslation.push(entry);
            }
          }
        }
      } catch {
        // Ignore if file not yet present or temporarily unreachable
      }
    }

    // 1. Upstream Public Plugin Registry
    for (const p of idx.plugins || []) {
      const repoId = p.id;
      if (
        !repoId ||
        blocked.has(repoId.toLowerCase()) ||
        repoId.toLowerCase().endsWith("/agy-github-marketplace") ||
        /\bdsh[-_]|[-_]dsh\b/i.test(repoId)
      ) {
        continue;
      }
      const [owner, repo] = repoId.split("/");
      const comps = p.surface?.components || [];
      const hasUi = Boolean(p.surface?.hasSidebarUi);
      const riskTier = comps.includes("hooks")
        ? "yellow"
        : comps.includes("mcp_stdio") || comps.includes("mcp_remote")
        ? "blue"
        : "green";

      const uid = `plugin:${repoId}`;
      const existing = existingByUid.get(uid.toLowerCase()) || existingByRepo.get(repoId.toLowerCase());
      const rawSummary = (p.summary || "Antigravity 社区扩展插件").slice(0, 240);

      const entry = {
        uid,
        kind: "plugin",
        repoId,
        owner,
        repo,
        subpath: "",
        slug: sanitizeSlug(p.pluginName || repo),
        displayName: existing?.displayName || p.name || repo,
        description: existing && hasChinese(existing.description) ? existing.description : rawSummary,
        descriptionEn: rawSummary,
        stars: Math.max(existing?.stars || 0, p.stats?.stars || 0),
        updatedAt: p.stats?.pushedAt || p.release?.publishedAt || existing?.updatedAt || "",
        category:
          existing?.category ||
          (hasUi ? "ui-monitor" : comps.includes("mcp_stdio") ? "mcp-connectors" : "workflow-dev"),
        riskTier,
        hasUi,
        components: comps,
        tags: (p.tags || []).slice(0, 5),
        curated: Boolean(existing?.curated),
      };

      discoveredMap.set(uid.toLowerCase(), entry);
      if (!hasChinese(entry.description)) {
        needTranslation.push(entry);
      }
    }

    // 2. Real-Time GitHub Ecosystem Discovery (catches brand-new repos not yet in static registries!)
    if (this.github) {
      const searchBatches = await Promise.all(
        GITHUB_DISCOVERY_QUERIES.map((qSpec) =>
          this.github
            .searchRepositories({
              query: qSpec.query,
              preset: "raw",
              sort: qSpec.sort,
              page: qSpec.page || 1,
              perPage: 30,
            })
            .catch(() => ({ items: [] }))
        )
      );

      for (const batch of searchBatches) {
        for (const r of batch.items || []) {
          const repoId = r.fullName;
          if (!repoId) continue;
          const lowerRepo = repoId.toLowerCase();
          if (
            blocked.has(lowerRepo) ||
            lowerRepo.endsWith("/agy-github-marketplace") ||
            /\bdsh[-_]|[-_]dsh\b/i.test(lowerRepo)
          ) {
            continue;
          }

          const textCheck = `${repoId} ${r.description || ""} ${(r.topics || []).join(" ")}`;
          if (!/antigravity|反重力/i.test(textCheck)) continue;
          if (!EXTENSION_SIGNAL_RE.test(textCheck)) continue;

          const existing = existingByRepo.get(lowerRepo);
          const inferred = inferDiscoveredEntryMetadata(r);
          const kind = existing?.kind || inferred.kind;
          const uid = existing?.uid || `${kind}:${repoId}`;
          const prevDiscovered = discoveredMap.get(uid.toLowerCase());
          const rawDesc = (r.description || "Antigravity 社区扩展项目").slice(0, 260);

          const bestDesc =
            existing && hasChinese(existing.description)
              ? existing.description
              : prevDiscovered && hasChinese(prevDiscovered.description)
              ? prevDiscovered.description
              : rawDesc;

          const entry = {
            uid,
            kind,
            repoId,
            owner: r.owner || repoId.split("/")[0],
            repo: r.repo || repoId.split("/")[1],
            subpath: existing?.subpath || "",
            slug: existing?.slug || sanitizeSlug(r.repo || repoId.split("/")[1]),
            displayName: existing?.displayName || r.displayName || r.repo,
            description: bestDesc,
            descriptionEn: existing?.descriptionEn || rawDesc,
            stars: Math.max(existing?.stars || 0, prevDiscovered?.stars || 0, r.stars || 0),
            updatedAt: r.updatedAt || existing?.updatedAt || "",
            category: existing?.category || inferred.category,
            riskTier: existing?.riskTier || inferred.riskTier,
            hasUi: existing?.hasUi ?? inferred.hasUi,
            components: existing?.components || inferred.components,
            tags: existing?.tags?.length ? existing.tags : (r.topics || []).slice(0, 5),
            curated: Boolean(existing?.curated),
          };

          discoveredMap.set(uid.toLowerCase(), entry);
          if (!hasChinese(entry.description)) {
            needTranslation.push(entry);
          }
        }
      }
    }

    if (discoveredMap.size === 0 && (!idxRes || !idxRes.ok)) {
      throw new Error("同步云端扩展源失败，请检查网络连接后重试。");
    }

    // Deduplicate translation targets & translate new English entries into Simplified Chinese
    if (this.translator && needTranslation.length > 0) {
      const uniqueTargets = [...new Map(needTranslation.map((x) => [x.uid, x])).values()];
      await this.translator.translateItems(uniqueTargets, { maxOnline: 40, concurrency: 6 });
    }

    const liveItems = [...discoveredMap.values()].map((item) => sanitizeEntryBranding(item));
    const syncedAt = new Date().toISOString();
    this._lastSyncedAt = syncedAt;
    this._overlayItems = liveItems;
    this._mergeItems(this._seedItems, [...liveItems, ...this._userCustomItems]);

    await fs
      .writeFile(
        this._liveCachePath,
        JSON.stringify({ syncedAt, autoSyncIntervalHours: 24, items: liveItems }),
        "utf8"
      )
      .catch(() => {});

    return this.getStats();
  }

  /**
   * Dynamically ingests newly discovered GitHub repositories from live federated search
   * into the local overlay cache so niche/older repos become permanently searchable in 0ms!
   */
  async ingestSearchItems(repoItems = []) {
    if (!Array.isArray(repoItems) || repoItems.length === 0) return 0;

    const existingByRepo = new Map();
    for (const x of this._items) {
      if (x.repoId && !x.subpath) existingByRepo.set(x.repoId.toLowerCase(), x);
    }

    const added = [];
    const needTranslate = [];

    for (const r of repoItems) {
      const repoId = r.fullName;
      if (!repoId) continue;
      const lower = repoId.toLowerCase();
      if (
        lower.endsWith("/agy-github-marketplace") ||
        /\bdsh[-_]|[-_]dsh\b/i.test(lower) ||
        existingByRepo.has(lower)
      ) {
        continue;
      }

      const textCheck = `${repoId} ${r.description || ""} ${(r.topics || []).join(" ")}`;
      if (!EXTENSION_SIGNAL_RE.test(textCheck)) continue;

      const inferred = inferDiscoveredEntryMetadata(r);
      const rawDesc = (r.description || "Antigravity 社区开源项目").slice(0, 260);
      const entry = sanitizeEntryBranding({
        uid: `${inferred.kind}:${repoId}`,
        kind: inferred.kind,
        repoId,
        owner: r.owner || repoId.split("/")[0],
        repo: r.repo || repoId.split("/")[1],
        subpath: "",
        slug: sanitizeSlug(r.repo || repoId.split("/")[1]),
        displayName: r.displayName || r.repo,
        description: rawDesc,
        descriptionEn: rawDesc,
        stars: r.stars || 0,
        updatedAt: r.updatedAt || "",
        category: inferred.category,
        riskTier: inferred.riskTier,
        hasUi: inferred.hasUi,
        components: inferred.components,
        tags: (r.topics || []).slice(0, 5),
        curated: false,
      });

      added.push(entry);
      if (!hasChinese(entry.description)) {
        needTranslate.push(entry);
      }
    }

    if (added.length === 0) return 0;

    if (this.translator && needTranslate.length > 0) {
      await this.translator.translateItems(needTranslate, { maxOnline: 20, concurrency: 6 });
    }

    const overlayByUid = new Map(this._overlayItems.map((x) => [x.uid.toLowerCase(), x]));
    for (const item of added) {
      overlayByUid.set(item.uid.toLowerCase(), item);
    }
    this._overlayItems = [...overlayByUid.values()];
    this._mergeItems(this._seedItems, [...this._overlayItems, ...this._userCustomItems]);

    await fs
      .writeFile(
        this._liveCachePath,
        JSON.stringify({
          syncedAt: this._lastSyncedAt || new Date().toISOString(),
          autoSyncIntervalHours: 24,
          items: this._overlayItems,
        }),
        "utf8"
      )
      .catch(() => {});

    return added.length;
  }

  async ingestTrendingEntries(trendingItems = [], { persist = true } = {}) {
    if (!Array.isArray(trendingItems) || trendingItems.length === 0) return 0;
    const existingByRepo = new Map();
    for (const x of this._items) {
      if (x.repoId && !x.subpath) existingByRepo.set(x.repoId.toLowerCase(), x);
    }

    const overlayByUid = new Map(this._overlayItems.map((x) => [x.uid.toLowerCase(), x]));
    let changed = 0;

    for (const item of trendingItems) {
      if (!item?.uid || !item?.repoId) continue;
      const lowerRepo = item.repoId.toLowerCase();
      const existing = existingByRepo.get(lowerRepo);
      if (existing && (existing.stars || 0) >= (item.stars || 0)) {
        continue;
      }
      const clean = sanitizeEntryBranding({
        uid: existing?.uid || item.uid,
        kind: existing?.kind || item.kind || "plugin",
        repoId: item.repoId,
        owner: item.owner || item.repoId.split("/")[0],
        repo: item.repo || item.repoId.split("/")[1],
        subpath: existing?.subpath || item.subpath || "",
        slug: existing?.slug || item.slug || sanitizeSlug(item.repo || item.repoId.split("/")[1]),
        displayName: existing?.displayName || item.displayName || item.repo,
        description:
          existing && hasChinese(existing.description) ? existing.description : item.description,
        descriptionEn: existing?.descriptionEn || item.descriptionEn || "",
        stars: Math.max(existing?.stars || 0, item.stars || 0),
        updatedAt: item.updatedAt || existing?.updatedAt || "",
        category: existing?.category || item.category || "workflow-dev",
        riskTier: existing?.riskTier || item.riskTier || "green",
        hasUi: existing?.hasUi ?? Boolean(item.hasUi),
        components: existing?.components || item.components || [],
        tags: existing?.tags?.length ? existing.tags : (item.tags || []).slice(0, 4),
        curated: Boolean(existing?.curated || item.curated),
      });
      overlayByUid.set(clean.uid.toLowerCase(), clean);
      changed++;
    }

    if (changed === 0) return 0;
    this._overlayItems = [...overlayByUid.values()];
    this._mergeItems(this._seedItems, [...this._overlayItems, ...this._userCustomItems]);

    if (persist && this._liveCachePath) {
      await fs
        .writeFile(
          this._liveCachePath,
          JSON.stringify({
            syncedAt: this._lastSyncedAt || new Date().toISOString(),
            autoSyncIntervalHours: 24,
            items: this._overlayItems,
          }),
          "utf8"
        )
        .catch(() => {});
    }
    return changed;
  }
}
