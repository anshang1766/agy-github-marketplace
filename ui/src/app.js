import { renderBootStageHtml } from "./boot-template.js";
import { createMarketplaceBridge } from "./bridge.js";
import { escapeHtml, renderMarkdown } from "./markdown.js";

let currentBootPct = 10;

const state = {
  ready: false,
  justRevealed: false,
  activeTab: "featured", // daily | featured | search | inspect | upload | installed | settings
  installScope: "global", // global | workspace
  hasWorkspace: false,
  workspaceRoot: "",

  // Daily Recommendation & Monday-Updated 7-Day Star Surge Pool
  trending: {
    todayKey: "",
    weekdayLabel: "",
    isMondayToday: false,
    weekMonday: "",
    weekSunday: "",
    nextMonday: "",
    daysUntilNextMonday: 7,
    updatedAt: "",
    kindFilter: "all", // all | plugin | skill
    leaderboardSort: "surge", // surge | gain | rate
    rotationOffset: 0,
    counts: { totalPool: 0, plugins: 0, skills: 0 },
    dailyPicks: [],
    weeklyLeaderboard: [],
  },
  trendingLoading: false,
  trendingRefreshing: false,

  // Main Indexed Catalog tab (1,000+ Chinese localized plugins & standalone skills)
  categories: [],
  catalogItems: [],
  catalogTotalMatched: 0,
  catalogPage: 1,
  catalogTotalPages: 1,
  catalogStats: { total: 0, plugins: 0, skills: 0, uiPanels: 0, mcpCount: 0, lastSyncedAt: "" },
  catalogQuery: "",
  catalogKind: "all", // all | plugin | skill | ui | mcp | favorites
  catalogCategory: "all",
  catalogSort: "recommended",
  catalogLoading: false,
  syncingRegistry: false,

  // Live GitHub Search tab
  searchQuery: "",
  searchPreset: "ecosystem",
  searchSort: "stars",
  searchPage: 1,
  searchTotal: 0,
  searchItems: [],
  searchLoading: false,
  searchExecuted: false,

  // Deep Repo Inspector tab
  inspectInput: "",
  inspectLoading: false,
  inspectResult: null,
  inspectSubFilter: "",

  // Local Upload & Community Submission tab
  uploadFile: null, // { fileName, fileSize, dataBase64 }
  uploadLocalDir: "",
  uploadKind: "auto",
  uploadSlug: "",
  uploadAllowRisk: false,
  uploadingLocal: false,

  subRepoInput: "",
  subSubpath: "",
  subTitle: "",
  subDesc: "",
  subCategory: "all",
  subKind: "auto",
  subLoading: false,
  subPrepared: null,
  subSubmittedResult: null,

  // Installed tab
  installed: [],
  installedByRepo: {},
  installedFilter: "all",
  confirmUninstallKey: "",

  // Settings & Meta
  favorites: [],
  settings: {
    hasGithubToken: false,
    githubTokenPreview: "",
    gitMirrorPrefix: "",
    defaultScope: "global",
    autoInstallDeps: true,
  },
  rateLimit: { limit: null, remaining: null, authenticated: false },

  // Transient UI state
  selfUpdateInfo: null, // { hasUpdate, localVersion, remoteVersion }
  selfUpdating: false,
  busyActions: new Set(),
  modal: null,
  toasts: [],
};

let catalogDebounceTimer = null;
// Track active Chinese/CJK IME composition (`compositionstart` .. `compositionend`)
// so Pinyin input is NEVER interrupted or turned into raw English letters!
const imeComposingInputs = new Set();

function showToast(message, type = "info") {
  const id = Date.now() + Math.random();
  state.toasts.push({ id, message, type });
  renderToasts();
  setTimeout(() => {
    state.toasts = state.toasts.filter((t) => t.id !== id);
    renderToasts();
  }, 4200);
}

function renderToasts() {
  const box = document.getElementById("toast-root");
  if (!box) return;
  box.innerHTML = state.toasts
    .map(
      (t) =>
        `<div class="toast ${escapeHtml(t.type)}"><span>${
          t.type === "success" ? "✅" : t.type === "error" ? "❌" : "💡"
        }</span><div>${escapeHtml(t.message)}</div></div>`
    )
    .join("");
}

function applyCatalogPage(pageData) {
  if (!pageData) return;
  state.catalogItems = pageData.items || [];
  state.catalogTotalMatched = pageData.totalMatched ?? state.catalogItems.length;
  state.catalogPage = pageData.page || 1;
  state.catalogTotalPages = pageData.totalPages || 1;
  if (pageData.stats) {
    state.catalogStats = { ...state.catalogStats, ...pageData.stats };
  }
}

function applyBootstrapPayload(data, { markReady = true } = {}) {
  if (!data || typeof data !== "object") return;
  if (Array.isArray(data.categories)) state.categories = data.categories;
  if (data.catalogPage) applyCatalogPage(data.catalogPage);
  if (data.trending) {
    state.trending = { ...state.trending, ...data.trending };
  }
  if (data.catalogStats && !data.catalogPage) {
    state.catalogStats = { ...state.catalogStats, ...data.catalogStats };
  }
  if (Array.isArray(data.installed)) state.installed = data.installed;
  if (data.installedByRepo) state.installedByRepo = data.installedByRepo;
  if (Array.isArray(data.favorites)) state.favorites = data.favorites;
  if (typeof data.hasWorkspace === "boolean") state.hasWorkspace = data.hasWorkspace;
  if (typeof data.workspaceRoot === "string") state.workspaceRoot = data.workspaceRoot;
  if (data.settings) {
    state.settings = { ...state.settings, ...data.settings };
    state.installScope =
      data.settings.defaultScope === "workspace" && state.hasWorkspace ? "workspace" : "global";
  }
  if (data.rateLimit) state.rateLimit = data.rateLimit;
  if (data.initialTab && !state.ready) {
    state.activeTab = data.initialTab;
  }
  if (data.initialQuery && !state.ready) {
    state.catalogQuery = data.initialQuery;
    state.searchQuery = data.initialQuery;
    state.inspectInput = data.initialQuery;
  }
  if (data.catalogPage && markReady) {
    state.ready = true;
  }
}

function setBootSubtitle(text) {
  const el = document.getElementById("boot-loader-sub");
  if (el) el.textContent = text;
}

function setBootProgress(pct, subtitle = "", { allowReset = false } = {}) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  if (allowReset || clamped > currentBootPct) {
    currentBootPct = clamped;
  }
  const stage = document.getElementById("boot-stage");
  if (stage) {
    stage.style.setProperty("--boot-pct", `${currentBootPct}%`);
  }
  const badge = document.getElementById("boot-pct-badge");
  if (badge) {
    badge.textContent = `✦ ${currentBootPct}%`;
  }
  if (subtitle) {
    setBootSubtitle(subtitle);
  }
}

const bridge = createMarketplaceBridge({
  onInitialData(structured) {
    const wasReady = state.ready;
    applyBootstrapPayload(structured, { markReady: wasReady });
    if (!state.ready) {
      // Preserve the pre-rendered Starlight Orbital Boot Stage DOM so CSS animations never reset!
      return;
    }
    smartRefreshView();
  },
});

function openPostInstallModal(it) {
  if (!it) return;
  const stepsHtml = (it.activation?.steps || [])
    .map((s) => `<li style="margin-bottom:8px">${escapeHtml(s)}</li>`)
    .join("");
  const authorGuideHtml = it.activation?.readmeSnippet
    ? `<div style="padding:12px 14px;border-radius:8px;background:var(--bg-main);border:1px solid var(--border-col);margin-bottom:14px">
         <div style="font-weight:700;margin-bottom:6px;font-size:13px;color:var(--accent)">📖 作者官方安装与打开步骤（提取自插件 README）：</div>
         <div style="font-size:12.5px">${renderMarkdown(it.activation.readmeSnippet)}</div>
       </div>`
    : "";
  state.modal = {
    title: `🎉 安装成功：${it.displayName}`,
    loading: false,
    customHtml: `
      <div style="padding:4px 0">
        <div style="padding:12px 14px;border-radius:8px;background:var(--bg-elevated);border:1px solid var(--border-col);margin-bottom:14px">
          <div style="font-weight:700;margin-bottom:8px;font-size:13.5px">💡 接下来请按以下步骤启用：</div>
          <ul style="margin:0;padding-left:18px;line-height:1.65">${stepsHtml}</ul>
        </div>
        ${authorGuideHtml}
        <div class="muted" style="font-size:12px;margin-bottom:14px">
          安装位置：<code>${escapeHtml(it.path)}</code>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-primary" data-open-folder="${escapeHtml(
            it.openFolderPath || it.path
          )}">
            📂 ${it.components?.externalScripts?.length ? "打开独立安装器目录" : "在资源管理器打开目录"}
          </button>
          <button class="btn" data-local-doc="${escapeHtml(it.path)}" data-doc-title="${escapeHtml(
      it.displayName
    )}">
            📄 查看完整说明文档 (README)
          </button>
          <button class="btn" data-goto-installed="1">
            🧩 查看已安装列表
          </button>
        </div>
      </div>
    `,
  };
}

function readUploadFileAsBase64(file) {
  if (!file) return;
  const lower = file.name.toLowerCase();
  if (!lower.endsWith(".zip") && !lower.endsWith(".md")) {
    showToast("仅支持上传 .zip 扩展压缩包或 SKILL.md 技能文件", "error");
    return;
  }
  if (file.size > 25 * 1024 * 1024) {
    showToast("单个上传文件最大支持 25 MB", "error");
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const resStr = typeof reader.result === "string" ? reader.result : "";
    const base64 = resStr.includes(",") ? resStr.split(",")[1] : resStr;
    state.uploadFile = {
      fileName: file.name,
      fileSize: file.size,
      dataBase64: base64,
    };
    const fileZone = document.getElementById("upload-file-status-zone");
    if (fileZone) fileZone.innerHTML = renderUploadFileStatusHtml();
    showToast(`已载入本地文件：${file.name}`, "info");
  };
  reader.onerror = () => showToast("读取本地文件失败", "error");
  reader.readAsDataURL(file);
}

async function triggerLocalUploadInstall() {
  if (state.uploadingLocal) return;
  const dirInp = document.getElementById("upload-local-dir");
  const kindSel = document.getElementById("upload-kind-select");
  const slugInp = document.getElementById("upload-slug-input");
  const riskChk = document.getElementById("upload-allow-risk");

  if (dirInp) state.uploadLocalDir = dirInp.value;
  if (kindSel) state.uploadKind = kindSel.value;
  if (slugInp) state.uploadSlug = slugInp.value;
  if (riskChk) state.uploadAllowRisk = Boolean(riskChk.checked);

  if (!state.uploadFile && !state.uploadLocalDir.trim()) {
    showToast("请先拖拽/选择 .zip 或 SKILL.md 文件，或填写本地扩展目录路径", "error");
    return;
  }

  state.uploadingLocal = true;
  const btn = document.getElementById("btn-run-local-upload");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ 正在安检并导入安装...";
  }
  try {
    const res = await bridge.callTool("mp_upload_local", {
      fileName: state.uploadFile?.fileName || "",
      dataBase64: state.uploadFile?.dataBase64 || "",
      localDirPath: state.uploadFile ? "" : state.uploadLocalDir.trim(),
      installKind: state.uploadKind,
      scope: state.installScope,
      targetSlug: state.uploadSlug.trim(),
      allowHighRisk: state.uploadAllowRisk,
    });
    if (Array.isArray(res.installed)) state.installed = res.installed;
    if (res.installedByRepo) state.installedByRepo = res.installedByRepo;
    state.uploadFile = null;
    showToast(res.message || "本地扩展安装成功！", "success");
    if (res.installedItem) {
      openPostInstallModal(res.installedItem);
    }
    renderApp();
  } catch (err) {
    showToast(err.message, "error");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "⚡ 立即导入并安装到反重力";
    }
  } finally {
    state.uploadingLocal = false;
  }
}

function syncSubmissionFormFromDom() {
  const repoEl = document.getElementById("sub-repo-input");
  const subEl = document.getElementById("sub-subpath-input");
  const titleEl = document.getElementById("sub-title-input");
  const descEl = document.getElementById("sub-desc-input");
  const catEl = document.getElementById("sub-cat-select");
  const kindEl = document.getElementById("sub-kind-select");
  if (repoEl) state.subRepoInput = repoEl.value;
  if (subEl) state.subSubpath = subEl.value;
  if (titleEl) state.subTitle = titleEl.value;
  if (descEl) state.subDesc = descEl.value;
  if (catEl) state.subCategory = catEl.value;
  if (kindEl) state.subKind = kindEl.value;
}

async function runPrepareSubmission() {
  if (state.subLoading) return;
  syncSubmissionFormFromDom();
  if (!state.subRepoInput.trim()) {
    showToast("请先输入要投稿的 GitHub 仓库地址（例如 owner/repo）", "error");
    return;
  }
  state.subLoading = true;
  state.subSubmittedResult = null;
  const zone = document.getElementById("submission-preview-zone");
  if (zone) zone.innerHTML = `<div class="preview-card-shell muted">⏳ 正在连接 GitHub 扫描仓库结构与执行四级安全预审...</div>`;
  try {
    const res = await bridge.callTool("mp_prepare_submission", {
      repoInput: state.subRepoInput.trim(),
      subpath: state.subSubpath.trim(),
      displayName: state.subTitle.trim(),
      description: state.subDesc.trim(),
      category: state.subCategory,
      kind: state.subKind,
    });
    state.subPrepared = res;
    if (zone) zone.innerHTML = renderSubmissionPreviewZoneHtml();
    showToast(
      res.canAutoPublish
        ? "✅ 静态安检通过！可一键提交上架全网公共广场"
        : "🛑 检测到高危脚本特征，无法自动上架公共广场",
      res.canAutoPublish ? "success" : "error"
    );
  } catch (err) {
    state.subPrepared = null;
    if (zone) zone.innerHTML = `<div class="preview-card-shell" style="border-color:var(--red);color:var(--red)">❌ 预检失败：${escapeHtml(err.message)}</div>`;
    showToast(err.message, "error");
  } finally {
    state.subLoading = false;
  }
}

async function runSubmitToCommunity(localOnly = false) {
  if (state.subLoading) return;
  syncSubmissionFormFromDom();
  if (!state.subRepoInput.trim()) {
    showToast("请先填写要投稿的 GitHub 仓库地址", "error");
    return;
  }
  state.subLoading = true;
  const zone = document.getElementById("submission-preview-zone");
  if (zone) zone.innerHTML = `<div class="preview-card-shell muted">⏳ 正在执行静态安全校验并提交收录...</div>`;
  try {
    const res = await bridge.callTool("mp_submit_community", {
      repoInput: state.subRepoInput.trim(),
      subpath: state.subSubpath.trim(),
      displayName: state.subTitle.trim(),
      description: state.subDesc.trim(),
      category: state.subCategory,
      kind: state.subKind,
      localOnly,
      openBrowser: !localOnly,
    });
    if (res.catalogPage) applyCatalogPage(res.catalogPage);
    if (res.stats) state.catalogStats = { ...state.catalogStats, ...res.stats };
    state.subPrepared = { entry: res.entry, canAutoPublish: true };
    state.subSubmittedResult = res;
    const tabCnt = document.getElementById("tab-count-featured");
    if (tabCnt) tabCnt.textContent = String(state.catalogStats.total);
    if (zone) zone.innerHTML = renderSubmissionPreviewZoneHtml();
    showToast(res.message || "投稿提交成功！", "success");
  } catch (err) {
    if (zone) zone.innerHTML = `<div class="preview-card-shell" style="border-color:var(--red);color:var(--red)">❌ 提交失败：${escapeHtml(err.message)}</div>`;
    showToast(err.message, "error");
  } finally {
    state.subLoading = false;
  }
}

function formatSyncTime(isoStr) {
  if (!isoStr) return "待首次同步";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "内置最新源";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

function formatStars(n) {
  const num = Number(n) || 0;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function riskBadgeHtml(tier) {
  switch (tier) {
    case "green":
      return '<span class="tag badge-green" title="纯 Markdown 技能或提示词规则">🟢 纯技能/规则</span>';
    case "blue":
      return '<span class="tag badge-blue" title="包含本地 MCP 服务或 UI Sidecar 面板">🔵 MCP/侧栏</span>';
    case "yellow":
      return '<span class="tag badge-yellow" title="包含生命周期 Hooks 或本地脚本">🟡 含脚本/Hook</span>';
    case "red":
      return '<span class="tag badge-red" title="静态扫描发现高危命令模式，请审阅后再安装">🔴 风险告警</span>';
    default:
      return "";
  }
}

function isRepoInstalled(repoId, subpath = "") {
  const list = state.installedByRepo[(repoId || "").toLowerCase()];
  if (!Array.isArray(list) || list.length === 0) return null;
  if (subpath) {
    return list.find((x) => x.subpath === subpath) || null;
  }
  return list.find((x) => !x.subpath) || list[0];
}

/**
 * Surgical Zone Renderer:
 * Updates ONLY the results/chips containers WITHOUT touching `<input>` DOM nodes!
 * This guarantees Chinese Pinyin IME composition (`compositionstart`..`compositionend`),
 * focus, and cursor selection are NEVER disrupted!
 */
function smartRefreshView() {
  // Update topbar tab badge counts if topbar already exists
  const tabFeaturedCount = document.getElementById("tab-count-featured");
  if (tabFeaturedCount) tabFeaturedCount.textContent = String(state.catalogStats.total);
  const tabDailyCount = document.getElementById("tab-count-daily");
  if (tabDailyCount) {
    const cnt = state.trending.counts?.totalPool;
    tabDailyCount.textContent = cnt ? `🔥${cnt}` : "周榜";
  }
  const tabInstCount = document.getElementById("tab-count-installed");
  if (tabInstCount) tabInstCount.textContent = String(state.installed.length);
  const quotaPill = document.getElementById("header-quota-pill");
  if (quotaPill) quotaPill.textContent = computeQuotaLabel();

  if (state.activeTab === "daily") {
    const dailyMount = document.getElementById("daily-tab-mount");
    if (dailyMount) {
      dailyMount.innerHTML = renderDailyTabInnerHtml();
      renderModal();
      renderToasts();
      return;
    }
  } else if (state.activeTab === "featured") {
    const spotlightZone = document.getElementById("featured-spotlight-zone");
    const chipsZone = document.getElementById("catalog-chips-zone");
    const resultsZone = document.getElementById("catalog-results-zone");
    const syncBtn = document.getElementById("sync-cloud-btn");
    if (chipsZone && resultsZone) {
      if (spotlightZone) spotlightZone.innerHTML = renderFeaturedSpotlightBannerHtml();
      chipsZone.innerHTML = renderCatalogChipsHtml();
      resultsZone.innerHTML = renderCatalogResultsHtml();
      if (syncBtn) {
        syncBtn.disabled = state.syncingRegistry;
        syncBtn.textContent = state.syncingRegistry ? "⏳ 同步中..." : "🔄 同步云端最新源";
      }
      renderModal();
      renderToasts();
      return;
    }
  } else if (state.activeTab === "search") {
    const presetsZone = document.getElementById("search-presets-zone");
    const resultsZone = document.getElementById("search-results-zone");
    const submitBtn = document.getElementById("gh-search-submit-btn");
    if (presetsZone && resultsZone) {
      presetsZone.innerHTML = renderSearchPresetsHtml();
      resultsZone.innerHTML = renderSearchResultsHtml();
      if (submitBtn) submitBtn.disabled = state.searchLoading;
      renderModal();
      renderToasts();
      return;
    }
  } else if (state.activeTab === "inspect") {
    const suitesZone = document.getElementById("inspect-suites-mount");
    if (suitesZone && !state.inspectLoading && state.inspectResult) {
      suitesZone.innerHTML = renderInspectSuitesListHtml(state.inspectResult);
      const headerZone = document.getElementById("inspect-header-mount");
      if (headerZone) headerZone.innerHTML = renderInspectHeaderHtml(state.inspectResult);
      renderModal();
      renderToasts();
      return;
    }
  }

  renderApp();
}

function computeQuotaLabel() {
  const rl = state.rateLimit;
  return rl.remaining !== null && rl.limit !== null
    ? `API: ${rl.remaining}/${rl.limit}`
    : state.settings.hasGithubToken
    ? "API: 已认证"
    : "免配额就绪";
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function refreshBootstrap() {
  try {
    const data = await bridge.callTool("mp_bootstrap", {});
    applyBootstrapPayload(data);
    smartRefreshView();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function fetchCatalogPage(page = 1) {
  state.catalogLoading = true;
  state.catalogPage = page;
  // Show subtle inline loading banner if query takes >120ms (e.g. live GitHub federation) without touching <input>
  const loadingHintTimer = setTimeout(() => {
    if (state.catalogLoading) {
      const rz = document.getElementById("catalog-results-zone");
      if (rz && !document.getElementById("cat-inline-loader")) {
        rz.insertAdjacentHTML(
          "afterbegin",
          `<div id="cat-inline-loader" class="inline-loading-banner"><span class="mini-spin"></span><span>正在联动检索本地中文库与 GitHub 全网仓库...</span></div>`
        );
      }
    }
  }, 120);
  try {
    const res = await bridge.callTool("mp_query_catalog", {
      query: state.catalogQuery,
      kindFilter: state.catalogKind,
      category: state.catalogCategory,
      sort: state.catalogSort,
      page,
      pageSize: 36,
    });
    applyCatalogPage(res);
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    clearTimeout(loadingHintTimer);
    state.catalogLoading = false;
    smartRefreshView();
  }
}

async function syncCloudRegistry() {
  if (state.syncingRegistry) return;
  state.syncingRegistry = true;
  smartRefreshView();
  try {
    const res = await bridge.callTool("mp_sync_registry", {});
    if (res.catalogPage) applyCatalogPage(res.catalogPage);
    if (res.trending) state.trending = { ...state.trending, ...res.trending };
    showToast(res.message || "云端扩展源同步成功！", "success");
    await fetchCatalogPage(1);
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.syncingRegistry = false;
    smartRefreshView();
  }
}

async function fetchTrendingView({
  kindFilter = state.trending.kindFilter,
  leaderboardSort = state.trending.leaderboardSort,
  rotationOffset = state.trending.rotationOffset,
} = {}) {
  state.trendingLoading = true;
  state.trending.kindFilter = kindFilter;
  state.trending.leaderboardSort = leaderboardSort;
  state.trending.rotationOffset = rotationOffset;
  try {
    const res = await bridge.callTool("mp_get_trending", {
      kindFilter,
      leaderboardSort,
      rotationOffset,
    });
    if (res && typeof res === "object") {
      state.trending = { ...state.trending, ...res };
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.trendingLoading = false;
    smartRefreshView();
  }
}

async function rotateDailyPicks() {
  const nextOffset = (Number(state.trending.rotationOffset) || 0) + 1;
  await fetchTrendingView({ rotationOffset: nextOffset });
}

async function refreshWeeklyTrendingNow() {
  if (state.trendingRefreshing) return;
  state.trendingRefreshing = true;
  smartRefreshView();
  try {
    const res = await bridge.callTool("mp_refresh_trending", {
      forceLive: true,
      kindFilter: state.trending.kindFilter,
      leaderboardSort: state.trending.leaderboardSort,
      rotationOffset: state.trending.rotationOffset,
    });
    if (res?.trending) state.trending = { ...state.trending, ...res.trending };
    if (res?.catalogPage) applyCatalogPage(res.catalogPage);
    showToast(res?.message || "本周七日 Star 飙升榜已刷新！", "success");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.trendingRefreshing = false;
    smartRefreshView();
  }
}

async function runGitHubSearch(page = 1, forceRefresh = false) {
  state.searchLoading = true;
  state.searchPage = page;
  smartRefreshView();
  try {
    const res = await bridge.callTool("mp_search_github", {
      query: state.searchQuery,
      preset: state.searchPreset,
      sort: state.searchSort,
      page,
      perPage: 24,
      forceRefresh,
    });
    state.searchItems = res.items || [];
    state.searchTotal = res.totalCount || 0;
    state.searchExecuted = true;
    if (res.installedByRepo) state.installedByRepo = res.installedByRepo;
    if (res.rateLimit) state.rateLimit = res.rateLimit;
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.searchLoading = false;
    smartRefreshView();
  }
}

async function openRepoInspector(repoInput, forceRefresh = false) {
  if (!repoInput || !repoInput.trim()) {
    showToast("请输入 GitHub 仓库地址或 owner/repo", "error");
    return;
  }
  state.activeTab = "inspect";
  state.inspectInput = repoInput.trim();
  state.inspectLoading = true;
  state.inspectSubFilter = "";
  renderApp();

  try {
    const res = await bridge.callTool("mp_inspect_repo", {
      repoInput: state.inspectInput,
      forceRefresh,
    });
    state.inspectResult = res;
    if (res.installedByRepo) state.installedByRepo = res.installedByRepo;
    if (res.rateLimit) state.rateLimit = res.rateLimit;
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.inspectLoading = false;
    renderApp();
  }
}

async function triggerInstall({ repoInput, subpath = "", installKind = "auto", targetSlug = "" }) {
  const busyKey = `install:${repoInput}#${subpath}:${installKind}`;
  if (state.busyActions.has(busyKey)) return;
  state.busyActions.add(busyKey);
  smartRefreshView();

  try {
    const res = await bridge.callTool("mp_install", {
      repoInput,
      subpath,
      installKind,
      scope: state.installScope,
      targetSlug,
    });
    if (Array.isArray(res.installed)) state.installed = res.installed;
    if (res.installedByRepo) state.installedByRepo = res.installedByRepo;
    if (res.rateLimit) state.rateLimit = res.rateLimit;
    showToast(res.message || "安装成功！", "success");
    if (res.installedItem) {
      openPostInstallModal(res.installedItem);
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.busyActions.delete(busyKey);
    smartRefreshView();
  }
}

async function triggerToggle({ kind, scope, dirName, enable }) {
  const busyKey = `toggle:${scope}:${kind}:${dirName}`;
  if (state.busyActions.has(busyKey)) return;
  state.busyActions.add(busyKey);
  renderApp();
  try {
    const res = await bridge.callTool("mp_toggle", { kind, scope, dirName, enable });
    if (Array.isArray(res.installed)) state.installed = res.installed;
    if (res.installedByRepo) state.installedByRepo = res.installedByRepo;
    showToast(res.message || "状态已更新", "success");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.busyActions.delete(busyKey);
    renderApp();
  }
}

async function triggerUpdate({ kind, scope, dirName }) {
  const busyKey = `update:${scope}:${kind}:${dirName}`;
  if (state.busyActions.has(busyKey)) return;
  state.busyActions.add(busyKey);
  renderApp();
  try {
    const res = await bridge.callTool("mp_update", { kind, scope, dirName });
    if (Array.isArray(res.installed)) state.installed = res.installed;
    if (res.installedByRepo) state.installedByRepo = res.installedByRepo;
    showToast(res.message || "已更新至最新版本！", "success");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.busyActions.delete(busyKey);
    renderApp();
  }
}

async function triggerUninstall({ kind, scope, dirName }) {
  const busyKey = `uninstall:${scope}:${kind}:${dirName}`;
  if (state.busyActions.has(busyKey)) return;
  state.busyActions.add(busyKey);
  state.confirmUninstallKey = "";
  renderApp();
  try {
    const res = await bridge.callTool("mp_uninstall", { kind, scope, dirName });
    if (Array.isArray(res.installed)) state.installed = res.installed;
    if (res.installedByRepo) state.installedByRepo = res.installedByRepo;
    showToast(res.message || "已卸载", "info");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    state.busyActions.delete(busyKey);
    renderApp();
  }
}

async function previewRemoteSkill(repoInput, skillFile, ref) {
  state.modal = { title: `${repoInput} — ${skillFile}`, markdown: "", loading: true };
  renderModal();
  try {
    const res = await bridge.callTool("mp_preview_skill", { repoInput, skillFile, ref });
    state.modal = { title: `${repoInput} — ${skillFile}`, markdown: res.text || "", loading: false };
    if (res.rateLimit) state.rateLimit = res.rateLimit;
  } catch (err) {
    state.modal = { title: "读取失败", markdown: `> ${err.message}`, loading: false };
  }
  renderModal();
}

async function previewLocalDoc(title, itemPath) {
  state.modal = { title, markdown: "", loading: true };
  renderModal();
  try {
    const res = await bridge.callTool("mp_read_local_readme", { itemPath });
    state.modal = {
      title: `${title} (${res.file || "说明"})`,
      markdown: res.text || "",
      loading: false,
    };
  } catch (err) {
    state.modal = { title: "读取失败", markdown: `> ${err.message}`, loading: false };
  }
  renderModal();
}

// ---------------------------------------------------------------------------
// Tab Renderers (Split Input Shell vs Dynamic Results Zone)
// ---------------------------------------------------------------------------
function renderCatalogChipsHtml() {
  const st = state.catalogStats;
  const kindTabs = [
    { id: "all", label: `🌟 全部扩展 (${st.total})` },
    { id: "plugin", label: `🔌 反重力插件 (${st.plugins})` },
    { id: "skill", label: `📘 独立 Skill 技能 (${st.skills})` },
    { id: "ui", label: `🖥️ 侧边栏/可视化面板 (${st.uiPanels})` },
    { id: "mcp", label: `🛠️ MCP 工具 (${st.mcpCount})` },
    { id: "favorites", label: `⭐ 收藏 (${state.favorites.length})` },
  ];

  const catChips = state.categories
    .map(
      (c) =>
        `<button class="chip ${state.catalogCategory === c.id ? "active" : ""}" data-cat="${escapeHtml(
          c.id
        )}">${escapeHtml(c.label)}</button>`
    )
    .join("");

  return `
    <div class="chip-row" style="margin-bottom:8px">
      ${kindTabs
        .map(
          (k) =>
            `<button class="chip ${state.catalogKind === k.id ? "active" : ""}" data-kind-filter="${
              k.id
            }">${k.label}</button>`
        )
        .join("")}
    </div>
    <div class="chip-row">${catChips}</div>
  `;
}

function renderCatalogResultsHtml() {
  const favSet = new Set(state.favorites);
  const paginationBar = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0 12px 0;font-size:12px" class="muted">
      <span>
        当前匹配 <strong>${state.catalogTotalMatched.toLocaleString()}</strong> 项可用扩展
        （第 <strong>${state.catalogPage}</strong> / ${state.catalogTotalPages} 页）
        · <span title="每 24 小时自动抓取 GitHub 与社区源最新扩展并翻译中文简介">⏱️ 每日自动更新收录（上次同步：${escapeHtml(
          formatSyncTime(state.catalogStats.lastSyncedAt)
        )}）</span>
        ${
          state.catalogQuery.trim()
            ? ` · <button class="btn btn-sm" data-jump-gh="1" style="margin-left:4px">🔎 继续在 GitHub 全网实时检索「${escapeHtml(
                state.catalogQuery.trim()
              )}」→</button>`
            : ""
        }
      </span>
      <div style="display:flex;gap:6px;align-items:center">
        <button class="btn btn-sm" data-cat-page="${state.catalogPage - 1}" ${
    state.catalogPage <= 1 ? "disabled" : ""
  }>← 上一页</button>
        <button class="btn btn-sm" data-cat-page="${state.catalogPage + 1}" ${
    state.catalogPage >= state.catalogTotalPages ? "disabled" : ""
  }>下一页 →</button>
      </div>
    </div>
  `;

  const cardsHtml = state.catalogItems.length
    ? `<div class="card-grid">${state.catalogItems
        .map((item) => {
          const isSkill = item.kind === "skill";
          const isVault = item.kind === "plugin-vault";
          const installKind = isSkill ? "skill" : "plugin";
          const installedHit = isRepoInstalled(item.repoId, item.subpath || "");
          const isFav = favSet.has(item.uid) || favSet.has(item.repoId);
          const busyKey = `install:${item.repoId}#${item.subpath || ""}:${installKind}`;
          const isBusy = state.busyActions.has(busyKey);

          return `
            <div class="card">
              <div>
                <div class="card-head">
                  <div class="card-identity">
                    <div style="min-width:0;flex:1">
                      <div class="card-title" title="${escapeHtml(item.displayName)}">${escapeHtml(
            item.displayName
          )}</div>
                      <div class="card-repo" title="${escapeHtml(item.repoId)}${
            item.subpath ? "/" + escapeHtml(item.subpath) : ""
          }">
                        ${escapeHtml(item.repoId)}${
            item.stars > 0 ? ` · ⭐ ${formatStars(item.stars)}` : ""
          }
                      </div>
                    </div>
                  </div>
                  <button class="fav-btn ${isFav ? "active" : ""}" data-fav="${escapeHtml(
            item.uid
          )}" title="收藏/取消收藏">${isFav ? "★" : "☆"}</button>
                </div>
                <p class="card-desc" style="margin-top:8px" ${
                  item.descriptionEn ? `title="英文原述: ${escapeHtml(item.descriptionEn)}"` : ""
                }>${escapeHtml(item.description)}</p>
                <div class="tag-list" style="margin-top:8px">
                  <span class="tag ${isSkill ? "badge-green" : "badge-blue"}">${
            isSkill ? "📘 Skill 技能" : item.hasUi ? "🖥️ 可视化插件" : "🔌 插件包"
          }</span>
                  ${
                    item.weeklyStarGain > 0
                      ? `<span class="surge-pill" title="近 7 天 GitHub 星标新增 +${item.weeklyStarGain}">🔥 7天 +${formatStars(
                          item.weeklyStarGain
                        )} ⭐</span>`
                      : ""
                  }
                  ${riskBadgeHtml(item.riskTier)}
                  ${
                    installedHit
                      ? `<span class="tag badge-green">✓ 已安装 (${
                          installedHit.scope === "global" ? "全局" : "工作区"
                        })</span>`
                      : ""
                  }
                  ${(item.tags || [])
                    .slice(0, 2)
                    .map((t) => `<span class="tag">${escapeHtml(t)}</span>`)
                    .join("")}
                </div>
              </div>
              <div class="card-foot">
                ${
                  isSkill && item.subpath
                    ? `<button class="btn btn-sm"
                        data-preview-skill="${escapeHtml(item.repoId)}"
                        data-skill-file="${escapeHtml(item.subpath + "/SKILL.md")}"
                        data-ref="">📄 预览技能</button>`
                    : `<button class="btn btn-sm" data-inspect="${escapeHtml(item.repoId)}">
                        ${isVault ? "📂 解析选装子插件" : "🔍 详情与套件"}
                      </button>`
                }
                <div style="display:flex;gap:6px">
                  <button class="btn btn-sm" data-ext-url="https://github.com/${escapeHtml(
                    item.repoId
                  )}${
            item.subpath ? "/tree/HEAD/" + escapeHtml(item.subpath) : ""
          }" title="在浏览器打开 GitHub">↗</button>
                  ${
                    isVault
                      ? `<button class="btn btn-sm btn-primary" data-inspect="${escapeHtml(
                          item.repoId
                        )}">进入选装</button>`
                      : `<button class="btn btn-sm ${installedHit ? "btn-success" : "btn-primary"}"
                          data-catalog-install="${escapeHtml(item.repoId)}"
                          data-subpath="${escapeHtml(item.subpath || "")}"
                          data-kind="${installKind}"
                          data-slug="${escapeHtml(item.slug || "")}"
                          ${isBusy ? "disabled" : ""}>
                          ${isBusy ? "安装中..." : installedHit ? "重新安装" : "一键安装"}
                        </button>`
                  }
                </div>
              </div>
            </div>
          `;
        })
        .join("")}</div>`
    : `<div class="empty-state">
        <div>当前分类筛选下未找到匹配项。</div>
        <div style="margin-top:10px">
          <button class="btn btn-primary" data-jump-gh="1">🔎 去 GitHub 全网实时搜索「${escapeHtml(
            state.catalogQuery
          )}」→</button>
        </div>
      </div>`;

  return `
    ${paginationBar}
    ${cardsHtml}
    ${state.catalogTotalPages > 1 ? `<div style="margin-top:16px">${paginationBar}</div>` : ""}
  `;
}

function renderFeaturedSpotlightBannerHtml() {
  const tr = state.trending;
  const picks = Array.isArray(tr?.dailyPicks) ? tr.dailyPicks.slice(0, 3) : [];
  if (
    picks.length === 0 ||
    state.catalogQuery.trim() ||
    state.catalogPage > 1 ||
    state.catalogKind !== "all" ||
    state.catalogCategory !== "all"
  ) {
    return "";
  }

  return `
    <div class="spotlight-banner">
      <div class="spotlight-head">
        <div class="spotlight-title-group">
          <span class="spotlight-title">✨ 今日飙升精选</span>
          <span class="daily-pill-primary">${escapeHtml(tr.todayKey || "今日")} ${escapeHtml(
    tr.weekdayLabel || ""
  )}</span>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-sm" data-rotate-daily="1" title="从本周七日飙升池中换一组今日推荐">
            🎲 换一批
          </button>
          <button class="btn btn-sm btn-primary" data-tab="daily">
            查看完整每日推荐与周飙升榜 (${tr.counts?.totalPool || picks.length}) →
          </button>
        </div>
      </div>

      <div class="daily-mini-grid">
        ${picks
          .map((it, idx) => {
            const isSkill = it.kind === "skill";
            const installKind = isSkill ? "skill" : "plugin";
            const installedHit = isRepoInstalled(it.repoId, it.subpath || "");
            const busyKey = `install:${it.repoId}#${it.subpath || ""}:${installKind}`;
            const isBusy = state.busyActions.has(busyKey);
            return `
              <div class="daily-mini-card ${idx === 0 ? "is-crown" : ""}">
                <div>
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:7px;flex-wrap:wrap">
                    <span class="${idx === 0 ? "crown-ribbon" : "pick-ribbon"}">
                      ${idx === 0 ? "👑 今日头牌推荐" : `✨ 今日推荐 #${idx + 1}`}
                    </span>
                    <span class="surge-pill">🔥 7天 +${formatStars(it.weeklyStarGain)} ⭐</span>
                  </div>
                  <div class="card-identity">
                    <div style="min-width:0;flex:1">
                      <div class="card-title" title="${escapeHtml(it.displayName)}">${escapeHtml(
              it.displayName
            )}</div>
                      <div class="card-repo">${escapeHtml(it.repoId)} · 总 ⭐ ${formatStars(
              it.stars
            )}</div>
                    </div>
                  </div>
                  <p class="card-desc" style="margin-top:6px;-webkit-line-clamp:2;min-height:34px">${escapeHtml(
                    it.description
                  )}</p>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding-top:6px;border-top:1px solid var(--border-col)">
                  <span class="tag ${isSkill ? "badge-green" : "badge-blue"}">${
              isSkill ? "📘 Skill" : it.hasUi ? "🖥️ 可视化插件" : "🔌 插件"
            }</span>
                  <div style="display:flex;gap:5px">
                    <button class="btn btn-sm" data-inspect="${escapeHtml(it.repoId)}">详情</button>
                    <button class="btn btn-sm ${installedHit ? "btn-success" : "btn-primary"}"
                      data-catalog-install="${escapeHtml(it.repoId)}"
                      data-subpath="${escapeHtml(it.subpath || "")}"
                      data-kind="${installKind}"
                      data-slug="${escapeHtml(it.slug || "")}"
                      ${isBusy ? "disabled" : ""}>
                      ${isBusy ? "安装中..." : installedHit ? "重装" : "一键安装"}
                    </button>
                  </div>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    </div>
  `;
}

function renderDailyTabInnerHtml() {
  const tr = state.trending || {};
  const favSet = new Set(state.favorites);
  const picks = Array.isArray(tr.dailyPicks) ? tr.dailyPicks : [];
  const board = Array.isArray(tr.weeklyLeaderboard) ? tr.weeklyLeaderboard : [];
  const counts = tr.counts || { totalPool: 0, plugins: 0, skills: 0 };

  const kindChips = [
    { id: "all", label: `🌟 全部推荐 · 插件优先 (${counts.totalPool || 0})` },
    { id: "plugin", label: `🔌 仅看反重力插件 (${counts.plugins || 0})` },
    { id: "skill", label: `📘 仅看独立 Skill 技能 (${counts.skills || 0})` },
  ];

  const sortChips = [
    { id: "surge", label: "🚀 综合飙升热度" },
    { id: "gain", label: "⭐ 近 7 天净增 Star" },
    { id: "rate", label: "📈 近 7 天涨幅比例" },
  ];

  const nextUpdateBadge = tr.isMondayToday
    ? "🎉 今日（周一）已更新本周飙升池"
    : `⏭️ 下次周榜换新：${tr.nextMonday || "下周一"}（${tr.daysUntilNextMonday || 7} 天后）`;

  const dailyCardsHtml = picks.length
    ? `<div class="card-grid">${picks
        .map((item) => {
          const isSkill = item.kind === "skill";
          const installKind = isSkill ? "skill" : "plugin";
          const installedHit = isRepoInstalled(item.repoId, item.subpath || "");
          const isFav = favSet.has(item.uid) || favSet.has(item.repoId);
          const busyKey = `install:${item.repoId}#${item.subpath || ""}:${installKind}`;
          const isBusy = state.busyActions.has(busyKey);

          return `
            <div class="card ${item.isCrownPick ? "card-crown" : ""}">
              <div>
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:9px;flex-wrap:wrap">
                  <span class="${item.isCrownPick ? "crown-ribbon" : "pick-ribbon"}">
                    ${item.isCrownPick ? "👑 今日头牌推荐" : `✨ 今日精选 #${item.dailyRank}`}
                  </span>
                  <span class="surge-pill">
                    🔥 近7天 +${Number(item.weeklyStarGain || 0).toLocaleString()} ⭐
                  </span>
                </div>
                <div class="card-head">
                  <div class="card-identity">
                    <div style="min-width:0;flex:1">
                      <div class="card-title" title="${escapeHtml(item.displayName)}">${escapeHtml(
            item.displayName
          )}</div>
                      <div class="card-repo">
                        ${escapeHtml(item.repoId)} · 总计 ⭐ ${formatStars(item.stars)}
                      </div>
                    </div>
                  </div>
                  <button class="fav-btn ${isFav ? "active" : ""}" data-fav="${escapeHtml(
            item.uid
          )}" title="收藏/取消收藏">${isFav ? "★" : "☆"}</button>
                </div>
                <p class="card-desc" style="margin-top:8px">${escapeHtml(item.description)}</p>
                ${
                  item.recommendReason
                    ? `<div class="rec-reason-box">💡 ${escapeHtml(item.recommendReason)}</div>`
                    : ""
                }
                <div class="tag-list" style="margin-top:8px">
                  <span class="tag ${isSkill ? "badge-green" : "badge-blue"}">${
            isSkill ? "📘 Skill 技能" : item.hasUi ? "🖥️ 可视化插件" : "🔌 反重力插件"
          }</span>
                  ${item.surgeBadge ? `<span class="tag badge-yellow">${escapeHtml(item.surgeBadge)}</span>` : ""}
                  ${riskBadgeHtml(item.riskTier)}
                  ${
                    installedHit
                      ? `<span class="tag badge-green">✓ 已安装 (${
                          installedHit.scope === "global" ? "全局" : "工作区"
                        })</span>`
                      : ""
                  }
                </div>
              </div>
              <div class="card-foot">
                <button class="btn btn-sm" data-inspect="${escapeHtml(item.repoId)}">
                  🔍 详情与套件
                </button>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-sm" data-ext-url="https://github.com/${escapeHtml(
                    item.repoId
                  )}" title="在浏览器打开 GitHub">↗</button>
                  <button class="btn btn-sm ${installedHit ? "btn-success" : "btn-primary"}"
                    data-catalog-install="${escapeHtml(item.repoId)}"
                    data-subpath="${escapeHtml(item.subpath || "")}"
                    data-kind="${installKind}"
                    data-slug="${escapeHtml(item.slug || "")}"
                    ${isBusy ? "disabled" : ""}>
                    ${isBusy ? "安装中..." : installedHit ? "重新安装" : "一键安装"}
                  </button>
                </div>
              </div>
            </div>
          `;
        })
        .join("")}</div>`
    : `<div class="empty-state">暂无匹配的每日推荐数据，点击右上角「🔄 刷新本周飙升数据」拉取最新热度。</div>`;

  const leaderboardHtml = board.length
    ? `<div class="leaderboard-list">
        ${board
          .map((item) => {
            const rank = item.displayRank || item.weeklyRank || 1;
            const rankCls = rank <= 3 ? `rank-${rank}` : "";
            const isSkill = item.kind === "skill";
            const installKind = isSkill ? "skill" : "plugin";
            const installedHit = isRepoInstalled(item.repoId, item.subpath || "");
            const busyKey = `install:${item.repoId}#${item.subpath || ""}:${installKind}`;
            const isBusy = state.busyActions.has(busyKey);

            return `
              <div class="leaderboard-row">
                <div class="leaderboard-left">
                  <div class="rank-badge ${rankCls}">#${rank}</div>
                  <div style="min-width:0;flex:1">
                    <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
                      <span style="font-weight:700;font-size:14px">${escapeHtml(
                        item.displayName
                      )}</span>
                      <span class="muted" style="font-size:12px">${escapeHtml(item.repoId)}</span>
                      <span class="tag ${isSkill ? "badge-green" : "badge-blue"}">${
              isSkill ? "📘 Skill" : item.hasUi ? "🖥️ 可视化插件" : "🔌 插件"
            }</span>
                      ${
                        item.surgeBadge
                          ? `<span class="tag badge-yellow">${escapeHtml(item.surgeBadge)}</span>`
                          : ""
                      }
                      ${riskBadgeHtml(item.riskTier)}
                      ${installedHit ? '<span class="tag badge-green">✓ 已安装</span>' : ""}
                    </div>
                    <div style="font-size:12.5px;color:var(--text-sub);margin-top:4px">
                      ${escapeHtml(item.description)}
                    </div>
                    ${
                      item.recommendReason
                        ? `<div class="muted" style="font-size:11.5px;margin-top:3px">💡 ${escapeHtml(
                            item.recommendReason
                          )}</div>`
                        : ""
                    }
                  </div>
                </div>

                <div class="leaderboard-right">
                  <div class="lb-metric-box">
                    <div class="lb-gain-num">🔥 +${Number(
                      item.weeklyStarGain || 0
                    ).toLocaleString()} ⭐ / 7天</div>
                    <div class="lb-gain-sub">
                      总 ⭐ ${formatStars(item.stars)} · 日均 +${escapeHtml(
              String(item.dailyStarVelocity || 0)
            )}
                    </div>
                  </div>
                  <div style="display:flex;gap:6px;align-items:center">
                    <button class="btn btn-sm" data-inspect="${escapeHtml(item.repoId)}">详情</button>
                    <button class="btn btn-sm" data-ext-url="https://github.com/${escapeHtml(
                      item.repoId
                    )}" title="打开 GitHub">↗</button>
                    <button class="btn btn-sm ${installedHit ? "btn-success" : "btn-primary"}"
                      data-catalog-install="${escapeHtml(item.repoId)}"
                      data-subpath="${escapeHtml(item.subpath || "")}"
                      data-kind="${installKind}"
                      data-slug="${escapeHtml(item.slug || "")}"
                      ${isBusy ? "disabled" : ""}>
                      ${isBusy ? "安装中..." : installedHit ? "重新安装" : "一键安装"}
                    </button>
                  </div>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>`
    : `<div class="empty-state">当前分类下暂无周飙升记录。</div>`;

  return `
    <div class="daily-hero">
      <div style="max-width:780px">
        <div class="daily-meta-row">
          <span class="daily-pill-primary">📅 ${escapeHtml(tr.todayKey || "今日")} ${escapeHtml(
    tr.weekdayLabel || ""
  )} · 每日推荐</span>
          <span class="daily-pill-sub">🔥 本周飙升池周期：${escapeHtml(
            tr.weekMonday || ""
          )} (周一) — ${escapeHtml(tr.weekSunday || "")} (周日)</span>
          <span class="daily-pill-sub">${escapeHtml(nextUpdateBadge)}</span>
        </div>
        <div style="font-size:17px;font-weight:800;margin-bottom:4px">
          ✨ 每日推荐 × 七日 GitHub Star 飙升榜
        </div>
        <div class="muted" style="font-size:12.5px">
          每周一自动统计过去 7 天内 GitHub 星标上涨最快的一批热门反重力插件与 Agent 技能锁定本周候选池；每日从中智能轮换 6 款主打推荐（上次数据同步：${escapeHtml(
            formatSyncTime(tr.updatedAt)
          )}）。
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-self:center">
        <button class="btn" id="btn-rotate-daily" ${state.trendingLoading ? "disabled" : ""}>
          🎲 换一组今日推荐
        </button>
        <button class="btn btn-primary" id="btn-refresh-trending" ${
          state.trendingRefreshing ? "disabled" : ""
        }>
          ${state.trendingRefreshing ? "⏳ 正在统计近7天涨幅..." : "🔄 刷新本周飙升数据"}
        </button>
      </div>
    </div>

    <div class="chip-row">
      ${kindChips
        .map(
          (c) =>
            `<button class="chip ${tr.kindFilter === c.id ? "active" : ""}" data-trending-kind="${
              c.id
            }">${c.label}</button>`
        )
        .join("")}
    </div>

    <div class="section-heading-bar" style="margin-top:6px">
      <div class="section-heading-title">
        <span>🌅 今日主打推荐</span>
        <span class="muted" style="font-size:12px;font-weight:500">
          （每日从本周 7 日飙升池轮换 6 款，头牌按周一至周日不重样轮值）
        </span>
      </div>
    </div>
    ${dailyCardsHtml}

    <div class="section-heading-bar" style="margin-top:24px">
      <div class="section-heading-title">
        <span>📈 本周七日 Star 飙升总榜</span>
        <span class="muted" style="font-size:12px;font-weight:500">
          （每周一自动更新 · Top ${board.length}）
        </span>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">
        ${sortChips
          .map(
            (s) =>
              `<button class="chip ${
                tr.leaderboardSort === s.id ? "active" : ""
              }" data-trending-sort="${s.id}">${s.label}</button>`
          )
          .join("")}
      </div>
    </div>
    ${leaderboardHtml}
  `;
}

function renderDailyTab() {
  return `<div id="daily-tab-mount">${renderDailyTabInnerHtml()}</div>`;
}

function renderFeaturedTab() {
  const st = state.catalogStats;
  return `
    <div class="toolbar">
      <input id="catalog-search-input" class="search-input" type="text" autocomplete="off"
        placeholder="支持中文或英文搜索（如：配额、监控、文档、表格、前端、数据库、安全、PDF、React）..."
        value="${escapeHtml(state.catalogQuery)}" />
      <select id="catalog-sort-select" class="scope-select">
        <option value="recommended" ${state.catalogSort === "recommended" ? "selected" : ""}>综合推荐排序</option>
        <option value="trending" ${state.catalogSort === "trending" ? "selected" : ""}>🔥 本周 Star 飙升最快</option>
        <option value="stars" ${state.catalogSort === "stars" ? "selected" : ""}>按星标数最高</option>
        <option value="updated" ${state.catalogSort === "updated" ? "selected" : ""}>按最近更新</option>
        <option value="name" ${state.catalogSort === "name" ? "selected" : ""}>按名称 A-Z</option>
      </select>
      <button class="btn" id="sync-cloud-btn" ${
        state.syncingRegistry ? "disabled" : ""
      } title="从公共插件注册表同步新发布的反重力插件（当前收录 ${st.total} 项）">
        ${state.syncingRegistry ? "⏳ 同步中..." : "🔄 同步云端最新源"}
      </button>
    </div>
    <div id="featured-spotlight-zone">${renderFeaturedSpotlightBannerHtml()}</div>
    <div id="catalog-chips-zone">${renderCatalogChipsHtml()}</div>
    <div id="catalog-results-zone">${renderCatalogResultsHtml()}</div>
  `;
}

function renderSearchPresetsHtml() {
  const presets = [
    { id: "ecosystem", label: "🌐 全部 Agent 生态" },
    { id: "antigravity", label: "🚀 反重力专属 (Antigravity)" },
    { id: "skills", label: "📘 Agent Skills (SKILL.md)" },
    { id: "plugins", label: "🔌 多平台插件 / MCP" },
    { id: "raw", label: "🔎 全网自由搜索" },
  ];
  return presets
    .map(
      (p) =>
        `<button class="chip ${state.searchPreset === p.id ? "active" : ""}" data-preset="${
          p.id
        }">${p.label}</button>`
    )
    .join("");
}

function renderSearchResultsHtml() {
  if (state.searchLoading) {
    return `<div class="empty-state">⏳ 正在实时检索 GitHub 全网仓库并将简介自动翻译为中文，请稍候...</div>`;
  }
  if (state.searchItems.length === 0) {
    return `<div class="empty-state">
      ${
        state.searchExecuted
          ? "未找到匹配的 GitHub 仓库，试试切换上方搜索范围预设或换个关键词。"
          : "输入关键词（如 <code>playwright</code>、<code>mcp</code>、<code>docx</code>、<code>antigravity</code>）点击「搜索 GitHub」即可检索全球开源插件与技能（结果自动翻译为中文简介）！"
      }
    </div>`;
  }

  return `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;font-size:12px" class="muted">
      <span>GitHub 全网共匹配到 <strong>${state.searchTotal.toLocaleString()}</strong> 个开源仓库（第 ${
    state.searchPage
  } 页）</span>
      <div style="display:flex;gap:6px">
        <button class="btn btn-sm" id="search-prev-btn" ${
          state.searchPage <= 1 ? "disabled" : ""
        }>← 上一页</button>
        <button class="btn btn-sm" id="search-next-btn" ${
          state.searchPage * 24 >= state.searchTotal ? "disabled" : ""
        }>下一页 →</button>
      </div>
    </div>
    <div class="card-grid">
      ${state.searchItems
        .map((item) => {
          const installedHit = isRepoInstalled(item.fullName);
          const busyKey = `install:${item.fullName}#:auto`;
          const isBusy = state.busyActions.has(busyKey);
          return `
            <div class="card">
              <div>
                <div class="card-head">
                  <div class="card-identity">
                    <div style="min-width:0;flex:1">
                      <div class="card-title" title="${escapeHtml(item.fullName)}">${escapeHtml(
            item.repo
          )}</div>
                      <div class="card-repo">${escapeHtml(item.owner)} · ⭐ ${formatStars(
            item.stars
          )}${item.language ? ` · ${escapeHtml(item.language)}` : ""}</div>
                    </div>
                  </div>
                  <button class="btn btn-sm" data-ext-url="${escapeHtml(
                    item.htmlUrl
                  )}" title="打开 GitHub">↗</button>
                </div>
                <p class="card-desc" style="margin-top:8px" ${
                  item.descriptionEn ? `title="英文原述: ${escapeHtml(item.descriptionEn)}"` : ""
                }>${escapeHtml(item.description)}</p>
                <div class="tag-list" style="margin-top:8px">
                  ${item.exactMatch ? '<span class="tag badge-blue">🎯 精确匹配仓库</span>' : ""}
                  ${installedHit ? '<span class="tag badge-green">✓ 已安装</span>' : ""}
                  ${(item.topics || [])
                    .slice(0, 4)
                    .map((t) => `<span class="tag">${escapeHtml(t)}</span>`)
                    .join("")}
                </div>
              </div>
              <div class="card-foot">
                <button class="btn btn-sm" data-inspect="${escapeHtml(item.fullName)}">
                  📂 解析内部套件/Skill
                </button>
                <button class="btn btn-sm ${installedHit ? "btn-success" : "btn-primary"}"
                  data-quick-install="${escapeHtml(item.fullName)}"
                  ${isBusy ? "disabled" : ""}>
                  ${isBusy ? "安装中..." : installedHit ? "覆盖重装" : "一键直装"}
                </button>
              </div>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderSearchTab() {
  return `
    <div class="toolbar">
      <input id="gh-search-input" class="search-input" type="text" autocomplete="off"
        placeholder="搜索 GitHub 全网仓库或直接输入 owner/repo（按回车搜索）..."
        value="${escapeHtml(state.searchQuery)}" />
      <select id="gh-sort-select" class="scope-select">
        <option value="stars" ${state.searchSort === "stars" ? "selected" : ""}>按星标数排序 (Stars)</option>
        <option value="updated" ${state.searchSort === "updated" ? "selected" : ""}>按最近更新排序</option>
        <option value="best-match" ${state.searchSort === "best-match" ? "selected" : ""}>按综合相关度</option>
      </select>
      <button class="btn btn-primary" id="gh-search-submit-btn" ${
        state.searchLoading ? "disabled" : ""
      }>🔍 搜索 GitHub</button>
    </div>
    <div id="search-presets-zone" class="chip-row">${renderSearchPresetsHtml()}</div>
    <div id="search-results-zone">${renderSearchResultsHtml()}</div>
  `;
}

function renderInspectHeaderHtml(d) {
  const r = d.repo;
  const fullBusyKey = `install:${r.fullName}#:plugin`;
  const isFullBusy = state.busyActions.has(fullBusyKey);
  const repoInstalled = isRepoInstalled(r.fullName, "");

  return `
    <div class="card-head" style="flex-wrap:wrap;gap:12px">
      <div class="card-identity">
        <div style="min-width:0;flex:1">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span style="font-size:16px;font-weight:800">${escapeHtml(r.fullName)}</span>
            <span class="tag">⭐ ${formatStars(r.stars)}</span>
            <span class="tag">分支: ${escapeHtml(r.defaultBranch)}</span>
            <span class="tag badge-blue">${escapeHtml(d.layout.summary)}</span>
            ${riskBadgeHtml(d.security.riskTier)}
          </div>
          <div class="muted" style="margin-top:4px">${escapeHtml(r.description)}</div>
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn" data-ext-url="${escapeHtml(r.htmlUrl)}">在 GitHub 查看 ↗</button>
        <button class="btn btn-primary" data-install-full-plugin="${escapeHtml(r.fullName)}" ${
    isFullBusy ? "disabled" : ""
  }>
          ${
            isFullBusy
              ? "正在打包安装..."
              : repoInstalled
              ? "🔄 重新整仓安装为插件"
              : "📦 整仓一键安装为反重力插件"
          }
        </button>
      </div>
    </div>
    <div style="margin-top:12px;padding:10px 12px;border-radius:8px;background:var(--bg-elevated);font-size:12px">
      <strong>🛡️ 安全与组件预审：</strong>
      ${d.security.findings.map((f) => escapeHtml(f)).join(" ｜ ")}
    </div>
  `;
}

function renderInspectSuitesListHtml(d) {
  const r = d.repo;
  const subQ = state.inspectSubFilter.trim().toLowerCase();

  const filteredSkills = (d.skills || []).filter((s) => {
    if (!subQ) return true;
    return `${s.name} ${s.subpath} ${s.description} ${s.descriptionEn || ""}`
      .toLowerCase()
      .includes(subQ);
  });

  const filteredSubPlugins = (d.subPlugins || []).filter((p) => {
    if (!subQ) return true;
    return `${p.name} ${p.subpath} ${p.description} ${p.descriptionEn || ""}`
      .toLowerCase()
      .includes(subQ);
  });

  return `
    ${
      filteredSubPlugins.length > 0
        ? `
      <div style="font-size:12px;font-weight:700;margin:8px 0 6px 0" class="muted">子插件套件 (${
        filteredSubPlugins.length
      }) — 自动转换为反重力原生插件格式</div>
      <div class="suite-list" style="margin-bottom:14px">
        ${filteredSubPlugins
          .map((p) => {
            const bKey = `install:${r.fullName}#${p.subpath}:plugin`;
            const busy = state.busyActions.has(bKey);
            const hit = isRepoInstalled(r.fullName, p.subpath);
            return `
              <div class="suite-item">
                <div class="suite-info">
                  <div class="suite-name">
                    🔌 ${escapeHtml(p.name)}
                    <span class="suite-path">${escapeHtml(p.subpath)}</span>
                    ${hit ? '<span class="tag badge-green">✓ 已安装</span>' : ""}
                  </div>
                  <div class="suite-desc">${escapeHtml(p.description || "子插件扩展包")}</div>
                </div>
                <button class="btn btn-sm ${hit ? "btn-success" : "btn-primary"}"
                  data-install-subplugin="${escapeHtml(r.fullName)}"
                  data-subpath="${escapeHtml(p.subpath)}"
                  data-slug="${escapeHtml(p.slug)}"
                  ${busy ? "disabled" : ""}>
                  ${busy ? "安装中..." : hit ? "重新安装子插件" : "一键安装此插件"}
                </button>
              </div>
            `;
          })
          .join("")}
      </div>
    `
        : ""
    }

    ${
      filteredSkills.length > 0
        ? `
      <div style="font-size:12px;font-weight:700;margin:6px 0" class="muted">独立 Agent 技能 (${
        filteredSkills.length
      }) — 安装到 skills/ 目录，即装即用</div>
      <div class="suite-list">
        ${filteredSkills
          .slice(0, 120)
          .map((s) => {
            const bKey = `install:${r.fullName}#${s.subpath}:skill`;
            const busy = state.busyActions.has(bKey);
            const hit = isRepoInstalled(r.fullName, s.subpath);
            return `
              <div class="suite-item">
                <div class="suite-info">
                  <div class="suite-name">
                    📘 ${escapeHtml(s.name)}
                    <span class="suite-path">${escapeHtml(s.skillFile)}</span>
                    ${hit ? '<span class="tag badge-green">✓ 已安装</span>' : ""}
                  </div>
                  <div class="suite-desc">${escapeHtml(s.description)}</div>
                </div>
                <div style="display:flex;gap:6px">
                  <button class="btn btn-sm"
                    data-preview-skill="${escapeHtml(r.fullName)}"
                    data-skill-file="${escapeHtml(s.skillFile)}"
                    data-ref="${escapeHtml(r.defaultBranch)}">预览 SKILL.md</button>
                  <button class="btn btn-sm ${hit ? "btn-success" : "btn-primary"}"
                    data-install-skill="${escapeHtml(r.fullName)}"
                    data-subpath="${escapeHtml(s.subpath)}"
                    data-slug="${escapeHtml(s.slug)}"
                    ${busy ? "disabled" : ""}>
                    ${busy ? "安装中..." : hit ? "重新安装" : "单独安装此 Skill"}
                  </button>
                </div>
              </div>
            `;
          })
          .join("")}
        ${
          filteredSkills.length > 120
            ? `<div class="muted" style="text-align:center;padding:8px">仅展示前 120 项，请在上方输入框搜索定位更多技能。</div>`
            : ""
        }
      </div>
    `
        : `<div class="muted" style="padding:12px 0">没有匹配筛选词的子组件。</div>`
    }
  `;
}

function renderInspectTab() {
  const quickExamples = [
    "anthropics/skills",
    "obra/superpowers",
    "rmyndharis/antigravity-skills",
    "anthropics/claude-plugins-official",
    "Shawn1565/antigravity-context-card",
  ];

  let detailHtml = "";
  if (state.inspectLoading) {
    detailHtml = `<div class="empty-state">⏳ 正在深度扫描仓库目录树、翻译简介并检测安全边界...</div>`;
  } else if (!state.inspectResult) {
    detailHtml = `
      <div class="empty-state">
        <div style="font-size:15px;font-weight:700;color:var(--text-main);margin-bottom:6px">
          📦 任意 GitHub 仓库解析与按需选装
        </div>
        <div>自动识别原生反重力插件、多子插件合集、MCP 服务仓库及任意包含 <code>SKILL.md</code> 的技能集合仓库。</div>
        <div style="margin-top:6px">支持将整座仓库安装为反重力插件，或从上百个 Skill 中单独勾选需要的技能安装！</div>
      </div>
    `;
  } else {
    const d = state.inspectResult;
    detailHtml = `
      <div id="inspect-header-mount" class="inspect-box">${renderInspectHeaderHtml(d)}</div>
      ${
        d.skills.length > 0 || d.subPlugins.length > 0
          ? `
        <div class="inspect-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:10px">
            <div style="font-weight:700;font-size:14px">
              🧩 仓库内可单独安装的套件清单（${d.skills.length} 个 Skill${
              d.subPlugins.length ? `，${d.subPlugins.length} 个子插件` : ""
            }）
            </div>
            <input id="inspect-sub-filter" class="search-input" style="max-width:300px;padding:6px 10px"
              type="text" autocomplete="off" placeholder="输入中文或英文筛选子技能..."
              value="${escapeHtml(state.inspectSubFilter)}" />
          </div>
          <div id="inspect-suites-mount">${renderInspectSuitesListHtml(d)}</div>
        </div>
      `
          : ""
      }
      ${
        d.readme?.text
          ? `
        <div class="inspect-box">
          <div style="font-weight:700;font-size:14px;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--border-col)">
            📄 仓库说明文档 (${escapeHtml(d.readme.path)})
          </div>
          <div>${renderMarkdown(d.readme.text)}</div>
        </div>
      `
          : ""
      }
    `;
  }

  return `
    <div class="toolbar">
      <input id="inspect-url-input" class="search-input" type="text" autocomplete="off"
        placeholder="粘贴任意 GitHub 仓库 URL 或 owner/repo（如 https://github.com/anthropics/skills）..."
        value="${escapeHtml(state.inspectInput)}" />
      <button class="btn btn-primary" id="inspect-submit-btn" ${
        state.inspectLoading ? "disabled" : ""
      }>🔬 深度解析仓库</button>
    </div>
    <div class="chip-row">
      <span class="muted" style="font-size:12px;align-self:center">快速示例：</span>
      ${quickExamples
        .map(
          (ex) =>
            `<button class="chip" data-inspect="${escapeHtml(ex)}">${escapeHtml(ex)}</button>`
        )
        .join("")}
    </div>
    ${detailHtml}
  `;
}

function renderInstalledTab() {
  const filters = [
    { id: "all", label: `全部 (${state.installed.length})` },
    {
      id: "plugin",
      label: `插件 Plugins (${state.installed.filter((x) => x.kind === "plugin").length})`,
    },
    {
      id: "skill",
      label: `独立技能 Skills (${state.installed.filter((x) => x.kind === "skill").length})`,
    },
    {
      id: "enabled",
      label: `已启用 (${state.installed.filter((x) => x.enabled).length})`,
    },
    {
      id: "disabled",
      label: `已停用 (${state.installed.filter((x) => !x.enabled).length})`,
    },
  ];

  const list = state.installed.filter((item) => {
    if (state.installedFilter === "plugin") return item.kind === "plugin";
    if (state.installedFilter === "skill") return item.kind === "skill";
    if (state.installedFilter === "enabled") return item.enabled;
    if (state.installedFilter === "disabled") return !item.enabled;
    return true;
  });

  return `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:12px">
      <div class="chip-row" style="margin-bottom:0">
        ${filters
          .map(
            (f) =>
              `<button class="chip ${
                state.installedFilter === f.id ? "active" : ""
              }" data-inst-filter="${f.id}">${f.label}</button>`
          )
          .join("")}
      </div>
      <button class="btn btn-sm" id="refresh-installed-btn">🔄 刷新本地目录</button>
    </div>

    ${
      list.length === 0
        ? `<div class="empty-state">当前筛选条件下暂无已安装的扩展。前往「🔥 扩展广场」或「🔍 GitHub 全网搜索」一键安装吧！</div>`
        : `<div class="suite-list" style="max-height:none">
            ${list
              .map((it) => {
                const toggleBusy = state.busyActions.has(`toggle:${it.scope}:${it.kind}:${it.dirName}`);
                const updateBusy = state.busyActions.has(`update:${it.scope}:${it.kind}:${it.dirName}`);
                const delBusy = state.busyActions.has(`uninstall:${it.scope}:${it.kind}:${it.dirName}`);
                const confirming = state.confirmUninstallKey === it.key;

                return `
                  <div class="suite-item" style="background:var(--bg-card)">
                    <div class="suite-info">
                      <div class="suite-name">
                        <span>${it.kind === "plugin" ? "🔌" : "📘"} ${escapeHtml(it.displayName)}</span>
                        <span class="tag ${it.enabled ? "badge-green" : "badge-yellow"}">${
                  it.enabled ? "已启用" : "已停用"
                }</span>
                        <span class="tag">${it.scope === "global" ? "全局 Global" : "工作区 Workspace"}</span>
                        <span class="tag">${it.kind === "plugin" ? "Plugin" : "Skill"}</span>
                        ${
                          it.activation?.badgeText
                            ? `<span class="tag badge-${escapeHtml(
                                it.activation.badgeTier || "blue"
                              )}">${escapeHtml(it.activation.badgeText)}</span>`
                            : ""
                        }
                        ${it.isSelf ? '<span class="tag badge-blue">★ 当前市场插件</span>' : ""}
                      </div>
                      <div class="suite-desc">${escapeHtml(it.description)}</div>
                      ${
                        !it.isSelf && it.enabled && it.activation?.steps?.length
                          ? `<div style="margin-top:6px;padding:7px 10px;border-radius:6px;background:var(--bg-elevated);font-size:12px;border-left:3px solid ${
                              it.activation.needsAttention ? "var(--yellow)" : "var(--accent)"
                            }">
                              ${it.activation.steps.map((s) => `<div>• ${escapeHtml(s)}</div>`).join("")}
                            </div>`
                          : ""
                      }
                      <div class="suite-path" style="margin-top:4px">
                        目录: ${escapeHtml(it.dirName)}
                        ${
                          it.source?.repoId
                            ? ` · 来源: github.com/${escapeHtml(it.source.repoId)}${
                                it.source.subpath ? ` (${escapeHtml(it.source.subpath)})` : ""
                              }`
                            : " · 本地创建/手动安装"
                        }
                      </div>
                    </div>

                    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                      <button class="btn btn-sm"
                        data-open-folder="${escapeHtml(it.openFolderPath || it.path)}"
                        title="在系统资源管理器中打开文件夹">📂 ${
                  it.components?.externalScripts?.length ? "安装器目录" : "打开目录"
                }</button>
                      <button class="btn btn-sm"
                        data-local-doc="${escapeHtml(it.path)}"
                        data-doc-title="${escapeHtml(it.displayName)}">📄 文档</button>
                      ${
                        it.isSelf
                          ? `<button class="btn btn-sm btn-primary"
                              id="btn-self-update-card"
                              ${state.selfUpdating ? "disabled" : ""}>${
                              state.selfUpdating ? "⏳ 升级中..." : "🚀 在线升级市场"
                            }</button>`
                          : ""
                      }
                      ${
                        it.source?.repoId && !it.isSelf
                          ? `<button class="btn btn-sm"
                              data-update-item="${escapeHtml(it.dirName)}"
                              data-kind="${it.kind}"
                              data-scope="${it.scope}"
                              ${updateBusy ? "disabled" : ""}>${
                              updateBusy ? "更新中..." : "🔄 更新"
                            }</button>`
                          : ""
                      }
                      ${
                        !it.isSelf
                          ? `<button class="btn btn-sm"
                              data-toggle-item="${escapeHtml(it.dirName)}"
                              data-kind="${it.kind}"
                              data-scope="${it.scope}"
                              data-enable="${!it.enabled}"
                              ${toggleBusy ? "disabled" : ""}>${
                              toggleBusy ? "处理中..." : it.enabled ? "⏸ 停用" : "▶ 启用"
                            }</button>`
                          : ""
                      }
                      ${
                        !it.isSelf
                          ? confirming
                            ? `<button class="btn btn-sm btn-danger"
                                data-confirm-uninstall="${escapeHtml(it.dirName)}"
                                data-kind="${it.kind}"
                                data-scope="${it.scope}"
                                ${delBusy ? "disabled" : ""}>确认卸载?</button>
                               <button class="btn btn-sm" data-cancel-uninstall="1">取消</button>`
                            : `<button class="btn btn-sm btn-danger"
                                data-ask-uninstall="${escapeHtml(it.key)}"
                                ${delBusy ? "disabled" : ""}>${
                                delBusy ? "卸载中..." : "🗑 卸载"
                              }</button>`
                          : ""
                      }
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>`
    }
  `;
}

function renderUploadFileStatusHtml() {
  if (!state.uploadFile) {
    return `<div class="muted" style="font-size:12px">支持拖拽或点击选择 <code>.zip</code> 扩展压缩包、独立 <code>SKILL.md</code> 技能文件（≤ 25 MB）</div>`;
  }
  const kb = (state.uploadFile.fileSize / 1024).toFixed(1);
  return `
    <div style="display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:8px;background:var(--bg-card);border:1px solid var(--accent);margin-top:4px">
      <span>📦 <strong>${escapeHtml(state.uploadFile.fileName)}</strong> (${kb} KB)</span>
      <button class="btn btn-sm btn-danger" id="btn-clear-upload-file" type="button">✕ 移除</button>
    </div>
  `;
}

function renderSubmissionPreviewZoneHtml() {
  const prep = state.subPrepared;
  const subRes = state.subSubmittedResult;
  if (!prep || !prep.entry) return "";
  const it = prep.entry;
  const secFindings = (prep.security?.findings || [])
    .map((f) => `<li>${escapeHtml(f)}</li>`)
    .join("");

  const submittedBanner = subRes
    ? `<div style="margin-bottom:10px;padding:10px 12px;border-radius:8px;background:rgba(16,185,129,0.12);border:1px solid var(--green)">
         <div style="font-weight:700;color:var(--green);margin-bottom:4px">✅ ${escapeHtml(
           subRes.message || "提交完成"
         )}</div>
         ${
           subRes.issueHtmlUrl || subRes.issueUrl
             ? `<div style="margin-top:6px">
                  <button class="btn btn-sm btn-primary" data-ext-url="${escapeHtml(
                    subRes.issueHtmlUrl || subRes.issueUrl
                  )}">🔗 在浏览器查看 / 确认 GitHub 投稿单 →</button>
                </div>`
             : ""
         }
       </div>`
    : "";

  return `
    <div class="preview-card-shell">
      ${submittedBanner}
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
        <div style="font-weight:700;font-size:14px">
          ${it.kind === "skill" ? "📘" : "🔌"} ${escapeHtml(it.displayName)}
        </div>
        <div>
          ${riskBadgeHtml(it.riskTier)}
          <span class="tag">${it.kind === "skill" ? "独立 Skill" : "反重力插件"}</span>
          <span class="tag">★ ${formatStars(it.stars)}</span>
        </div>
      </div>
      <div style="font-size:12.5px;margin-bottom:8px">${escapeHtml(it.description)}</div>
      <div class="muted" style="font-size:11.5px">
        仓库标识：<code>${escapeHtml(it.repoId)}${it.subpath ? "#" + escapeHtml(it.subpath) : ""}</code>
        · 自动上架资格：${
          prep.canAutoPublish
            ? '<strong style="color:var(--green)">✅ 通过静态安检，支持全自动合入公共源</strong>'
            : '<strong style="color:var(--red)">🛑 含高危特征，无法上架公共源</strong>'
        }
      </div>
      ${
        secFindings
          ? `<ul class="muted" style="margin:6px 0 0 0;padding-left:18px;font-size:11.5px">${secFindings}</ul>`
          : ""
      }
    </div>
  `;
}

function renderUploadTab() {
  const catOptions = [
    `<option value="all" ${state.subCategory === "all" ? "selected" : ""}>🤖 自动识别分类（推荐）</option>`,
    ...state.categories
      .filter((c) => c.id !== "all")
      .map(
        (c) =>
          `<option value="${escapeHtml(c.id)}" ${
            state.subCategory === c.id ? "selected" : ""
          }>${escapeHtml(c.label)}</option>`
      ),
  ].join("");

  return `
    <div class="upload-grid">
      <!-- Left Card: Local Upload & Direct Install -->
      <div class="inspect-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
          <h3 style="margin:0">📦 本地扩展包 / 文件夹导入安装</h3>
          <span class="tag badge-green">自动适配 + 侧边栏挂载</span>
        </div>
        <p class="muted" style="font-size:12.5px;margin:0 0 12px 0">
          支持将自己编写或从外部下载的本地 <code>.zip</code> 压缩包、单个 <code>SKILL.md</code> 文件或本地工程文件夹一键导入反重力，自带四级静态安全预审。
        </p>

        <input id="local-upload-file-input" type="file" accept=".zip,.md" style="display:none" />
        <div id="local-upload-dropzone" class="dropzone">
          <div class="dropzone-icon">📥</div>
          <div class="dropzone-title">点击选择文件，或将 .zip / SKILL.md 直接拖拽到此处</div>
          <div id="upload-file-status-zone">${renderUploadFileStatusHtml()}</div>
        </div>

        <div class="form-group">
          <label class="form-label">或者：直接填写本机文件夹 / 压缩包绝对路径</label>
          <input id="upload-local-dir" class="search-input" style="width:100%" type="text" autocomplete="off"
            placeholder="例如 D:\\my-plugins\\my-antigravity-plugin"
            value="${escapeHtml(state.uploadLocalDir)}" />
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
          <div>
            <label class="form-label">安装类型</label>
            <select id="upload-kind-select" class="scope-select" style="width:100%;padding:7px 10px">
              <option value="auto" ${state.uploadKind === "auto" ? "selected" : ""}>自动识别（推荐）</option>
              <option value="plugin" ${state.uploadKind === "plugin" ? "selected" : ""}>作为反重力插件 (Plugin)</option>
              <option value="skill" ${state.uploadKind === "skill" ? "selected" : ""}>作为独立技能 (SKILL.md)</option>
            </select>
          </div>
          <div>
            <label class="form-label">自定义目录标识（选填）</label>
            <input id="upload-slug-input" class="search-input" style="width:100%" type="text" autocomplete="off"
              placeholder="默认根据包名自动生成" value="${escapeHtml(state.uploadSlug)}" />
          </div>
        </div>

        <div class="form-group">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px">
            <input id="upload-allow-risk" type="checkbox" ${state.uploadAllowRisk ? "checked" : ""} />
            <span>我确认该本地自研包安全，允许导入含高风险命令特征的脚本</span>
          </label>
        </div>

        <button class="btn btn-primary" id="btn-run-local-upload" style="width:100%" ${
          state.uploadingLocal ? "disabled" : ""
        }>
          ${state.uploadingLocal ? "⏳ 正在安检并导入安装..." : "⚡ 立即导入并安装到反重力"}
        </button>
      </div>

      <!-- Right Card: Public Community Submission (Auto-Audit & Auto-Merge) -->
      <div class="inspect-box">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
          <h3 style="margin:0">🌍 投稿开源扩展到全网「扩展广场」</h3>
          <span class="tag badge-blue">🤖 静态安检全自动合入</span>
        </div>
        <p class="muted" style="font-size:12.5px;margin:0 0 12px 0">
          把你开发的反重力插件或 <code>SKILL.md</code> 技能分享给所有用户！提交后本机立即生效，并由开源仓库 <strong>GitHub Actions 自动静态安检</strong>（无高危脚本即免人工自动合入云端公共源）。
        </p>

        <div class="form-group">
          <label class="form-label">GitHub 公开仓库地址（必填）</label>
          <input id="sub-repo-input" class="search-input" style="width:100%" type="text" autocomplete="off"
            placeholder="例如 yourname/my-antigravity-plugin 或完整 https://github.com/... 链接"
            value="${escapeHtml(state.subRepoInput)}" />
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
          <div>
            <label class="form-label">子目录路径（多套件仓库选填）</label>
            <input id="sub-subpath-input" class="search-input" style="width:100%" type="text" autocomplete="off"
              placeholder="根目录留空；如 skills/my-skill" value="${escapeHtml(state.subSubpath)}" />
          </div>
          <div>
            <label class="form-label">扩展类型与所属分类</label>
            <div style="display:flex;gap:6px">
              <select id="sub-kind-select" class="scope-select" style="padding:7px 8px">
                <option value="auto" ${state.subKind === "auto" ? "selected" : ""}>自动</option>
                <option value="plugin" ${state.subKind === "plugin" ? "selected" : ""}>插件</option>
                <option value="skill" ${state.subKind === "skill" ? "selected" : ""}>Skill</option>
              </select>
              <select id="sub-cat-select" class="scope-select" style="flex:1;padding:7px 8px">
                ${catOptions}
              </select>
            </div>
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">中文展示名称（选填，留空自动提取）</label>
          <input id="sub-title-input" class="search-input" style="width:100%" type="text" autocomplete="off"
            placeholder="例如：反重力智能文档助手" value="${escapeHtml(state.subTitle)}" />
        </div>

        <div class="form-group">
          <label class="form-label">中文功能简介（选填，留空自动提取并翻译中文）</label>
          <input id="sub-desc-input" class="search-input" style="width:100%" type="text" autocomplete="off"
            placeholder="一句话介绍核心功能与使用场景（不超过 200 字）" value="${escapeHtml(state.subDesc)}" />
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn" id="btn-prepare-submission" type="button" ${state.subLoading ? "disabled" : ""}>
            🔍 静态安检并预览卡片
          </button>
          <button class="btn btn-primary" id="btn-submit-community" type="button" ${
            state.subLoading ? "disabled" : ""
          }>
            🚀 一键投稿至全网公共广场
          </button>
          <button class="btn" id="btn-submit-local-only" type="button" title="仅加入当前电脑的扩展广场列表" ${
            state.subLoading ? "disabled" : ""
          }>
            📌 仅收录至本机
          </button>
        </div>

        <div id="submission-preview-zone">${renderSubmissionPreviewZoneHtml()}</div>
      </div>
    </div>
  `;
}

function renderSettingsTab() {
  const rl = state.rateLimit;
  const quotaStr =
    rl.limit !== null
      ? `${rl.remaining ?? "?"} / ${rl.limit} (${rl.authenticated ? "已配置 Token 认证" : "匿名模式 + Git 免配额通道"})`
      : rl.authenticated
      ? "已配置 GitHub Token（最高 5000 次/小时）"
      : "免配额就绪（内置 1000+ 中文索引零消耗 + Git 高速直装通道）";

  return `
    <div class="inspect-box" style="max-width:680px">
      <h3 style="margin-top:0">⚙️ GitHub API 与下载加速配置</h3>

      <div class="form-group">
        <label class="form-label">当前检索与下载通道状态</label>
        <div class="tag badge-blue" style="display:inline-block;padding:5px 10px;font-size:12.5px">
          ${escapeHtml(quotaStr)}
        </div>
      </div>

      <div class="form-group">
        <label class="form-label">GitHub Personal Access Token（可选）</label>
        <input id="set-gh-token" class="search-input" style="width:100%" type="password" autocomplete="off"
          placeholder="${
            state.settings.hasGithubToken
              ? `已保存 (${state.settings.githubTokenPreview}) — 留空保持不变，输入新值可覆盖`
              : "粘贴 ghp_... 或 github_pat_... 可将 GitHub API 检索额度提升至 5000 次/小时"
          }" />
        <div class="form-hint">
          Token 仅保存在本机 <code>~/.gemini/antigravity/plugin_data/agy-github-marketplace/settings.json</code>，绝不上传第三方。
          ${
            state.settings.hasGithubToken
              ? `<button class="btn btn-sm btn-danger" id="clear-token-btn" style="margin-left:8px">清除已存 Token</button>`
              : ""
          }
        </div>
      </div>

      <div class="form-group">
        <label class="form-label">Git Clone 镜像加速前缀（可选）</label>
        <input id="set-git-mirror" class="search-input" style="width:100%" type="text" autocomplete="off"
          placeholder="默认直连留空；例如 https://ghfast.top"
          value="${escapeHtml(state.settings.gitMirrorPrefix || "")}" />
        <div class="form-hint">
          配置后克隆仓库将优先尝试镜像地址，若镜像不可用会自动无缝回退至 GitHub 官方直连。
        </div>
      </div>

      <div class="form-group">
        <label class="form-label">默认安装位置</label>
        <select id="set-default-scope" class="scope-select" style="padding:7px 10px">
          <option value="global" ${state.settings.defaultScope === "global" ? "selected" : ""}>
            全局安装 Global (~/.gemini/config) — 所有项目通用
          </option>
          <option value="workspace" ${state.settings.defaultScope === "workspace" ? "selected" : ""}>
            当前工作区 Workspace (.agents) — 仅当前工程生效
          </option>
        </select>
      </div>

      <div class="form-group">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input id="set-auto-deps" type="checkbox" ${
            state.settings.autoInstallDeps !== false ? "checked" : ""
          } />
          <span>安装包含 <code>package.json</code> 的插件时自动安装生产运行依赖</span>
        </label>
      </div>

      <div style="display:flex;gap:10px;margin-top:16px">
        <button class="btn btn-primary" id="save-settings-btn">💾 保存设置并刷新缓存</button>
      </div>
    </div>
  `;
}

function renderModal() {
  const modalRoot = document.getElementById("modal-root");
  if (!modalRoot) return;
  if (!state.modal) {
    modalRoot.innerHTML = "";
    return;
  }
  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal-panel">
        <div class="modal-header">
          <span>${escapeHtml(state.modal.title)}</span>
          <button class="btn btn-sm" id="modal-close-btn">✕ 关闭</button>
        </div>
        <div class="modal-body">
          ${
            state.modal.loading
              ? '<div class="muted">正在加载文档内容...</div>'
              : state.modal.customHtml
              ? state.modal.customHtml
              : renderMarkdown(state.modal.markdown)
          }
        </div>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Full Shell Render (Only called on initial boot or tab switch)
// ---------------------------------------------------------------------------
function renderBootSkeletonHtml() {
  return renderBootStageHtml({ initialPct: currentBootPct });
}

function renderApp() {
  const root = document.getElementById("app");
  if (!root) return;

  let tabBody = "";
  if (!state.ready) {
    tabBody = renderBootSkeletonHtml();
  } else if (state.activeTab === "daily") tabBody = renderDailyTab();
  else if (state.activeTab === "featured") tabBody = renderFeaturedTab();
  else if (state.activeTab === "search") tabBody = renderSearchTab();
  else if (state.activeTab === "inspect") tabBody = renderInspectTab();
  else if (state.activeTab === "upload") tabBody = renderUploadTab();
  else if (state.activeTab === "installed") tabBody = renderInstalledTab();
  else if (state.activeTab === "settings") tabBody = renderSettingsTab();

  const mainCls = state.justRevealed ? "main-content content-reveal" : "main-content";
  state.justRevealed = false;

  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-row">
          <div class="brand">
            <div class="brand-logo">⚡</div>
            <div>
              <span class="brand-title">反重力 GitHub 插件市场</span>
            </div>
          </div>
          <div class="topbar-actions">
            ${
              state.selfUpdateInfo?.hasUpdate
                ? `<button class="btn btn-sm btn-primary" id="header-self-update-btn" ${
                    state.selfUpdating ? "disabled" : ""
                  } title="从 GitHub 在线热升级插件市场至最新版">
                    ${
                      state.selfUpdating
                        ? "⏳ 正在升级市场..."
                        : `🚀 发现新版本 (v${escapeHtml(
                            state.selfUpdateInfo.remoteVersion || "最新"
                          )}) · 一键升级`
                    }
                  </button>`
                : ""
            }
            <select id="header-scope-select" class="scope-select" title="选择一键安装的目标范围">
              <option value="global" ${state.installScope === "global" ? "selected" : ""}>
                安装到: 全局 (~/.gemini/config)
              </option>
              ${
                state.hasWorkspace
                  ? `<option value="workspace" ${
                      state.installScope === "workspace" ? "selected" : ""
                    }>安装到: 当前工作区 (.agents)</option>`
                  : ""
              }
            </select>
            <button class="pill-stat" id="header-quota-pill" title="点击打开设置">${escapeHtml(
              computeQuotaLabel()
            )}</button>
            <button class="btn btn-sm" id="header-refresh-btn" title="刷新状态">↻</button>
          </div>
        </div>

        <nav class="nav-tabs">
          <button class="nav-tab ${state.activeTab === "featured" ? "active" : ""}" data-tab="featured">
            🔥 扩展广场 <span id="tab-count-featured" class="tab-count">${state.catalogStats.total}</span>
          </button>
          <button class="nav-tab ${state.activeTab === "daily" ? "active" : ""}" data-tab="daily">
            ✨ 每日推荐 <span id="tab-count-daily" class="tab-count tab-count-hot">${
              state.trending.counts?.totalPool ? `🔥${state.trending.counts.totalPool}` : "周榜"
            }</span>
          </button>
          <button class="nav-tab ${state.activeTab === "search" ? "active" : ""}" data-tab="search">
            🔍 GitHub 全网搜索
          </button>
          <button class="nav-tab ${state.activeTab === "inspect" ? "active" : ""}" data-tab="inspect">
            📦 仓库解析直装
          </button>
          <button class="nav-tab ${state.activeTab === "upload" ? "active" : ""}" data-tab="upload">
            📤 上传与投稿
          </button>
          <button class="nav-tab ${state.activeTab === "installed" ? "active" : ""}" data-tab="installed">
            🧩 已安装管理 <span id="tab-count-installed" class="tab-count">${state.installed.length}</span>
          </button>
          <button class="nav-tab ${state.activeTab === "settings" ? "active" : ""}" data-tab="settings">
            ⚙️ 设置与加速
          </button>
        </nav>
      </header>

      <main class="${mainCls}">${tabBody}</main>
    </div>
  `;

  renderModal();
  renderToasts();
}

function handleCatalogInputCommit(val) {
  state.catalogQuery = val;
  clearTimeout(catalogDebounceTimer);
  catalogDebounceTimer = setTimeout(() => {
    fetchCatalogPage(1);
  }, 180);
}

function attachGlobalListeners() {
  // 1. IME Composition Lifecycle Listeners (Fixes Chinese Pinyin turning into raw English letters!)
  document.addEventListener("compositionstart", (e) => {
    if (e.target?.id) {
      imeComposingInputs.add(e.target.id);
    }
  });

  document.addEventListener("compositionend", (e) => {
    const t = e.target;
    if (!t?.id) return;
    imeComposingInputs.delete(t.id);

    if (t.id === "catalog-search-input") {
      handleCatalogInputCommit(t.value);
    } else if (t.id === "gh-search-input") {
      state.searchQuery = t.value;
    } else if (t.id === "inspect-url-input") {
      state.inspectInput = t.value;
    } else if (t.id === "inspect-sub-filter") {
      state.inspectSubFilter = t.value;
      smartRefreshView();
    }
  });

  document.addEventListener("input", (e) => {
    const t = e.target;
    if (!t?.id) return;
    // CRITICAL: Do NOT trigger search or DOM updates while Pinyin IME is composing!
    if (e.isComposing || imeComposingInputs.has(t.id)) {
      return;
    }

    if (t.id === "catalog-search-input") {
      handleCatalogInputCommit(t.value);
    } else if (t.id === "gh-search-input") {
      state.searchQuery = t.value;
    } else if (t.id === "inspect-url-input") {
      state.inspectInput = t.value;
    } else if (t.id === "inspect-sub-filter") {
      state.inspectSubFilter = t.value;
      smartRefreshView();
    }
  });

  document.addEventListener("keydown", (e) => {
    // Ignore Enter while selecting IME candidates (`isComposing` or keyCode 229)
    if (e.isComposing || e.keyCode === 229 || (e.target?.id && imeComposingInputs.has(e.target.id))) {
      return;
    }
    if (e.key !== "Enter") return;
    const t = e.target;
    if (t.id === "gh-search-input") {
      e.preventDefault();
      state.searchQuery = t.value;
      runGitHubSearch(1, true);
    } else if (t.id === "inspect-url-input") {
      e.preventDefault();
      openRepoInspector(t.value, true);
    } else if (t.id === "catalog-search-input") {
      e.preventDefault();
      clearTimeout(catalogDebounceTimer);
      state.catalogQuery = t.value;
      fetchCatalogPage(1);
    }
  });

  document.addEventListener("change", (e) => {
    const t = e.target;
    if (t.id === "header-scope-select") {
      state.installScope = t.value;
    } else if (t.id === "catalog-sort-select") {
      state.catalogSort = t.value;
      fetchCatalogPage(1);
    } else if (t.id === "gh-sort-select") {
      state.searchSort = t.value;
      runGitHubSearch(1);
    } else if (t.id === "local-upload-file-input") {
      const f = t.files?.[0];
      if (f) readUploadFileAsBase64(f);
      t.value = "";
    }
  });

  document.addEventListener("dragover", (e) => {
    const dz = e.target?.closest?.("#local-upload-dropzone");
    if (dz) {
      e.preventDefault();
      dz.classList.add("drag-active");
    }
  });

  document.addEventListener("dragleave", (e) => {
    const dz = e.target?.closest?.("#local-upload-dropzone");
    if (dz && !dz.contains(e.relatedTarget)) {
      dz.classList.remove("drag-active");
    }
  });

  document.addEventListener("drop", (e) => {
    const dz = e.target?.closest?.("#local-upload-dropzone");
    if (dz) {
      e.preventDefault();
      dz.classList.remove("drag-active");
      const f = e.dataTransfer?.files?.[0];
      if (f) readUploadFileAsBase64(f);
    }
  });

  document.addEventListener("click", async (e) => {
    if (
      e.target?.closest?.("#local-upload-dropzone") &&
      !e.target?.closest?.("#btn-clear-upload-file")
    ) {
      const fileInp = document.getElementById("local-upload-file-input");
      if (fileInp) fileInp.click();
      return;
    }
    const target = e.target.closest("button, a");
    if (!target) {
      if (e.target?.id === "modal-backdrop") {
        state.modal = null;
        renderModal();
      }
      return;
    }

    const extUrl = target.getAttribute("data-ext-url");
    if (extUrl) {
      e.preventDefault();
      bridge.openExternal(extUrl);
      return;
    }

    const tab = target.getAttribute("data-tab");
    if (tab) {
      state.activeTab = tab;
      state.confirmUninstallKey = "";
      if (!state.ready) {
        document.querySelectorAll(".nav-tab").forEach((btn) => {
          btn.classList.toggle("active", btn.getAttribute("data-tab") === tab);
        });
        return;
      }
      renderApp();
      if (tab === "search" && !state.searchExecuted && !state.searchLoading) {
        runGitHubSearch(1);
      }
      return;
    }

    if (target.id === "header-quota-pill") {
      state.activeTab = "settings";
      renderApp();
      return;
    }

    if (target.id === "boot-retry-btn") {
      setBootProgress(12, "星穹猫娘正在重新连接本地高速通道...", { allowReset: true });
      await runBootSequence();
      return;
    }

    if (target.id === "header-refresh-btn" || target.id === "refresh-installed-btn") {
      if (!state.ready) {
        await runBootSequence();
        return;
      }
      await refreshBootstrap();
      showToast("已刷新本地与索引状态", "info");
      return;
    }

    if (target.id === "header-self-update-btn" || target.id === "btn-self-update-card") {
      if (state.selfUpdating) return;
      state.selfUpdating = true;
      renderApp();
      try {
        const res = await bridge.callTool("mp_self_update", {});
        if (res.catalogPage) applyCatalogPage(res.catalogPage);
        if (res.trending) state.trending = { ...state.trending, ...res.trending };
        if (res.stats) state.catalogStats = { ...state.catalogStats, ...res.stats };
        state.selfUpdateInfo = { hasUpdate: false, localVersion: res.version, remoteVersion: res.version };
        showToast(res.message || "市场在线升级成功！", "success");
      } catch (err) {
        showToast(`升级失败: ${err.message}`, "error");
      } finally {
        state.selfUpdating = false;
        renderApp();
      }
      return;
    }

    if (target.id === "btn-rotate-daily" || target.getAttribute("data-rotate-daily")) {
      await rotateDailyPicks();
      return;
    }

    if (target.id === "btn-refresh-trending") {
      await refreshWeeklyTrendingNow();
      return;
    }

    const trendingKind = target.getAttribute("data-trending-kind");
    if (trendingKind) {
      await fetchTrendingView({ kindFilter: trendingKind, rotationOffset: 0 });
      return;
    }

    const trendingSort = target.getAttribute("data-trending-sort");
    if (trendingSort) {
      await fetchTrendingView({ leaderboardSort: trendingSort });
      return;
    }

    if (target.id === "sync-cloud-btn") {
      await syncCloudRegistry();
      return;
    }

    if (target.id === "btn-clear-upload-file") {
      state.uploadFile = null;
      const fileZone = document.getElementById("upload-file-status-zone");
      if (fileZone) fileZone.innerHTML = renderUploadFileStatusHtml();
      return;
    }

    if (target.id === "btn-run-local-upload") {
      await triggerLocalUploadInstall();
      return;
    }

    if (target.id === "btn-prepare-submission") {
      await runPrepareSubmission();
      return;
    }

    if (target.id === "btn-submit-community") {
      await runSubmitToCommunity(false);
      return;
    }

    if (target.id === "btn-submit-local-only") {
      await runSubmitToCommunity(true);
      return;
    }

    if (target.getAttribute("data-jump-gh")) {
      state.activeTab = "search";
      state.searchQuery = state.catalogQuery.trim();
      renderApp();
      await runGitHubSearch(1);
      return;
    }

    // Catalog kind filter, category chip & pagination
    const kindF = target.getAttribute("data-kind-filter");
    if (kindF) {
      state.catalogKind = kindF;
      await fetchCatalogPage(1);
      return;
    }

    const cat = target.getAttribute("data-cat");
    if (cat) {
      state.catalogCategory = cat;
      await fetchCatalogPage(1);
      return;
    }

    const catPageAttr = target.getAttribute("data-cat-page");
    if (catPageAttr) {
      const nextP = Number(catPageAttr);
      if (nextP >= 1 && nextP <= state.catalogTotalPages) {
        await fetchCatalogPage(nextP);
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
      return;
    }

    // Favorite toggle
    const favId = target.getAttribute("data-fav");
    if (favId) {
      try {
        const res = await bridge.callTool("mp_toggle_favorite", { repoId: favId });
        state.favorites = res.favorites || [];
        if (state.catalogKind === "favorites") {
          await fetchCatalogPage(1);
        } else {
          smartRefreshView();
        }
      } catch (err) {
        showToast(err.message, "error");
      }
      return;
    }

    // Catalog card direct install
    const catInstallRepo = target.getAttribute("data-catalog-install");
    if (catInstallRepo) {
      await triggerInstall({
        repoInput: catInstallRepo,
        subpath: target.getAttribute("data-subpath") || "",
        installKind: target.getAttribute("data-kind") || "auto",
        targetSlug: target.getAttribute("data-slug") || "",
      });
      return;
    }

    // GitHub Search presets & pagination
    const preset = target.getAttribute("data-preset");
    if (preset) {
      state.searchPreset = preset;
      await runGitHubSearch(1);
      return;
    }
    if (target.id === "gh-search-submit-btn") {
      const inp = document.getElementById("gh-search-input");
      if (inp) state.searchQuery = inp.value;
      await runGitHubSearch(1, true);
      return;
    }
    if (target.id === "search-prev-btn" && state.searchPage > 1) {
      await runGitHubSearch(state.searchPage - 1);
      return;
    }
    if (target.id === "search-next-btn") {
      await runGitHubSearch(state.searchPage + 1);
      return;
    }

    // Inspect Repo button
    const inspectRepo = target.getAttribute("data-inspect");
    if (inspectRepo) {
      await openRepoInspector(inspectRepo);
      return;
    }
    if (target.id === "inspect-submit-btn") {
      const inp = document.getElementById("inspect-url-input");
      await openRepoInspector(inp ? inp.value : state.inspectInput, true);
      return;
    }

    // Quick / Full / Subpath Install buttons
    const quickRepo = target.getAttribute("data-quick-install");
    if (quickRepo) {
      await triggerInstall({ repoInput: quickRepo, installKind: "auto" });
      return;
    }

    const fullPluginRepo = target.getAttribute("data-install-full-plugin");
    if (fullPluginRepo) {
      await triggerInstall({ repoInput: fullPluginRepo, installKind: "plugin" });
      return;
    }

    const subPluginRepo = target.getAttribute("data-install-subplugin");
    if (subPluginRepo) {
      await triggerInstall({
        repoInput: subPluginRepo,
        subpath: target.getAttribute("data-subpath") || "",
        installKind: "plugin",
        targetSlug: target.getAttribute("data-slug") || "",
      });
      return;
    }

    const skillRepo = target.getAttribute("data-install-skill");
    if (skillRepo) {
      await triggerInstall({
        repoInput: skillRepo,
        subpath: target.getAttribute("data-subpath") || "",
        installKind: "skill",
        targetSlug: target.getAttribute("data-slug") || "",
      });
      return;
    }

    // Preview SKILL.md or Local Doc
    const previewRepo = target.getAttribute("data-preview-skill");
    if (previewRepo) {
      await previewRemoteSkill(
        previewRepo,
        target.getAttribute("data-skill-file") || "SKILL.md",
        target.getAttribute("data-ref") || ""
      );
      return;
    }

    const openFolderPath = target.getAttribute("data-open-folder");
    if (openFolderPath) {
      try {
        const res = await bridge.callTool("mp_open_folder", { itemPath: openFolderPath });
        showToast(res.message || "已打开文件夹", "info");
      } catch (err) {
        showToast(err.message, "error");
      }
      return;
    }

    if (target.getAttribute("data-goto-installed")) {
      state.modal = null;
      state.activeTab = "installed";
      renderApp();
      return;
    }

    const localDocPath = target.getAttribute("data-local-doc");
    if (localDocPath) {
      await previewLocalDoc(target.getAttribute("data-doc-title") || "说明文档", localDocPath);
      return;
    }

    if (target.id === "modal-close-btn") {
      state.modal = null;
      renderModal();
      return;
    }

    // Installed tab filters & actions
    const instFilter = target.getAttribute("data-inst-filter");
    if (instFilter) {
      state.installedFilter = instFilter;
      renderApp();
      return;
    }

    const toggleDir = target.getAttribute("data-toggle-item");
    if (toggleDir) {
      await triggerToggle({
        kind: target.getAttribute("data-kind"),
        scope: target.getAttribute("data-scope"),
        dirName: toggleDir,
        enable: target.getAttribute("data-enable") === "true",
      });
      return;
    }

    const updateDir = target.getAttribute("data-update-item");
    if (updateDir) {
      await triggerUpdate({
        kind: target.getAttribute("data-kind"),
        scope: target.getAttribute("data-scope"),
        dirName: updateDir,
      });
      return;
    }

    const askUninstall = target.getAttribute("data-ask-uninstall");
    if (askUninstall) {
      state.confirmUninstallKey = askUninstall;
      renderApp();
      return;
    }
    if (target.getAttribute("data-cancel-uninstall")) {
      state.confirmUninstallKey = "";
      renderApp();
      return;
    }
    const confirmDir = target.getAttribute("data-confirm-uninstall");
    if (confirmDir) {
      await triggerUninstall({
        kind: target.getAttribute("data-kind"),
        scope: target.getAttribute("data-scope"),
        dirName: confirmDir,
      });
      return;
    }

    // Settings Save / Clear Token
    if (target.id === "save-settings-btn") {
      const tokenVal = document.getElementById("set-gh-token")?.value ?? "";
      const mirrorVal = document.getElementById("set-git-mirror")?.value ?? "";
      const scopeVal = document.getElementById("set-default-scope")?.value ?? "global";
      const autoDeps = Boolean(document.getElementById("set-auto-deps")?.checked);
      try {
        const res = await bridge.callTool("mp_save_settings", {
          githubToken: tokenVal.trim() ? tokenVal.trim() : "__KEEP__",
          gitMirrorPrefix: mirrorVal,
          defaultScope: scopeVal,
          autoInstallDeps: autoDeps,
        });
        state.settings = res.settings || state.settings;
        if (res.rateLimit) state.rateLimit = res.rateLimit;
        state.installScope =
          state.settings.defaultScope === "workspace" && state.hasWorkspace
            ? "workspace"
            : "global";
        showToast(res.message || "设置已保存", "success");
        renderApp();
      } catch (err) {
        showToast(err.message, "error");
      }
      return;
    }

    if (target.id === "clear-token-btn") {
      try {
        const res = await bridge.callTool("mp_save_settings", { githubToken: "" });
        state.settings = res.settings || state.settings;
        if (res.rateLimit) state.rateLimit = res.rateLimit;
        showToast("已清除保存的 GitHub Token", "info");
        renderApp();
      } catch (err) {
        showToast(err.message, "error");
      }
    }
  });
}

function isIframeVisibleNow() {
  if (typeof window === "undefined") return true;
  if (window.parent === window) return true;
  return !document.hidden && window.innerWidth > 0 && window.innerHeight > 0;
}

function waitUntilIframeVisible() {
  if (isIframeVisibleNow()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let ro = null;
    const finish = () => {
      if (settled) return;
      if (!isIframeVisibleNow()) return;
      settled = true;
      window.removeEventListener("resize", finish);
      window.removeEventListener("focus", finish);
      document.removeEventListener("visibilitychange", finish);
      document.removeEventListener("pointerenter", finish);
      ro?.disconnect();
      resolve();
    };
    window.addEventListener("resize", finish, { passive: true });
    window.addEventListener("focus", finish);
    document.addEventListener("visibilitychange", finish);
    document.addEventListener("pointerenter", finish);
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(finish);
      ro.observe(document.documentElement);
    }
  });
}

function animateHachimiSprintTo100(durationMs = 460, label = "") {
  return new Promise((resolve) => {
    const startPct = currentBootPct;
    const startTs = Date.now();
    if (label) setBootSubtitle(label);
    const tick = setInterval(() => {
      const t = Math.min(1, (Date.now() - startTs) / Math.max(120, durationMs));
      // Smooth ease-out curve so the Gemini kitten sprints energetically to the golden star
      const eased = 1 - Math.pow(1 - t, 2.2);
      const nextPct = startPct + (100 - startPct) * eased;
      setBootProgress(nextPct);
      if (t >= 1) {
        clearInterval(tick);
        setBootProgress(100);
        resolve();
      }
    }, 26);
  });
}

let bootInFlight = false;

async function runBootSequence() {
  if (bootInFlight || state.ready) return;
  bootInFlight = true;

  const retryZone = document.getElementById("boot-retry-zone");
  if (retryZone) retryZone.style.display = "none";

  const startedHidden = !isIframeVisibleNow();
  let cruiseTimer = null;

  // Use pure setTimeout/setInterval (NEVER unguarded requestAnimationFrame, which freezes
  // inside background pre-mounted Sidecar iframes in Chromium/Electron!)
  await new Promise((r) => setTimeout(r, 16));

  if (!startedHidden) {
    cruiseTimer = setInterval(() => {
      if (currentBootPct < 78) {
        const step = currentBootPct < 45 ? 4 : currentBootPct < 65 ? 2.2 : 0.9;
        setBootProgress(currentBootPct + step);
      }
    }, 36);
  }

  try {
    if (!startedHidden) {
      setBootProgress(18, "星穹猫娘正在连接本地高速通道...");
    }
    await bridge.connect();

    if (!startedHidden) {
      setBootProgress(36, "星穹猫娘正在搬运 1,260+ 全中文插件与技能...");
    }
    const bootData = await bridge.callTool("mp_bootstrap", {
      initialTab: state.activeTab,
      initialQuery: state.catalogQuery,
    });
    applyBootstrapPayload(bootData, { markReady: false });

    if (cruiseTimer) {
      clearInterval(cruiseTimer);
      cruiseTimer = null;
    }

    // If Antigravity pre-mounted this Sidecar iframe hidden in the background at app launch,
    // wait until the user actually clicks "GitHub 插件市场" so they see the cute cat-girl run!
    if (startedHidden && !isIframeVisibleNow()) {
      await waitUntilIframeVisible();
    }

    const totalCount = (state.catalogStats.total || 1263).toLocaleString();
    await animateHachimiSprintTo100(
      startedHidden ? 520 : 440,
      `喵~ 已搬运 ${totalCount} 项中文扩展，星穹猫娘冲线中...`
    );
    await new Promise((r) => setTimeout(r, 85));

    const bootStage = document.getElementById("boot-stage");
    if (bootStage) {
      bootStage.classList.add("boot-exiting");
      await new Promise((r) => setTimeout(r, 145));
    }

    state.ready = true;
    state.justRevealed = true;
    renderApp();

    if (state.activeTab === "search") {
      if (state.searchQuery || !state.searchExecuted) {
        await runGitHubSearch(1);
      }
    } else if (state.activeTab === "inspect" && state.inspectInput) {
      await openRepoInspector(state.inspectInput);
    }

    bridge
      .callTool("mp_check_self_update", {})
      .then((info) => {
        if (info && info.hasUpdate) {
          state.selfUpdateInfo = info;
          renderApp();
        }
      })
      .catch(() => {});
  } catch (err) {
    if (cruiseTimer) {
      clearInterval(cruiseTimer);
      cruiseTimer = null;
    }
    setBootSubtitle(`连接异常：${err?.message || "请点击下方按钮重试"}`);
    if (retryZone) retryZone.style.display = "block";
    showToast(`初始化连接异常: ${err?.message || err}`, "error");
  } finally {
    bootInFlight = false;
  }
}

function boot() {
  attachGlobalListeners();
  if (!document.getElementById("boot-stage")) {
    renderApp();
  }
  window.addEventListener("focus", () => {
    if (!state.ready && !bootInFlight) {
      void runBootSequence();
    }
  });
  void runBootSequence();
}

boot();
