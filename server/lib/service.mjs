import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { CatalogRegistry, MARKET_CATEGORIES } from "./catalog-sync.mjs";
import { GitHubClient, parseGitHubInput } from "./github-client.mjs";
import {
  checkMarketplaceSelfUpdate,
  installFromGitHub,
  installFromLocalUpload,
  openLocalExtensionFolder,
  selfUpdateMarketplace,
  toggleLocalExtension,
  uninstallLocalExtension,
} from "./installer.mjs";
import { scanAllLocalExtensions } from "./local-scanner.mjs";
import { inspectGitHubRepository, sanitizeSlug } from "./repo-scanner.mjs";
import { MarketplaceStore } from "./store.mjs";
import { DescriptionTranslator, hasChinese } from "./translator.mjs";
import { TrendingRecommender } from "./trending-recommender.mjs";

const execFileAsync = promisify(execFile);
const COMMUNITY_REPO = "anshang1766/agy-github-marketplace";

async function openBrowserUrl(url, { restrictToCommunityIssue = false } = {}) {
  if (typeof url !== "string" || !/^https?:\/\/[^\s"'<>]+$/i.test(url.trim())) {
    throw new Error("无效的外部链接地址。");
  }
  const cleanUrl = url.trim();
  if (
    restrictToCommunityIssue &&
    !cleanUrl.startsWith(`https://github.com/${COMMUNITY_REPO}/issues/new?`)
  ) {
    throw new Error("仅允许打开官方开源仓库的投稿页面链接。");
  }
  try {
    if (process.platform === "win32") {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "Start-Process $env:AGY_OPEN_URL"],
        { env: { ...process.env, AGY_OPEN_URL: cleanUrl }, timeout: 8000 }
      );
    } else if (process.platform === "darwin") {
      await execFileAsync("open", [cleanUrl], { timeout: 6000 });
    } else {
      await execFileAsync("xdg-open", [cleanUrl], { timeout: 6000 });
    }
    return true;
  } catch {
    return false;
  }
}

async function openExternalUrlSafe(url) {
  return openBrowserUrl(url, { restrictToCommunityIssue: true });
}

export function createMarketplaceService({
  dataDir,
  resolveWorkspaceRoots = async () => [],
  autoSync = true,
  autoSyncIntervalMs,
} = {}) {
  const store = new MarketplaceStore({ dataDir });
  const translator = new DescriptionTranslator({ dataDir: store.dataDir });
  const github = new GitHubClient({ store });
  const catalog = new CatalogRegistry({ store, translator, github });
  const trending = new TrendingRecommender({ store, translator, github, catalog });

  async function init() {
    await store.init();
    await translator.init();
    await catalog.init();
    await trending.init();
    if (autoSync) {
      catalog.startAutoSyncScheduler({
        ...(autoSyncIntervalMs ? { intervalMs: autoSyncIntervalMs } : {}),
        onPeriodicCheck: async () => {
          if (trending.isMondayUpdateDue()) {
            await trending.refreshWeeklyTrending({ forceLive: false });
          }
        },
      });
    }
  }

  async function resolveRoots(explicitWorkspaceRoot = "") {
    if (explicitWorkspaceRoot && explicitWorkspaceRoot.trim()) {
      return [path.resolve(explicitWorkspaceRoot.trim())];
    }
    try {
      const discovered = await resolveWorkspaceRoots();
      if (Array.isArray(discovered) && discovered.length > 0) {
        return discovered;
      }
    } catch {
      // ignore
    }
    return [];
  }

  async function localizeInstalledItems(items = [], { allowOnline = false } = {}) {
    if (allowOnline) {
      await translator.translateItems(items, { maxOnline: 10, concurrency: 4 });
      return items;
    }
    // Instant cache-only translation on bootstrap critical path (0ms network block),
    // then warm any uncached online translations asynchronously in background!
    await translator.translateItems(items, { maxOnline: 0 });
    const uncached = items.filter((it) => it?.description && !hasChinese(it.description));
    if (uncached.length > 0) {
      const clones = uncached.map((it) => ({ description: it.description }));
      translator.translateItems(clones, { maxOnline: 10, concurrency: 4 }).catch(() => {});
    }
    return items;
  }

  async function getSummary({ initialTab = "featured", initialQuery = "" } = {}) {
    const local = await scanAllLocalExtensions({ workspaceRoots: await resolveRoots() });
    const stats = catalog.getStats();
    return {
      initialTab,
      initialQuery,
      catalogStats: stats,
      installedCount: local.items.length,
    };
  }

  async function getBootstrap({
    workspaceRoot = "",
    initialTab = "featured",
    initialQuery = "",
  } = {}) {
    const roots = await resolveRoots(workspaceRoot);
    const local = await scanAllLocalExtensions({ workspaceRoots: roots });
    await localizeInstalledItems(local.items);
    const favorites = store.getFavorites();
    const firstPage = catalog.query({
      query: initialTab === "featured" ? initialQuery : "",
      kindFilter: "all",
      category: "all",
      sort: "recommended",
      page: 1,
      pageSize: 36,
      favorites,
    });

    return {
      initialTab,
      initialQuery,
      categories: MARKET_CATEGORIES,
      catalogPage: firstPage,
      trending: trending.getPayload({
        kindFilter: "all",
        leaderboardSort: "surge",
        rotationOffset: 0,
      }),
      installed: local.items,
      installedByRepo: local.installedByRepo,
      workspaceRoot: local.workspaceRoot,
      hasWorkspace: Boolean(local.workspaceRoot),
      favorites,
      settings: store.getPublicSettings(),
      rateLimit: store.getRateLimit(),
    };
  }

  async function getTrending({
    kindFilter = "all",
    leaderboardSort = "surge",
    rotationOffset = 0,
    dailyCount = 6,
    leaderboardLimit = 30,
  } = {}) {
    return trending.getPayload({
      kindFilter,
      leaderboardSort,
      rotationOffset,
      dailyCount,
      leaderboardLimit,
    });
  }

  async function refreshTrending({
    forceLive = true,
    kindFilter = "all",
    leaderboardSort = "surge",
    rotationOffset = 0,
  } = {}) {
    await trending.refreshWeeklyTrending({ forceLive });
    const payload = trending.getPayload({
      kindFilter,
      leaderboardSort,
      rotationOffset,
    });
    const firstPage = catalog.query({
      page: 1,
      pageSize: 36,
      favorites: store.getFavorites(),
    });
    return {
      trending: payload,
      catalogPage: firstPage,
      stats: catalog.getStats(),
      message: `本周七日 Star 飙升榜已刷新（周期：${payload.weekMonday} ~ ${payload.weekSunday}，共收录 ${payload.counts.totalPool} 项高热扩展）！`,
    };
  }

  async function queryCatalog({
    query = "",
    kindFilter = "all",
    category = "all",
    sort = "recommended",
    page = 1,
    pageSize = 36,
  } = {}) {
    let res = catalog.query({
      query,
      kindFilter,
      category,
      sort,
      page,
      pageSize,
      favorites: store.getFavorites(),
    });

    // Federated Live GitHub Fallback: when searching on Page 1 and local catalog has < 8 matches,
    // automatically query GitHub with bilingual synonym expansion & ingest new repos into catalog!
    const trimmed = query.trim();
    if (
      trimmed.length >= 2 &&
      Number(page) === 1 &&
      kindFilter !== "favorites" &&
      res.totalMatched < 8
    ) {
      try {
        const liveRes = await github.searchRepositoriesExpanded({
          query: trimmed,
          preset: kindFilter === "skill" ? "skills" : "ecosystem",
          sort: "stars",
          page: 1,
          perPage: 20,
        });
        const ingested = await catalog.ingestSearchItems(liveRes.items || []);
        if (ingested > 0) {
          res = catalog.query({
            query,
            kindFilter,
            category,
            sort,
            page,
            pageSize,
            favorites: store.getFavorites(),
          });
        }
      } catch {
        // Keep local results if offline
      }
    }

    // Ensure any uncached English descriptions on current page are translated seamlessly
    await translator.translateItems(res.items, { maxOnline: 12, concurrency: 5 });
    return res;
  }

  async function syncRegistry() {
    const stats = await catalog.syncLiveRegistry();
    trending.recordDailyStarSnapshot().catch(() => {});
    const firstPage = catalog.query({
      page: 1,
      pageSize: 36,
      favorites: store.getFavorites(),
    });
    return {
      stats,
      catalogPage: firstPage,
      trending: trending.getPayload(),
      message: `云端扩展索引同步完成：当前共收录 ${stats.total} 项扩展（${stats.plugins} 个插件 + ${stats.skills} 个独立技能）！`,
    };
  }

  async function searchGitHub({
    query = "",
    preset = "ecosystem",
    sort = "stars",
    page = 1,
    perPage = 24,
    forceRefresh = false,
    workspaceRoot = "",
  } = {}) {
    let exactMatchItem = null;
    const trimmed = query.trim();
    if (
      /^https?:\/\/github\.com\//i.test(trimmed) ||
      (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed) && !trimmed.includes(" "))
    ) {
      try {
        const parsed = parseGitHubInput(trimmed);
        const r = await github.getRepo(parsed.owner, parsed.repo, { forceRefresh });
        exactMatchItem = {
          id: r.full_name,
          owner: r.owner?.login || parsed.owner,
          repo: r.name,
          fullName: r.full_name,
          displayName: r.name,
          description: r.description || "暂无仓库简介",
          stars: r.stargazers_count || 0,
          forks: r.forks_count || 0,
          updatedAt: r.pushed_at || r.updated_at || "",
          defaultBranch: r.default_branch || "main",
          language: r.language || "",
          license: r.license?.spdx_id || "",
          topics: Array.isArray(r.topics) ? r.topics.slice(0, 6) : [],
          avatarUrl: r.owner?.avatar_url || "",
          htmlUrl: r.html_url || `https://github.com/${r.full_name}`,
          exactMatch: true,
        };
      } catch {
        // fall through
      }
    }

    const searchRes = await github.searchRepositoriesExpanded({
      query: exactMatchItem ? exactMatchItem.repo : trimmed,
      preset,
      sort,
      page,
      perPage,
      forceRefresh,
    });

    let items = searchRes.items;
    if (exactMatchItem) {
      items = [
        exactMatchItem,
        ...items.filter((x) => x.fullName.toLowerCase() !== exactMatchItem.fullName.toLowerCase()),
      ];
    }

    // Automatically translate English GitHub search descriptions into Simplified Chinese!
    await translator.translateItems(items, { maxOnline: 24, concurrency: 6 });

    const roots = await resolveRoots(workspaceRoot);
    const local = await scanAllLocalExtensions({ workspaceRoots: roots });

    return {
      ...searchRes,
      items,
      installedByRepo: local.installedByRepo,
    };
  }

  async function inspectRepo({ repoInput, forceRefresh = false, workspaceRoot = "" }) {
    const detail = await inspectGitHubRepository({
      github,
      repoInput,
      forceRefresh,
    });

    // Automatically translate English repo & sub-suite descriptions into Simplified Chinese!
    if (detail.repo?.description && !hasChinese(detail.repo.description)) {
      detail.repo.descriptionEn = detail.repo.description;
      detail.repo.description = await translator.translateOne(detail.repo.description);
    }
    await translator.translateItems(detail.skills || [], { maxOnline: 16, concurrency: 5 });
    await translator.translateItems(detail.subPlugins || [], { maxOnline: 16, concurrency: 5 });

    const roots = await resolveRoots(workspaceRoot);
    const local = await scanAllLocalExtensions({ workspaceRoots: roots });
    return {
      ...detail,
      installedByRepo: local.installedByRepo,
    };
  }

  async function previewSkillMarkdown({ repoInput, skillFile, ref = "" }) {
    const parsed = parseGitHubInput(repoInput);
    const text = await github.getFileText(parsed.owner, parsed.repo, skillFile, ref);
    return {
      repoId: parsed.fullName,
      skillFile,
      text: text.length > 60_000 ? text.slice(0, 60_000) + "\n\n...(内容已截断)..." : text,
      rateLimit: store.getRateLimit(),
    };
  }

  async function readLocalReadme({ itemPath }) {
    if (!itemPath || typeof itemPath !== "string") {
      throw new Error("缺少本地路径参数。");
    }
    const resolved = path.resolve(itemPath);
    for (const candidate of ["SKILL.md", "README.zh.md", "README_CN.md", "README.md", "plugin.json"]) {
      const target = path.join(resolved, candidate);
      if (existsSync(target)) {
        const text = await fs.readFile(target, "utf8");
        return {
          file: candidate,
          text: text.length > 60_000 ? text.slice(0, 60_000) + "\n\n...(已截断)..." : text,
        };
      }
    }
    return { file: "", text: "未找到说明文档。" };
  }

  async function install({
    repoInput,
    subpath = "",
    installKind = "auto",
    scope = "",
    targetSlug = "",
    workspaceRoot = "",
  }) {
    const roots = await resolveRoots(workspaceRoot);
    const result = await installFromGitHub({
      github,
      store,
      repoInput,
      subpath,
      installKind,
      scope,
      targetSlug,
      workspaceRoot: roots[0] || "",
    });
    const local = await scanAllLocalExtensions({ workspaceRoots: roots });
    await localizeInstalledItems(local.items);
    const installedItem = local.items.find(
      (x) => x.kind === result.kind && x.scope === result.scope && x.dirName === result.slug
    );
    return {
      ...result,
      installedItem: installedItem || null,
      installed: local.items,
      installedByRepo: local.installedByRepo,
      rateLimit: store.getRateLimit(),
    };
  }

  async function openFolder({ itemPath, workspaceRoot = "" }) {
    const roots = await resolveRoots(workspaceRoot);
    return openLocalExtensionFolder({
      itemPath,
      workspaceRoot: roots[0] || "",
    });
  }

  async function toggle({ kind, scope, dirName, enable, workspaceRoot = "" }) {
    const roots = await resolveRoots(workspaceRoot);
    const result = await toggleLocalExtension({
      kind,
      scope,
      dirName,
      enable,
      workspaceRoot: roots[0] || "",
    });
    const local = await scanAllLocalExtensions({ workspaceRoots: roots });
    await localizeInstalledItems(local.items);
    return {
      ...result,
      installed: local.items,
      installedByRepo: local.installedByRepo,
    };
  }

  async function uninstall({ kind, scope, dirName, workspaceRoot = "" }) {
    const roots = await resolveRoots(workspaceRoot);
    const result = await uninstallLocalExtension({
      kind,
      scope,
      dirName,
      workspaceRoot: roots[0] || "",
    });
    const local = await scanAllLocalExtensions({ workspaceRoots: roots });
    await localizeInstalledItems(local.items);
    return {
      ...result,
      installed: local.items,
      installedByRepo: local.installedByRepo,
    };
  }

  async function updateInstalledItem({ kind, scope, dirName, workspaceRoot = "" }) {
    const roots = await resolveRoots(workspaceRoot);
    const local = await scanAllLocalExtensions({ workspaceRoots: roots });
    const found = local.items.find(
      (x) => x.kind === kind && x.scope === scope && x.dirName === dirName
    );
    if (!found || !found.source?.repoId) {
      throw new Error(`无法更新「${dirName}」：未记录 GitHub 来源仓库信息。`);
    }
    return install({
      repoInput: found.source.repoId,
      subpath: found.source.subpath || "",
      installKind: found.kind,
      scope: found.scope,
      targetSlug: found.dirName,
      workspaceRoot: roots[0] || "",
    });
  }

  async function toggleFavorite({ repoId }) {
    const favorites = await store.toggleFavorite(repoId);
    return { favorites };
  }

  async function saveSettings(patch = {}) {
    const settings = await store.updateSettings(patch);
    await store.clearCache();
    return {
      settings,
      rateLimit: store.getRateLimit(),
      message: "设置已保存并清空检索缓存。",
    };
  }

  async function uploadLocal({
    fileName = "",
    dataBase64 = "",
    localDirPath = "",
    installKind = "auto",
    scope = "",
    targetSlug = "",
    allowHighRisk = false,
    workspaceRoot = "",
  } = {}) {
    const roots = await resolveRoots(workspaceRoot);
    const result = await installFromLocalUpload({
      store,
      fileName,
      dataBase64,
      localDirPath,
      installKind,
      scope,
      targetSlug,
      allowHighRisk: Boolean(allowHighRisk),
      workspaceRoot: roots[0] || "",
    });
    const local = await scanAllLocalExtensions({ workspaceRoots: roots });
    await localizeInstalledItems(local.items);
    const installedItem = local.items.find(
      (x) => x.kind === result.kind && x.scope === result.scope && x.dirName === result.slug
    );
    return {
      ...result,
      installedItem: installedItem || null,
      installed: local.items,
      installedByRepo: local.installedByRepo,
    };
  }

  async function prepareSubmission({
    repoInput = "",
    subpath = "",
    displayName = "",
    description = "",
    category = "",
    kind = "auto",
  } = {}) {
    if (!repoInput || !repoInput.trim()) {
      throw new Error("请填写要投稿的 GitHub 仓库地址（例如 owner/repo 或完整链接）。");
    }
    const parsed = parseGitHubInput(repoInput.trim());
    const cleanSub = (subpath || parsed.subpath || "").replace(/^\/+|\/+$/g, "");
    const detail = await inspectGitHubRepository({
      github,
      repoInput: `${parsed.owner}/${parsed.repo}`,
      forceRefresh: true,
    });

    if (!detail.layout?.isInstallable) {
      throw new Error(
        `未在仓库「${detail.repo.fullName}」中检测到有效的反重力插件 (plugin.json / sidecars / mcp_config.json) 或技能文件 (SKILL.md)。`
      );
    }

    const resolvedKind =
      kind === "skill" || kind === "plugin"
        ? kind
        : detail.layout.type === "single-skill" || (cleanSub && detail.skills.some((s) => s.subpath === cleanSub))
        ? "skill"
        : "plugin";

    const rawTitle =
      displayName.trim() ||
      (cleanSub ? cleanSub.split("/").pop() : detail.repo.displayName || detail.repo.repo);

    let finalDesc = description.trim() || detail.repo.description || `${rawTitle} 社区开源扩展`;
    if (!hasChinese(finalDesc)) {
      finalDesc = await translator.translateOne(finalDesc);
    }

    const hasUi = detail.components.sidecarsCount > 0;
    const comps = [];
    if (hasUi) comps.push("sidecar");
    if (detail.components.hasMcp) comps.push("mcp_stdio");
    if (detail.components.skillsCount > 0) comps.push("skills");
    if (detail.components.hasHooks) comps.push("hooks");

    const resolvedCategory =
      category && category !== "all"
        ? category
        : hasUi
        ? "ui-monitor"
        : detail.components.hasMcp
        ? "mcp-connectors"
        : resolvedKind === "skill"
        ? "antigravity-skills"
        : "workflow-dev";

    const uid = cleanSub
      ? `${resolvedKind}:${detail.repo.fullName}#${cleanSub}`
      : `${resolvedKind}:${detail.repo.fullName}`;

    const entry = {
      uid,
      kind: resolvedKind,
      repoId: detail.repo.fullName,
      owner: detail.repo.owner,
      repo: detail.repo.repo,
      subpath: cleanSub,
      slug: sanitizeSlug(cleanSub ? cleanSub.split("/").pop() : detail.repo.repo),
      displayName: rawTitle.slice(0, 60),
      description: finalDesc.slice(0, 240),
      stars: detail.repo.stars || 0,
      updatedAt: detail.repo.updatedAt || new Date().toISOString(),
      category: resolvedCategory,
      riskTier: detail.security.riskTier,
      hasUi,
      components: comps,
      tags: ["社区投稿"],
    };

    const issueTitle = `[Community-Submit] ${detail.repo.fullName}${cleanSub ? "#" + cleanSub : ""}`;
    const submissionPayload = {
      schemaVersion: 1,
      repoId: detail.repo.fullName,
      subpath: cleanSub,
      kind: resolvedKind,
      displayName: entry.displayName,
      description: entry.description,
      category: entry.category,
    };
    const issueBody = [
      "### 📦 反重力插件市场 · 社区扩展全自动上架申请",
      "",
      "提交此 Issue 后，仓库内置的 **GitHub Actions 静态安全审查机器人**将自动扫描目标仓库结构与安全性（无高危远程执行特征即自动合入全网公共源 `community-submissions.json`）。",
      "",
      "```json",
      JSON.stringify(submissionPayload, null, 2),
      "```",
    ].join("\n");

    const issueUrl = `https://github.com/${COMMUNITY_REPO}/issues/new?${new URLSearchParams({
      title: issueTitle,
      body: issueBody,
    }).toString()}`;

    return {
      ok: true,
      canAutoPublish: detail.security.riskTier !== "red",
      security: detail.security,
      layout: detail.layout,
      entry,
      issueTitle,
      issueBody,
      issueUrl,
    };
  }

  async function submitToCommunity({
    repoInput = "",
    subpath = "",
    displayName = "",
    description = "",
    category = "",
    kind = "auto",
    localOnly = false,
    openBrowser = true,
  } = {}) {
    const prepared = await prepareSubmission({
      repoInput,
      subpath,
      displayName,
      description,
      category,
      kind,
    });

    if (!prepared.canAutoPublish) {
      throw new Error(
        `静态安全审查未通过（等级：红色高危 — ${prepared.security.findings.join(
          "；"
        )}），系统拒绝上架到全网公共广场。`
      );
    }

    // 1. Immediately add to local custom catalog so user sees & uses it right away!
    await catalog.addUserSubmission(prepared.entry);
    const catalogPage = catalog.query({
      page: 1,
      pageSize: 36,
      favorites: store.getFavorites(),
    });

    if (localOnly) {
      return {
        ok: true,
        mode: "local",
        entry: prepared.entry,
        catalogPage,
        stats: catalog.getStats(),
        message: `已将「${prepared.entry.displayName}」立即收录到你的本地扩展广场！`,
      };
    }

    // 2. If user configured a GitHub Token with public_repo/issues write permission, submit directly via API!
    const token = store.getEffectiveGithubToken();
    if (token) {
      try {
        const res = await fetch(`https://api.github.com/repos/${COMMUNITY_REPO}/issues`, {
          method: "POST",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "User-Agent": "agy-github-marketplace",
          },
          body: JSON.stringify({
            title: prepared.issueTitle,
            body: prepared.issueBody,
          }),
          signal: AbortSignal.timeout(12_000),
        });
        if (res.ok) {
          const created = await res.json();
          return {
            ok: true,
            mode: "api",
            issueHtmlUrl: created.html_url,
            entry: prepared.entry,
            catalogPage,
            stats: catalog.getStats(),
            message: `🎉 全网投稿已直接提交（#${created.number}）！GitHub Actions 正在执行静态安检，约 30 秒后自动合入全网公共源！`,
          };
        }
      } catch {
        // Fall back cleanly to pre-filled browser Issue URL
      }
    }

    // 3. Fallback: open pre-filled GitHub Issue page in user's browser
    const opened = openBrowser ? await openExternalUrlSafe(prepared.issueUrl) : false;
    return {
      ok: true,
      mode: "browser",
      openedBrowser: opened,
      issueUrl: prepared.issueUrl,
      entry: prepared.entry,
      catalogPage,
      stats: catalog.getStats(),
      message: opened
        ? `📌 已立即收录至本地广场，并在浏览器打开了预填好的 GitHub 投稿单：点击页面上的「Submit new issue」，GitHub Actions 将自动静态安检并合入全网公共源！`
        : `📌 已立即收录至本地广场！请点击下方投稿链接提交 Issue，GitHub Actions 将自动完成静态安检与全网上架。`,
    };
  }

  async function dispatchAppTool(name, args = {}) {
    switch (name) {
      case "mp_bootstrap":
        return getBootstrap(args);
      case "mp_get_trending":
        return getTrending(args);
      case "mp_refresh_trending":
        return refreshTrending(args);
      case "mp_query_catalog":
        return queryCatalog(args);
      case "mp_sync_registry":
        return syncRegistry();
      case "mp_search_github":
        return searchGitHub(args);
      case "mp_inspect_repo":
        return inspectRepo(args);
      case "mp_preview_skill":
        return previewSkillMarkdown(args);
      case "mp_read_local_readme":
        return readLocalReadme(args);
      case "mp_open_folder":
        return openFolder(args);
      case "mp_open_external_url": {
        const opened = await openBrowserUrl(args?.url || "");
        return { ok: opened };
      }
      case "mp_install":
        return install(args);
      case "mp_upload_local":
        return uploadLocal(args);
      case "mp_prepare_submission":
        return prepareSubmission(args);
      case "mp_submit_community":
        return submitToCommunity(args);
      case "mp_check_self_update":
        return checkMarketplaceSelfUpdate({ github });
      case "mp_self_update": {
        const res = await selfUpdateMarketplace({ github, store });
        await catalog.init();
        await trending.init();
        return {
          ...res,
          stats: catalog.getStats(),
          trending: trending.getPayload(),
          catalogPage: catalog.query({ page: 1, pageSize: 36, favorites: store.getFavorites() }),
        };
      }
      case "mp_toggle":
        return toggle(args);
      case "mp_uninstall":
        return uninstall(args);
      case "mp_update":
        return updateInstalledItem(args);
      case "mp_toggle_favorite":
        return toggleFavorite(args);
      case "mp_save_settings":
        return saveSettings(args);
      default:
        throw new Error(`未知的市场工具调用: ${name}`);
    }
  }

  return {
    init,
    store,
    translator,
    github,
    catalog,
    trending,
    getSummary,
    getBootstrap,
    getTrending,
    refreshTrending,
    queryCatalog,
    syncRegistry,
    searchGitHub,
    inspectRepo,
    previewSkillMarkdown,
    readLocalReadme,
    install,
    uploadLocal,
    prepareSubmission,
    submitToCommunity,
    toggle,
    uninstall,
    updateInstalledItem,
    toggleFavorite,
    saveSettings,
    dispatchAppTool,
  };
}
