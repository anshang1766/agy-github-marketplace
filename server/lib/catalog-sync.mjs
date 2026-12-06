/**
 * Live + Seed Catalog Manager (`CatalogRegistry`).
 *
 * Combines:
 * 1. Built-in `server/data/seed-catalog.json` (1,000+ Antigravity plugins & standalone Agent Skills,
 *    all with Simplified Chinese descriptions) for instant zero-latency browsing.
 * 2. Live online sync from public community plugin index (`index.json`) with automatic Chinese translation
 *    for any newly discovered plugins.
 * 3. Sub-millisecond bilingual search (matches both Chinese & English terms), filtering, sorting, and pagination.
 */

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeSlug } from "./repo-scanner.mjs";
import { hasChinese } from "./translator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEED_PATH = path.resolve(__dirname, "../data/seed-catalog.json");
const LIVE_REGISTRY_URL = "https://domush.github.io/antigravity-plugin-registry/index.json";
const LIVE_DENYLIST_URL = "https://domush.github.io/antigravity-plugin-registry/denylist.json";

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

export class CatalogRegistry {
  constructor({ store, translator }) {
    this.store = store;
    this.translator = translator;
    this._items = [];
    this._lastSyncedAt = "";
    this._liveCachePath = "";
  }

  async init() {
    this._liveCachePath = path.join(this.store.dataDir, "live-registry-overlay.json");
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

    this._mergeItems(seedItems, overlayItems);
  }

  _mergeItems(seedItems, overlayItems = []) {
    const byUid = new Map();
    for (const item of seedItems) {
      if (item?.uid) byUid.set(item.uid.toLowerCase(), item);
    }
    for (const item of overlayItems) {
      if (!item?.uid) continue;
      const key = item.uid.toLowerCase();
      const existing = byUid.get(key);
      if (existing) {
        // Preserve Chinese seed description when existing already has Chinese!
        const keepDesc = hasChinese(existing.description) ? existing.description : item.description;
        byUid.set(key, {
          ...existing,
          description: keepDesc,
          stars: Math.max(existing.stars || 0, item.stars || 0),
          updatedAt: item.updatedAt || existing.updatedAt,
        });
      } else {
        byUid.set(key, item);
      }
    }
    this._items = [...byUid.values()];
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
    return {
      total: this._items.length,
      plugins,
      skills,
      uiPanels,
      mcpCount,
      lastSyncedAt: this._lastSyncedAt,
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
    const q = query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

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

      if (tokens.length > 0) {
        const hay = `${it.displayName} ${it.slug} ${it.repoId} ${it.subpath || ""} ${
          it.description
        } ${it.descriptionEn || ""} ${(it.tags || []).join(" ")}`.toLowerCase();
        for (const tok of tokens) {
          if (!hay.includes(tok)) return false;
        }
      }
      return true;
    });

    matched.sort((a, b) => {
      if (sort === "stars") {
        return (b.stars || 0) - (a.stars || 0);
      }
      if (sort === "updated") {
        return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
      }
      if (sort === "name") {
        return String(a.displayName || "").localeCompare(String(b.displayName || ""));
      }
      const scoreA =
        (a.curated ? 60 : 0) +
        (a.hasUi ? 25 : 0) +
        Math.log10((a.stars || 0) + 1) * 22;
      const scoreB =
        (b.curated ? 60 : 0) +
        (b.hasUi ? 25 : 0) +
        Math.log10((b.stars || 0) + 1) * 22;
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
    const [idxRes, denyRes] = await Promise.all([
      fetch(LIVE_REGISTRY_URL, { signal: AbortSignal.timeout(16_000) }),
      fetch(LIVE_DENYLIST_URL, { signal: AbortSignal.timeout(10_000) }).catch(() => null),
    ]);
    if (!idxRes.ok) {
      throw new Error(`同步云端插件索引失败 (HTTP ${idxRes.status})`);
    }
    const idx = await idxRes.json();
    const deny = denyRes && denyRes.ok ? await denyRes.json() : { blockedRepos: [] };
    const blocked = new Set((deny.blockedRepos || []).map((x) => String(x).toLowerCase()));
    blocked.add("agy-github-marketplace");

    const existingMap = new Map(this._items.map((x) => [x.uid.toLowerCase(), x]));
    const liveItems = [];
    const brandNewItems = [];

    for (const p of idx.plugins || []) {
      const repoId = p.id;
      if (!repoId || blocked.has(repoId.toLowerCase())) continue;
      const [owner, repo] = repoId.split("/");
      const comps = p.surface?.components || [];
      const hasUi = Boolean(p.surface?.hasSidebarUi);
      const riskTier = comps.includes("hooks")
        ? "yellow"
        : comps.includes("mcp_stdio") || comps.includes("mcp_remote")
        ? "blue"
        : "green";

      const uid = `plugin:${repoId}`;
      const existing = existingMap.get(uid.toLowerCase());
      const rawSummary = (p.summary || "Antigravity 社区扩展插件").slice(0, 220);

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
        stars: p.stats?.stars || 0,
        updatedAt: p.stats?.pushedAt || p.release?.publishedAt || "",
        category:
          existing?.category ||
          (hasUi ? "ui-monitor" : comps.includes("mcp_stdio") ? "mcp-connectors" : "workflow-dev"),
        riskTier,
        hasUi,
        components: comps,
        tags: (p.tags || []).slice(0, 4),
        curated: Boolean(existing?.curated),
      };

      liveItems.push(entry);
      if (!hasChinese(entry.description)) {
        brandNewItems.push(entry);
      }
    }

    // Automatically translate any brand-new English plugins discovered from cloud sync!
    if (this.translator && brandNewItems.length > 0) {
      await this.translator.translateItems(brandNewItems, { maxOnline: 25, concurrency: 5 });
    }

    const syncedAt = new Date().toISOString();
    this._lastSyncedAt = syncedAt;
    this._mergeItems(this._items, liveItems);

    await fs
      .writeFile(
        this._liveCachePath,
        JSON.stringify({ syncedAt, items: liveItems }),
        "utf8"
      )
      .catch(() => {});

    return this.getStats();
  }
}
