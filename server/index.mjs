#!/usr/bin/env node
/**
 * Antigravity GitHub Plugin & Skill Marketplace — MCP Server & MCP App Host.
 *
 * Performance Architecture (Zero Pre-Mount Black Screen):
 * - Avoids static top-level imports of heavy catalog/scanner modules so Node starts in <25ms.
 * - Pre-caches `ui/dist/marketplace.html` in memory (with fast `mtimeMs` hot-reload check).
 * - Connects `StdioServerTransport` immediately and returns from `open_marketplace` in <1ms
 *   so Antigravity mounts the `ui://` iframe on Frame 0 and displays the Starlight Boot Loader
 *   immediately while `./lib/service.mjs` warms up asynchronously in the background.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  BRIDGE_CONNECT_DOMAINS,
  ensureLocalLoopbackBridge,
  readActiveBridgeInfo,
} from "./lib/local-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_RESOURCE_URI = "ui://agy-github-marketplace/app.html";
const UI_HTML_PATH =
  process.env.AGY_MARKET_HTML_PATH ||
  path.resolve(__dirname, "../ui/dist/marketplace.html");

function parseCliArgs(argv) {
  const opts = { dataDir: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data-dir" && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (a.startsWith("--data-dir=")) {
      opts.dataDir = a.slice("--data-dir=".length);
    }
  }
  return opts;
}

const cliOpts = parseCliArgs(process.argv.slice(2));

const mcpServer = new McpServer({
  name: "github-marketplace",
  version: "1.3.0",
});

// Pre-warm single-file UI bundle into RAM immediately (auto-refreshes if mtime changes after self-update)
let cachedUiHtml = "";
let cachedUiMtimeMs = 0;
let activeBridgeInfo = null;

function injectBridgeMeta(html, info) {
  if (!info?.url || !info?.bridgeKey) return html;
  const scriptTag = `<script>window.__AGY_LOCAL_BRIDGE__=${JSON.stringify(info)};</script>`;
  return html.replace("<head>", `<head>\n  ${scriptTag}`);
}

async function getUiHtml() {
  let baseHtml = cachedUiHtml;
  try {
    const st = await fs.stat(UI_HTML_PATH);
    if (!baseHtml || st.mtimeMs !== cachedUiMtimeMs) {
      baseHtml = await fs.readFile(UI_HTML_PATH, "utf8");
      cachedUiHtml = baseHtml;
      cachedUiMtimeMs = st.mtimeMs;
    }
  } catch {
    if (!baseHtml) {
      baseHtml = await fs.readFile(UI_HTML_PATH, "utf8");
      cachedUiHtml = baseHtml;
    }
  }
  const info = activeBridgeInfo || (await readActiveBridgeInfo(cliOpts.dataDir));
  if (info) activeBridgeInfo = info;
  return injectBridgeMeta(baseHtml, info);
}

const uiWarmupPromise = getUiHtml().catch(() => {});

// Fast, timeout-guarded workspace roots discovery with short TTL cache
let cachedRoots = null;
let cachedRootsAt = 0;

async function discoverWorkspaceRoots() {
  const now = Date.now();
  if (cachedRoots && now - cachedRootsAt < 15_000) {
    return cachedRoots;
  }
  try {
    const caps = mcpServer.server.getClientCapabilities?.();
    if (!caps?.roots) {
      cachedRoots = [];
      cachedRootsAt = now;
      return [];
    }
    const res = await Promise.race([
      mcpServer.server.listRoots(),
      new Promise((resolve) => setTimeout(() => resolve(null), 350)),
    ]);
    if (!res) return cachedRoots || [];
    const roots = [];
    for (const root of res?.roots || []) {
      if (root?.uri?.startsWith("file://")) {
        roots.push(fileURLToPath(root.uri));
      }
    }
    cachedRoots = [...new Set(roots)];
    cachedRootsAt = now;
    return cachedRoots;
  } catch {
    return cachedRoots || [];
  }
}

// Lazy singleton service loader — dynamically imports heavy modules off the critical UI mount path
let serviceReadyPromise = null;

function getService() {
  if (!serviceReadyPromise) {
    serviceReadyPromise = (async () => {
      const { createMarketplaceService } = await import("./lib/service.mjs");
      const svc = createMarketplaceService({
        dataDir: cliOpts.dataDir,
        resolveWorkspaceRoots: discoverWorkspaceRoots,
      });
      await svc.init();
      return svc;
    })().catch((err) => {
      serviceReadyPromise = null;
      throw err;
    });
  }
  return serviceReadyPromise;
}

function okResult(text, structuredContent = {}) {
  return {
    content: [{ type: "text", text }],
    structuredContent,
  };
}

function errResult(err) {
  const msg = err?.message || String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${msg}` }],
    structuredContent: { error: msg },
  };
}

// ---------------------------------------------------------------------------
// 1. Register MCP App UI Resource
// ---------------------------------------------------------------------------
mcpServer.registerResource(
  "github-marketplace-ui",
  UI_RESOURCE_URI,
  {
    title: "反重力 GitHub 插件与技能市场",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
        csp: {
          resourceDomains: [
            "https://avatars.githubusercontent.com",
            "https://img.shields.io",
          ],
          connectDomains: BRIDGE_CONNECT_DOMAINS,
        },
      },
    },
  },
  async () => {
    const html = await getUiHtml();
    return {
      contents: [
        {
          uri: UI_RESOURCE_URI,
          mimeType: "text/html;profile=mcp-app",
          text: html,
        },
      ],
    };
  }
);

// ---------------------------------------------------------------------------
// 2. Entrypoint Tool (Left Sidebar `global` + Right Side Pane `aux_pane` + Model)
// ---------------------------------------------------------------------------
mcpServer.registerTool(
  "open_marketplace",
  {
    title: "GitHub 插件市场",
    description:
      "打开反重力 GitHub 插件与技能市场可视化面板（内置 1,260+ 全中文插件与技能索引，支持云端同步、GitHub 全网搜索、仓库解析与一键安装）。",
    inputSchema: {
      initialTab: z
        .enum(["daily", "featured", "search", "inspect", "upload", "installed", "settings"])
        .optional()
        .describe("初始打开的页签（daily 为每日推荐与每周一更新的七日 Star 飙升榜）"),
      initialQuery: z
        .string()
        .optional()
        .describe("可选的初始搜索词或 GitHub 仓库地址"),
    },
    _meta: {
      ui: {
        resourceUri: UI_RESOURCE_URI,
        visibility: ["model", "app"],
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: "GitHub 插件市场" },
          { type: "aux_pane", title: "GitHub 插件市场" },
        ],
      },
    },
  },
  async ({ initialTab = "featured", initialQuery = "" } = {}) => {
    try {
      // CRITICAL FOR ZERO BLACK-SCREEN:
      // Antigravity waits for `open_marketplace` to return BEFORE mounting the `ui://` iframe!
      // Kick off background warmup without awaiting and return in <1ms so the iframe mounts
      // immediately and displays the Starlight Orbital Boot Animation from millisecond 0!
      getService().catch(() => {});
      const note = initialQuery
        ? `已打开反重力 GitHub 插件与技能市场面板（初始检索：「${initialQuery}」）。`
        : "已打开反重力 GitHub 插件与技能市场面板（内置 1,260+ 全中文插件与技能索引）。";
      return okResult(note, {
        initialTab,
        initialQuery,
      });
    } catch (err) {
      return errResult(err);
    }
  }
);

// ---------------------------------------------------------------------------
// 3. Model-Callable Natural Language Tools
// ---------------------------------------------------------------------------
mcpServer.registerTool(
  "get_daily_recommendations",
  {
    title: "获取每日推荐与本周七日 Star 飙升榜",
    description:
      "获取插件市场「每日推荐」（每日从本周飙升池轮换精选）以及每周一自动更新的「近 7 天 GitHub Star 上涨最快」的热门插件与 Skill 榜单。",
    inputSchema: {
      kindFilter: z
        .enum(["all", "plugin", "skill"])
        .optional()
        .describe("类型筛选：默认 all（插件优先），plugin 仅看反重力插件，skill 仅看独立技能"),
      leaderboardSort: z
        .enum(["surge", "gain", "rate"])
        .optional()
        .describe("周榜排序：默认 surge（综合飙升热度），gain（7日净增 Star），rate（7日涨幅比例）"),
    },
  },
  async ({ kindFilter = "all", leaderboardSort = "surge" } = {}) => {
    try {
      const service = await getService();
      const data = await service.getTrending({
        kindFilter,
        leaderboardSort,
        rotationOffset: 0,
        dailyCount: 6,
        leaderboardLimit: 15,
      });
      const dailyLines = (data.dailyPicks || []).map(
        (it, i) =>
          `${i + 1}. ${it.isCrownPick ? "👑 " : ""}[${it.kind === "skill" ? "Skill" : "Plugin"}] **${
            it.displayName
          }** (\`${it.repoId}\`, 近7天 +${it.weeklyStarGain} ⭐ / 总 ⭐ ${it.stars}) — ${it.description}`
      );
      const weeklyLines = (data.weeklyLeaderboard || []).slice(0, 10).map(
        (it, i) =>
          `#${i + 1} [${it.kind === "skill" ? "Skill" : "Plugin"}] **${it.displayName}** (\`${
            it.repoId
          }\`) — 🔥 7天 +${it.weeklyStarGain} ⭐（总 ⭐ ${it.stars}）｜${it.recommendReason}`
      );
      const summary = [
        `✨ **反重力插件市场 · 每日推荐**（${data.todayKey} ${data.weekdayLabel}）`,
        `📅 本周飙升池周期：${data.weekMonday}（周一）~ ${data.weekSunday}（周日）｜下次周榜换新：${data.nextMonday}（周一）`,
        "",
        "### 🌅 今日轮换主打推荐",
        ...(dailyLines.length ? dailyLines : ["暂无推荐项"]),
        "",
        "### 📈 本周七日 Star 飙升 Top 10（每周一更新）",
        ...(weeklyLines.length ? weeklyLines : ["暂无周榜数据"]),
      ].join("\n");
      return okResult(summary, data);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "search_github_extensions",
  {
    title: "搜索插件与 Skill 技能",
    description:
      "优先在内置 1000+ 扩展索引中秒级检索匹配的插件与 Skill，并可同时在 GitHub 全网实时搜索更多仓库。",
    inputSchema: {
      query: z.string().describe("搜索关键词，例如 playwright, pdf, context, quota, react"),
      preset: z
        .enum(["catalog", "ecosystem", "antigravity", "skills", "plugins", "raw"])
        .optional()
        .describe("检索模式：默认 catalog 先查内置千级索引；设为 ecosystem/antigravity/skills/raw 则查 GitHub 全网 API"),
      sort: z
        .enum(["stars", "updated", "best-match"])
        .optional()
        .describe("排序方式，默认 stars"),
    },
  },
  async ({ query = "", preset = "catalog", sort = "stars" } = {}) => {
    try {
      const service = await getService();
      if (preset === "catalog") {
        const catRes = await service.queryCatalog({
          query,
          sort: sort === "stars" ? "stars" : "recommended",
          pageSize: 15,
        });
        if (catRes.items.length > 0) {
          const lines = catRes.items.map(
            (it, i) =>
              `${i + 1}. [${it.kind === "skill" ? "Skill" : "Plugin"}] **${it.displayName}** (\`${it.repoId}${
                it.subpath ? "#" + it.subpath : ""
              }\`, ⭐ ${it.stars}) — ${it.description}`
          );
          return okResult(
            `在扩展索引中匹配到 ${catRes.totalMatched} 项结果（展示前 ${lines.length} 项）：\n${lines.join("\n")}`,
            catRes
          );
        }
      }

      const res = await service.searchGitHub({
        query,
        preset: preset === "catalog" ? "ecosystem" : preset,
        sort,
        perPage: 12,
      });
      const lines = res.items.slice(0, 10).map(
        (it, i) =>
          `${i + 1}. **${it.fullName}** (⭐ ${it.stars}) — ${it.description}`
      );
      const summary =
        lines.length > 0
          ? `在 GitHub 全网找到 ${res.totalCount} 个相关仓库（前 ${lines.length} 个）：\n${lines.join("\n")}`
          : `未找到匹配 "${query}" 的仓库。`;
      return okResult(summary, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "inspect_github_repo",
  {
    title: "深度解析 GitHub 仓库套件结构",
    description:
      "扫描任意 GitHub 仓库（owner/repo 或完整 URL），识别其中包含的所有 SKILL.md 技能、子插件、MCP 配置、Hooks 与安全风险等级。",
    inputSchema: {
      repoInput: z.string().describe("GitHub 仓库，例如 anthropics/skills 或 https://github.com/obra/superpowers"),
    },
  },
  async ({ repoInput }) => {
    try {
      const service = await getService();
      const res = await service.inspectRepo({ repoInput });
      const skillNames = res.skills.slice(0, 20).map((s) => `${s.name} (${s.subpath || "root"})`).join(", ");
      const subPluginNames = res.subPlugins.slice(0, 15).map((p) => `${p.name} (${p.subpath})`).join(", ");
      const summary = [
        `仓库: ${res.repo.fullName} (⭐ ${res.repo.stars})`,
        `布局类型: ${res.layout.summary}`,
        `安全评估: ${res.security.riskTier.toUpperCase()} — ${res.security.findings.join("；")}`,
        res.skills.length > 0 ? `发现技能 (${res.skills.length}): ${skillNames}${res.skills.length > 20 ? " ..." : ""}` : "",
        res.subPlugins.length > 0 ? `发现子插件 (${res.subPlugins.length}): ${subPluginNames}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return okResult(summary, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "install_github_extension",
  {
    title: "从 GitHub 一键安装插件或 Skill",
    description:
      "从 GitHub 仓库一键安装整个插件（自动转换多平台插件或多技能合集为反重力原生插件）或单独安装指定子路径下的单个 SKILL.md 技能。",
    inputSchema: {
      repoInput: z.string().describe("GitHub 仓库地址或 owner/repo"),
      subpath: z
        .string()
        .optional()
        .describe("可选：仓库内子目录路径（例如单独安装某个技能 skills/pdf 或子插件 plugins/commit-commands）"),
      installKind: z
        .enum(["auto", "plugin", "skill"])
        .optional()
        .describe("安装类型：skill 安装为独立技能，plugin 安装为反重力插件包，默认 auto 自动判断"),
      scope: z
        .enum(["global", "workspace"])
        .optional()
        .describe("安装位置：global 全局目录 (~/.gemini/config) 或 workspace 当前工作区 (.agents)"),
      targetSlug: z.string().optional().describe("可选自定义安装目录名"),
    },
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.install(args);
      const extra = res.customizationLink ? `\n管理链接: [${res.slug}](${res.customizationLink})` : "";
      return okResult(`${res.message}\n安装路径: ${res.destDir}${extra}`, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "list_installed_extensions",
  {
    title: "查看本地已安装的插件与技能",
    description: "列出全局与当前工作区已安装的所有反重力插件及独立 Agent 技能。",
    inputSchema: {},
  },
  async () => {
    try {
      const service = await getService();
      const boot = await service.getBootstrap({});
      const lines = boot.installed.map(
        (it) =>
          `- [${it.enabled ? "已启用" : "已停用"}] (${it.scope}/${it.kind}) **${it.displayName}** (\`${it.dirName}\`) — ${it.description}`
      );
      return okResult(
        lines.length ? `本地共发现 ${lines.length} 项扩展：\n${lines.join("\n")}` : "当前暂无已安装的第三方扩展。",
        { installed: boot.installed }
      );
    } catch (err) {
      return errResult(err);
    }
  }
);

// ---------------------------------------------------------------------------
// 4. App-Only Interactive Tools (`visibility: ["app"]`)
// ---------------------------------------------------------------------------
const APP_ONLY_META = { ui: { visibility: ["app"] } };

mcpServer.registerTool(
  "mp_bootstrap",
  {
    title: "Bootstrap Marketplace UI",
    description: "App-only bootstrap endpoint",
    inputSchema: {
      workspaceRoot: z.string().optional(),
      initialTab: z.string().optional(),
      initialQuery: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    try {
      const service = await getService();
      return okResult("ok", await service.getBootstrap(args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_get_trending",
  {
    title: "App Get Daily Picks & Weekly Star Surge",
    description: "App-only instant daily recommendations and Monday 7-day star surge leaderboard",
    inputSchema: {
      kindFilter: z.enum(["all", "plugin", "skill"]).optional(),
      leaderboardSort: z.enum(["surge", "gain", "rate"]).optional(),
      rotationOffset: z.number().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    try {
      const service = await getService();
      return okResult("ok", await service.getTrending(args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_refresh_trending",
  {
    title: "App Refresh Weekly Star Surge Dataset",
    description: "App-only live 7-day star surge refresh",
    inputSchema: {
      forceLive: z.boolean().optional(),
      kindFilter: z.enum(["all", "plugin", "skill"]).optional(),
      leaderboardSort: z.enum(["surge", "gain", "rate"]).optional(),
      rotationOffset: z.number().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    try {
      const service = await getService();
      const res = await service.refreshTrending(args);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_query_catalog",
  {
    title: "Query Indexed Extensions Catalog",
    description: "App-only fast in-memory catalog search, filter, sort, and pagination",
    inputSchema: {
      query: z.string().optional(),
      kindFilter: z.string().optional(),
      category: z.string().optional(),
      sort: z.string().optional(),
      page: z.number().optional(),
      pageSize: z.number().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    try {
      const service = await getService();
      return okResult("ok", await service.queryCatalog(args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_sync_registry",
  {
    title: "Sync Live Cloud Plugin Registry",
    description: "App-only live registry sync",
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    try {
      const service = await getService();
      const res = await service.syncRegistry();
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_search_github",
  {
    title: "App Search GitHub",
    description: "App-only GitHub search",
    inputSchema: {
      query: z.string().optional(),
      preset: z.string().optional(),
      sort: z.string().optional(),
      page: z.number().optional(),
      perPage: z.number().optional(),
      forceRefresh: z.boolean().optional(),
      workspaceRoot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args = {}) => {
    try {
      const service = await getService();
      return okResult("ok", await service.searchGitHub(args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_inspect_repo",
  {
    title: "App Inspect GitHub Repo",
    description: "App-only repository deep scanner",
    inputSchema: {
      repoInput: z.string(),
      forceRefresh: z.boolean().optional(),
      workspaceRoot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      return okResult("ok", await service.inspectRepo(args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_preview_skill",
  {
    title: "App Preview Skill Markdown",
    description: "App-only skill markdown reader",
    inputSchema: {
      repoInput: z.string(),
      skillFile: z.string(),
      ref: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      return okResult("ok", await service.previewSkillMarkdown(args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_read_local_readme",
  {
    title: "App Read Local Extension Doc",
    description: "App-only local markdown reader",
    inputSchema: {
      itemPath: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      return okResult("ok", await service.readLocalReadme(args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_open_folder",
  {
    title: "App Open Extension Directory",
    description: "Opens installed plugin/skill folder in system file explorer",
    inputSchema: {
      itemPath: z.string(),
      workspaceRoot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      return okResult("ok", await service.dispatchAppTool("mp_open_folder", args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_install",
  {
    title: "App One-Click Install",
    description: "App-only installer",
    inputSchema: {
      repoInput: z.string(),
      subpath: z.string().optional(),
      installKind: z.enum(["auto", "plugin", "skill"]).optional(),
      scope: z.enum(["global", "workspace", ""]).optional(),
      targetSlug: z.string().optional(),
      workspaceRoot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.install(args);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_toggle",
  {
    title: "App Toggle Local Extension",
    description: "App-only enable/disable",
    inputSchema: {
      kind: z.enum(["plugin", "skill"]),
      scope: z.enum(["global", "workspace"]),
      dirName: z.string(),
      enable: z.boolean(),
      workspaceRoot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.toggle(args);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_uninstall",
  {
    title: "App Uninstall Local Extension",
    description: "App-only uninstaller",
    inputSchema: {
      kind: z.enum(["plugin", "skill"]),
      scope: z.enum(["global", "workspace"]),
      dirName: z.string(),
      workspaceRoot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.uninstall(args);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_update",
  {
    title: "App Update Local Extension",
    description: "App-only one-click updater",
    inputSchema: {
      kind: z.enum(["plugin", "skill"]),
      scope: z.enum(["global", "workspace"]),
      dirName: z.string(),
      workspaceRoot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.updateInstalledItem(args);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_toggle_favorite",
  {
    title: "App Toggle Favorite",
    description: "App-only favorite toggle",
    inputSchema: {
      repoId: z.string(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      return okResult("ok", await service.toggleFavorite(args));
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_save_settings",
  {
    title: "App Save Settings",
    description: "App-only settings persistence",
    inputSchema: {
      githubToken: z.string().optional(),
      gitMirrorPrefix: z.string().optional(),
      defaultScope: z.enum(["global", "workspace"]).optional(),
      autoInstallDeps: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.saveSettings(args);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_upload_local",
  {
    title: "App Upload Local Extension",
    description: "App-only local zip/SKILL.md/folder uploader and installer",
    inputSchema: {
      fileName: z.string().optional(),
      dataBase64: z.string().optional(),
      localDirPath: z.string().optional(),
      installKind: z.enum(["auto", "plugin", "skill"]).optional(),
      scope: z.enum(["global", "workspace"]).optional(),
      targetSlug: z.string().optional(),
      allowHighRisk: z.boolean().optional(),
      workspaceRoot: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.uploadLocal(args);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_prepare_submission",
  {
    title: "App Prepare Community Submission",
    description: "App-only pre-check and security audit for public marketplace submission",
    inputSchema: {
      repoInput: z.string(),
      subpath: z.string().optional(),
      displayName: z.string().optional(),
      description: z.string().optional(),
      category: z.string().optional(),
      kind: z.enum(["auto", "plugin", "skill"]).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.prepareSubmission(args);
      return okResult("静态预审通过", res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_submit_community",
  {
    title: "App Submit Extension to Community",
    description: "App-only submitter to local & global community catalog",
    inputSchema: {
      repoInput: z.string(),
      subpath: z.string().optional(),
      displayName: z.string().optional(),
      description: z.string().optional(),
      category: z.string().optional(),
      kind: z.enum(["auto", "plugin", "skill"]).optional(),
      localOnly: z.boolean().optional(),
      openBrowser: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const service = await getService();
      const res = await service.submitToCommunity(args);
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_check_self_update",
  {
    title: "App Check Marketplace Self Update",
    description: "App-only check for newer marketplace version",
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    try {
      const service = await getService();
      const res = await service.dispatchAppTool("mp_check_self_update", {});
      return okResult("ok", res);
    } catch (err) {
      return errResult(err);
    }
  }
);

mcpServer.registerTool(
  "mp_self_update",
  {
    title: "App Self Update Marketplace",
    description: "App-only one-click self-updater",
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    try {
      const service = await getService();
      const res = await service.dispatchAppTool("mp_self_update", {});
      // Force UI HTML cache refresh after self-update replaces ui/dist/marketplace.html
      cachedUiMtimeMs = 0;
      return okResult(res.message, res);
    } catch (err) {
      return errResult(err);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  await uiWarmupPromise;
  // Warm up catalog & local loopback fallback bridge off the stdio critical path!
  setImmediate(() => {
    getService().catch((err) => {
      console.error("[agy-github-marketplace] Background warmup error:", err);
    });
    ensureLocalLoopbackBridge({
      getService,
      dataDir: cliOpts.dataDir,
      onSelfUpdate: () => {
        cachedUiMtimeMs = 0;
      },
    })
      .then((info) => {
        if (info) activeBridgeInfo = info;
      })
      .catch(() => {});
  });
}

main().catch((err) => {
  console.error("[agy-github-marketplace] Fatal startup error:", err);
  process.exit(1);
});
