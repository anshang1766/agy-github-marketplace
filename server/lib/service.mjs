import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { CatalogRegistry, MARKET_CATEGORIES } from "./catalog-sync.mjs";
import { GitHubClient, parseGitHubInput } from "./github-client.mjs";
import {
  installFromGitHub,
  openLocalExtensionFolder,
  toggleLocalExtension,
  uninstallLocalExtension,
} from "./installer.mjs";
import { scanAllLocalExtensions } from "./local-scanner.mjs";
import { inspectGitHubRepository } from "./repo-scanner.mjs";
import { MarketplaceStore } from "./store.mjs";
import { DescriptionTranslator, hasChinese } from "./translator.mjs";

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

  async function init() {
    await store.init();
    await translator.init();
    await catalog.init();
    if (autoSync) {
      catalog.startAutoSyncScheduler(
        autoSyncIntervalMs ? { intervalMs: autoSyncIntervalMs } : undefined
      );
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

  async function localizeInstalledItems(items = []) {
    await translator.translateItems(items, { maxOnline: 10, concurrency: 4 });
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
      installed: local.items,
      installedByRepo: local.installedByRepo,
      workspaceRoot: local.workspaceRoot,
      hasWorkspace: Boolean(local.workspaceRoot),
      favorites,
      settings: store.getPublicSettings(),
      rateLimit: store.getRateLimit(),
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
    const res = catalog.query({
      query,
      kindFilter,
      category,
      sort,
      page,
      pageSize,
      favorites: store.getFavorites(),
    });
    // Ensure any uncached English descriptions on current page are translated seamlessly
    await translator.translateItems(res.items, { maxOnline: 12, concurrency: 5 });
    return res;
  }

  async function syncRegistry() {
    const stats = await catalog.syncLiveRegistry();
    const firstPage = catalog.query({
      page: 1,
      pageSize: 36,
      favorites: store.getFavorites(),
    });
    return {
      stats,
      catalogPage: firstPage,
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

    const searchRes = await github.searchRepositories({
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

  async function dispatchAppTool(name, args = {}) {
    switch (name) {
      case "mp_bootstrap":
        return getBootstrap(args);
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
      case "mp_install":
        return install(args);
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
    getSummary,
    getBootstrap,
    queryCatalog,
    syncRegistry,
    searchGitHub,
    inspectRepo,
    previewSkillMarkdown,
    readLocalReadme,
    install,
    toggle,
    uninstall,
    updateInstalledItem,
    toggleFavorite,
    saveSettings,
    dispatchAppTool,
  };
}
