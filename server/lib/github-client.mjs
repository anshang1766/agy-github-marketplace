/**
 * Resilient GitHub Client with Dual-Engine Transport:
 * 1. GitHub REST API (`api.github.com` — fast JSON metadata, 5000/hr with token, 10/min search bucket).
 * 2. Automatic Git Smart-HTTP Treeless Engine (`git clone --depth 1 --filter=blob:none --no-checkout`)
 *    whenever `api.github.com` core quota (60/hr anonymous) is exhausted or low!
 *    Has ZERO 60/hr rate limit and avoids `raw.githubusercontent.com` DNS/SNI hangs.
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expandSearchIntent } from "./search-expander.mjs";
import { CURATED_CATALOG } from "./curated-catalog.mjs";

const execFileAsync = promisify(execFile);
const GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 14_000;
const GIT_CACHE_TTL_MS = 10 * 60 * 1000;

export class RateLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = "RateLimitError";
  }
}

/**
 * Parses flexible GitHub repo inputs:
 * - "owner/repo"
 * - "https://github.com/owner/repo"
 * - "https://github.com/owner/repo.git"
 * - "https://github.com/owner/repo/tree/main/skills/frontend-design"
 * - "https://github.com/owner/repo/blob/main/skills/pdf/SKILL.md"
 */
export function parseGitHubInput(input) {
  if (!input || typeof input !== "string") {
    throw new Error("请输入有效的 GitHub 仓库地址或 owner/repo。");
  }
  let raw = input.trim();
  if (raw.startsWith("git@github.com:")) {
    raw = "https://github.com/" + raw.slice("git@github.com:".length);
  }
  const ghIdx = raw.indexOf("github.com/");
  if (ghIdx > 0) {
    raw = "https://" + raw.slice(ghIdx);
  }

  let pathname = raw;
  if (/^https?:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`无法解析 URL: ${input}`);
    }
    if (!url.hostname.toLowerCase().endsWith("github.com")) {
      throw new Error(`仅支持 GitHub 仓库地址，收到域名: ${url.hostname}`);
    }
    pathname = url.pathname;
  }

  const parts = pathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);

  if (parts.length < 2) {
    throw new Error(`仓库格式不正确（示例: anthropics/skills 或 https://github.com/obra/superpowers）`);
  }

  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`非法的仓库名称: ${owner}/${repo}`);
  }

  let ref = "";
  let subpath = "";
  if ((parts[2] === "tree" || parts[2] === "blob") && parts.length >= 4) {
    ref = parts[3];
    subpath = parts.slice(4).join("/");
    if (parts[2] === "blob" && subpath.endsWith("/SKILL.md")) {
      subpath = subpath.slice(0, -"/SKILL.md".length);
    } else if (parts[2] === "blob" && subpath === "SKILL.md") {
      subpath = "";
    }
  }

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    ref,
    subpath,
  };
}

function stripSearchHtml(raw = "") {
  return String(raw || "")
    .replace(/<\/?em>/gi, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export class GitHubClient {
  constructor({ store }) {
    this.store = store;
    this._gitInflight = new Map();
    this._gitReadQueues = new Map();
  }

  _enqueueGitRead(repoDir, fn) {
    const prev = this._gitReadQueues.get(repoDir) || Promise.resolve();
    const next = prev.then(fn, fn);
    this._gitReadQueues.set(
      repoDir,
      next.catch(() => {})
    );
    return next;
  }

  _headers(extra = {}) {
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Antigravity-GitHub-Marketplace/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
      ...extra,
    };
    const token = this.store.getEffectiveGithubToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  _recordRateLimit(res, isSearchEndpoint = false) {
    if (isSearchEndpoint) return; // Don't overwrite core 60/5000 limit with search 10/30 limit
    const limit = Number(res.headers.get("x-ratelimit-limit"));
    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    if (!Number.isNaN(limit) && limit > 0) {
      this.store.updateRateLimit({
        limit,
        remaining: Number.isNaN(remaining) ? null : remaining,
        resetAt: !Number.isNaN(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null,
      });
    }
  }

  _isCoreQuotaExhausted() {
    if (this.store.getEffectiveGithubToken()) return false;
    const rl = this.store.getRateLimit();
    if (rl.remaining !== null && rl.remaining <= 2) {
      if (!rl.resetAt || new Date(rl.resetAt).getTime() > Date.now()) {
        return true;
      }
    }
    return false;
  }

  async requestJson(endpoint, { timeoutMs = DEFAULT_TIMEOUT_MS, cacheKey, ttlMs } = {}) {
    if (cacheKey) {
      const hit = this.store.getCached(cacheKey);
      if (hit !== null) return hit;
    }

    const isSearch = endpoint.startsWith("/search/");
    if (!isSearch && this._isCoreQuotaExhausted()) {
      throw new RateLimitError("GitHub REST API 匿名配额已满，自动切换 Git 高速通道");
    }

    const url = endpoint.startsWith("http") ? endpoint : `${GITHUB_API_BASE}${endpoint}`;
    let res;
    try {
      res = await fetch(url, {
        headers: this._headers(),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`连接 GitHub API 超时或网络异常 (${err.message})`);
    }

    this._recordRateLimit(res, isSearch);

    if (!res.ok) {
      let detail = "";
      try {
        const errBody = await res.json();
        detail = errBody?.message || "";
      } catch {
        // ignore
      }
      if ((res.status === 403 || res.status === 429) && detail.toLowerCase().includes("rate limit")) {
        if (!isSearch) {
          this.store.updateRateLimit({ remaining: 0 });
        }
        throw new RateLimitError(
          `GitHub API 匿名请求配额已满。可在「设置与加速」页配置免费 GitHub Token 提升至 5000 次/小时。`
        );
      }
      if (res.status === 404) {
        throw new Error(`未找到该 GitHub 仓库或路径 (404): ${endpoint}`);
      }
      throw new Error(`GitHub API 请求失败 (HTTP ${res.status}): ${detail || res.statusText}`);
    }

    const data = await res.json();
    if (cacheKey && ttlMs) {
      await this.store.setCached(cacheKey, data, ttlMs);
    }
    return data;
  }

  // ---------------------------------------------------------------------------
  // Git Smart-HTTP Treeless Engine (Rate-Limit-Free Fallback!)
  // ---------------------------------------------------------------------------
  async _ensureTreelessGitRepo(owner, repo, ref = "", forceRefresh = false) {
    // Reuse default-branch clone if ref matches the already-cloned HEAD branch
    const cacheRoot = path.join(os.tmpdir(), "agy-market-gitcache");
    const defaultDir = path.join(cacheRoot, `${owner}__${repo}__DEFAULT`);
    if (!forceRefresh && existsSync(path.join(defaultDir, ".git", "HEAD"))) {
      try {
        const st = await fs.stat(path.join(defaultDir, ".git", "HEAD"));
        if (Date.now() - st.mtimeMs < GIT_CACHE_TTL_MS) {
          if (!ref || ref === "HEAD") return defaultDir;
          const { stdout } = await execFileAsync(
            "git",
            ["-C", defaultDir, "rev-parse", "--abbrev-ref", "HEAD"],
            { timeout: 3000 }
          ).catch(() => ({ stdout: "" }));
          const sym = await execFileAsync(
            "git",
            ["-C", defaultDir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
            { timeout: 3000 }
          ).catch(() => ({ stdout: "" }));
          const defBranch = sym.stdout.trim().replace(/^origin\//, "") || stdout.trim();
          if (defBranch === ref || ref === "main" || ref === "master") {
            return defaultDir;
          }
        }
      } catch {
        // continue below
      }
    }

    const safeRef = !ref || ref === "HEAD" ? "DEFAULT" : ref.replace(/[^A-Za-z0-9._-]/g, "_");
    const repoDir = path.join(cacheRoot, `${owner}__${repo}__${safeRef}`);
    const inflightKey = `${owner}/${repo}@${safeRef}`;

    if (!forceRefresh && existsSync(path.join(repoDir, ".git", "HEAD"))) {
      try {
        const st = await fs.stat(path.join(repoDir, ".git", "HEAD"));
        if (Date.now() - st.mtimeMs < GIT_CACHE_TTL_MS) {
          return repoDir;
        }
      } catch {
        // re-clone below
      }
    }

    if (this._gitInflight.has(inflightKey)) {
      return this._gitInflight.get(inflightKey);
    }

    const task = (async () => {
      await fs.mkdir(cacheRoot, { recursive: true });
      await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});

      const mirrorPrefix = (this.store.getSettings().gitMirrorPrefix || "").trim();
      const directUrl = `https://github.com/${owner}/${repo}.git`;
      const urls = mirrorPrefix ? [`${mirrorPrefix}/${directUrl}`, directUrl] : [directUrl];

      let lastErr = null;
      for (const cloneUrl of urls) {
        try {
          const args = ["clone", "--depth", "1", "--filter=blob:none", "--no-checkout"];
          if (ref && ref !== "HEAD" && !/^[0-9a-f]{40}$/i.test(ref)) {
            args.push("--branch", ref);
          }
          args.push(cloneUrl, repoDir);
          await execFileAsync("git", args, { timeout: 45_000 });
          return repoDir;
        } catch (err) {
          lastErr = err;
          await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});
        }
      }
      throw new Error(`无法访问 GitHub 仓库 ${owner}/${repo}: ${lastErr?.message || "克隆失败"}`);
    })();

    this._gitInflight.set(inflightKey, task);
    try {
      return await task;
    } finally {
      this._gitInflight.delete(inflightKey);
    }
  }

  async _getRepoViaGit(owner, repo, forceRefresh = false) {
    const repoDir = await this._ensureTreelessGitRepo(owner, repo, "", forceRefresh);
    let defaultBranch = "main";
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["-C", repoDir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        { timeout: 5000 }
      );
      defaultBranch = stdout.trim().replace(/^origin\//, "") || "main";
    } catch {
      // keep main
    }

    const fullName = `${owner}/${repo}`;
    const curatedHit = CURATED_CATALOG.find(
      (c) => c.id.toLowerCase() === fullName.toLowerCase()
    );

    return {
      full_name: fullName,
      name: repo,
      owner: {
        login: owner,
        avatar_url: `https://avatars.githubusercontent.com/${owner}?s=64`,
      },
      description: curatedHit?.description || "通过 Git 高速免配额通道解析的仓库",
      stargazers_count: curatedHit?.starsHint || 0,
      forks_count: 0,
      default_branch: defaultBranch,
      license: null,
      html_url: `https://github.com/${fullName}`,
    };
  }

  async _getRepoTreeViaGit(owner, repo, ref = "", forceRefresh = false) {
    const repoDir = await this._ensureTreelessGitRepo(owner, repo, ref, forceRefresh);
    const { stdout: headOut } = await execFileAsync(
      "git",
      ["-C", repoDir, "rev-parse", "HEAD"],
      { timeout: 5000 }
    );
    const commitSha = headOut.trim();

    const { stdout: lsOut } = await execFileAsync(
      "git",
      ["-c", "core.quotePath=false", "-C", repoDir, "ls-tree", "-r", "HEAD"],
      { timeout: 15_000, maxBuffer: 25 * 1024 * 1024 }
    );

    const tree = [];
    for (const line of lsOut.split("\n")) {
      if (!line.trim()) continue;
      // Format: <mode> <type> <sha>\t<path>
      const tabIdx = line.indexOf("\t");
      if (tabIdx === -1) continue;
      const metaParts = line.slice(0, tabIdx).trim().split(/\s+/);
      const filePath = line.slice(tabIdx + 1);
      if (metaParts.length >= 3 && metaParts[1] === "blob") {
        tree.push({
          mode: metaParts[0],
          type: "blob",
          sha: metaParts[2],
          size: 0,
          path: filePath,
        });
      }
    }

    return {
      sha: commitSha,
      tree,
      truncated: false,
    };
  }

  async _getFileTextViaGit(owner, repo, filePath, ref = "") {
    const cleanPath = filePath.replace(/^\/+/, "");
    const repoDir = await this._ensureTreelessGitRepo(owner, repo, ref, false);
    return this._enqueueGitRead(repoDir, async () => {
      const { stdout } = await execFileAsync(
        "git",
        ["-C", repoDir, "show", `HEAD:${cleanPath}`],
        { timeout: 20_000, maxBuffer: 10 * 1024 * 1024 }
      );
      return stdout;
    });
  }

  // ---------------------------------------------------------------------------
  // Public Methods
  // ---------------------------------------------------------------------------
  buildSearchQuery(userQuery = "", preset = "ecosystem") {
    const q = userQuery.trim();
    if (preset === "raw" || preset === "custom") {
      return q || "antigravity plugin";
    }
    if (preset === "antigravity") {
      return q ? `${q} antigravity` : "topic:google-antigravity";
    }
    if (preset === "skills") {
      return q ? `${q} SKILL.md` : "agent skills SKILL.md stars:>5";
    }
    if (preset === "plugins") {
      return q ? `${q} antigravity plugin` : "antigravity plugin stars:>2";
    }
    if (!q) {
      return "topic:google-antigravity stars:>5";
    }
    return `${q} antigravity`;
  }

  /**
   * Bilingual multi-angle search: expands Chinese/colloquial queries into parallel
   * Chinese + English synonym queries so English-named or README-tagged repos are never missed!
   */
  async searchRepositoriesExpanded({
    query = "",
    preset = "ecosystem",
    sort = "stars",
    page = 1,
    perPage = 24,
    forceRefresh = false,
  } = {}) {
    const trimmed = query.trim();
    if (!trimmed || Number(page) > 1) {
      return this.searchRepositories({ query: trimmed, preset, sort, page, perPage, forceRefresh });
    }

    const intent = expandSearchIntent(trimmed);
    const subQueries = [];

    if (preset === "raw") {
      subQueries.push(trimmed);
      for (const gq of intent.githubQueries.slice(0, 2)) {
        if (!subQueries.includes(gq)) subQueries.push(gq);
      }
    } else if (preset === "skills") {
      subQueries.push(`${trimmed} SKILL.md`);
      for (const mc of intent.conceptGroups.slice(0, 2)) {
        const kw = mc.ghKeywords?.[0];
        if (kw) {
          const sq = `${kw} SKILL.md`;
          if (!subQueries.includes(sq)) subQueries.push(sq);
        }
      }
    } else {
      for (const gq of intent.githubQueries) {
        if (!subQueries.includes(gq)) subQueries.push(gq);
      }
      if (subQueries.length === 0) {
        subQueries.push(this.buildSearchQuery(trimmed, preset));
      }
    }

    const batches = await Promise.all(
      subQueries.slice(0, 4).map((sq, idx) =>
        this.searchRepositories({
          query: sq,
          preset: "raw",
          sort,
          page: 1,
          perPage: idx === 0 ? perPage : 16,
          forceRefresh,
        }).catch(() => ({ totalCount: 0, items: [] }))
      )
    );

    const seen = new Set();
    const merged = [];
    let maxTotal = 0;

    for (const b of batches) {
      maxTotal = Math.max(maxTotal, Number(b.totalCount) || 0);
      for (const it of b.items || []) {
        const key = (it.fullName || "").toLowerCase();
        if (!key || seen.has(key)) continue;
        // Filter out Java Spring Boot false-positives when "boot" came from boot-animation expansion
        const hay = `${it.fullName} ${it.description || ""} ${(it.topics || []).join(" ")}`.toLowerCase();
        if (/\bspring\s*boot\b/i.test(hay) && !/antigravity|splash|animation|开机|动画/i.test(hay)) {
          continue;
        }
        seen.add(key);
        merged.push(it);
      }
    }

    merged.sort((a, b) => {
      if (sort === "updated") {
        return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
      }
      const hayA = `${a.fullName} ${a.description || ""} ${(a.topics || []).join(" ")}`;
      const hayB = `${b.fullName} ${b.description || ""} ${(b.topics || []).join(" ")}`;
      const agyA = /antigravity|\bagy\b|反重力/i.test(hayA) ? 45 : 0;
      const agyB = /antigravity|\bagy\b|反重力/i.test(hayB) ? 45 : 0;
      const scoreA = agyA + Math.log10((a.stars || 0) + 1) * 28;
      const scoreB = agyB + Math.log10((b.stars || 0) + 1) * 28;
      return scoreB - scoreA;
    });

    return {
      query: subQueries.join(" | "),
      totalCount: Math.max(maxTotal, merged.length),
      page: 1,
      items: merged.slice(0, Math.max(Number(perPage) || 24, 24)),
      rateLimit: this.store.getRateLimit(),
    };
  }

  async searchRepositories({
    query = "",
    preset = "ecosystem",
    sort = "stars",
    page = 1,
    perPage = 24,
    forceRefresh = false,
  } = {}) {
    const builtQuery = this.buildSearchQuery(query, preset);
    const params = new URLSearchParams({
      q: builtQuery,
      per_page: String(Math.min(Math.max(Number(perPage) || 24, 1), 50)),
      page: String(Math.max(Number(page) || 1, 1)),
    });
    if (sort === "stars" || sort === "updated") {
      params.set("sort", sort);
      params.set("order", "desc");
    }

    const cacheKey = forceRefresh ? null : `search:${params.toString()}`;
    if (cacheKey) {
      const cachedHit = this.store.getCached(cacheKey);
      if (cachedHit && Array.isArray(cachedHit.items)) {
        return {
          query: builtQuery,
          totalCount: cachedHit.total_count || cachedHit.items.length,
          page: Number(page) || 1,
          items: this._mapRestSearchItems(cachedHit.items),
          rateLimit: this.store.getRateLimit(),
        };
      }
    }

    try {
      const data = await this.requestJson(`/search/repositories?${params.toString()}`, {
        cacheKey,
        ttlMs: 5 * 60 * 1000,
      });

      const items = this._mapRestSearchItems(data.items || []);
      return {
        query: builtQuery,
        totalCount: data.total_count || items.length,
        page: Number(page) || 1,
        items,
        rateLimit: this.store.getRateLimit(),
      };
    } catch (err) {
      return await this._searchRepositoriesWebFallback({
        builtQuery,
        sort,
        page,
        perPage,
        cacheKey,
        originalError: err,
      });
    }
  }

  _mapRestSearchItems(rawItems = []) {
    return rawItems.map((r) => ({
      id: r.full_name,
      owner: r.owner?.login || "",
      repo: r.name,
      fullName: r.full_name,
      displayName: r.name,
      description: r.description || "暂无仓库简介",
      stars: r.stargazers_count || 0,
      forks: r.forks_count || 0,
      createdAt: r.created_at || "",
      updatedAt: r.pushed_at || r.updated_at || "",
      defaultBranch: r.default_branch || "main",
      language: r.language || "",
      license: r.license?.spdx_id || "",
      topics: Array.isArray(r.topics) ? r.topics.slice(0, 6) : [],
      avatarUrl: r.owner?.avatar_url || "",
      htmlUrl: r.html_url || `https://github.com/${r.full_name}`,
    }));
  }

  async _searchRepositoriesWebFallback({
    builtQuery,
    sort = "stars",
    page = 1,
    perPage = 24,
    cacheKey = null,
    originalError = null,
  }) {
    const webParams = new URLSearchParams({
      q: builtQuery,
      type: "repositories",
      p: String(Math.max(Number(page) || 1, 1)),
    });
    if (sort === "stars" || sort === "updated") {
      webParams.set("s", sort);
      webParams.set("o", "desc");
    }

    const res = await fetch(`https://github.com/search?${webParams.toString()}`, {
      headers: {
        Accept: "application/json",
        "X-Requested-With": "XMLHttpRequest",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);

    if (!res || !res.ok) {
      throw originalError || new Error("GitHub 仓库检索暂时不可用，请稍后重试。");
    }

    const payload = await res.json().catch(() => null);
    const route = payload?.payload?.blackbirdSearchRoute || payload?.payload || {};
    const rawResults = Array.isArray(route.results) ? route.results : [];

    const normalizedForCache = rawResults.slice(0, Math.max(Number(perPage) || 24, 1)).map((r) => {
      const repoInfo = r.repo?.repository || {};
      const owner = repoInfo.owner_login || String(stripSearchHtml(r.hl_name)).split("/")[0] || "";
      const name = repoInfo.name || String(stripSearchHtml(r.hl_name)).split("/")[1] || "";
      const fullName = owner && name ? `${owner}/${name}` : stripSearchHtml(r.hl_name);
      return {
        full_name: fullName,
        owner: { login: owner, avatar_url: owner ? `https://github.com/${owner}.png?size=80` : "" },
        name: name || fullName,
        description: stripSearchHtml(r.hl_trunc_description || "") || "暂无仓库简介",
        stargazers_count: Number(r.followers) || 0,
        forks_count: 0,
        pushed_at: repoInfo.updated_at || "",
        default_branch: "main",
        language: r.language || "",
        license: null,
        topics: Array.isArray(r.topics) ? r.topics.slice(0, 6) : [],
        html_url: `https://github.com/${fullName}`,
      };
    });

    if (cacheKey && normalizedForCache.length > 0) {
      await this.store.setCached(
        cacheKey,
        { total_count: route.result_count || normalizedForCache.length, items: normalizedForCache },
        5 * 60 * 1000
      );
    }

    return {
      query: builtQuery,
      totalCount: Number(route.result_count) || normalizedForCache.length,
      page: Number(page) || 1,
      items: this._mapRestSearchItems(normalizedForCache),
      rateLimit: this.store.getRateLimit(),
    };
  }

  async getRepo(owner, repo, { forceRefresh = false } = {}) {
    const cacheKey = forceRefresh ? null : `repo:${owner}/${repo}`;
    if (cacheKey) {
      const hit = this.store.getCached(cacheKey);
      if (hit) return hit;
    }
    try {
      return await this.requestJson(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
        { cacheKey, ttlMs: 5 * 60 * 1000 }
      );
    } catch (err) {
      if (err instanceof RateLimitError) {
        const gitData = await this._getRepoViaGit(owner, repo, forceRefresh);
        if (cacheKey) await this.store.setCached(cacheKey, gitData, 5 * 60 * 1000);
        return gitData;
      }
      throw err;
    }
  }

  async getRepoTree(owner, repo, ref, { forceRefresh = false } = {}) {
    const cacheKey = forceRefresh ? null : `tree:${owner}/${repo}@${ref}`;
    if (cacheKey) {
      const hit = this.store.getCached(cacheKey);
      if (hit) return hit;
    }
    try {
      return await this.requestJson(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
        {
          cacheKey,
          ttlMs: 10 * 60 * 1000,
          timeoutMs: 18_000,
        }
      );
    } catch (err) {
      if (err instanceof RateLimitError) {
        const gitTree = await this._getRepoTreeViaGit(owner, repo, ref, forceRefresh);
        if (cacheKey) await this.store.setCached(cacheKey, gitTree, 10 * 60 * 1000);
        return gitTree;
      }
      throw err;
    }
  }

  async getFileText(owner, repo, filePath, ref = "") {
    const cleanPath = filePath.replace(/^\/+/, "");
    const cacheKey = `file:${owner}/${repo}@${ref}:${cleanPath}`;
    const hit = this.store.getCached(cacheKey);
    if (hit !== null) return hit;

    // When unauthenticated, prefer reading from already-cloned treeless Git cache if present,
    // or switch automatically on RateLimitError so we save precious 60/hr API calls!
    const hasToken = Boolean(this.store.getEffectiveGithubToken());
    if (!hasToken) {
      try {
        const txt = await this._getFileTextViaGit(owner, repo, cleanPath, ref);
        await this.store.setCached(cacheKey, txt, 10 * 60 * 1000);
        return txt;
      } catch {
        // fall through to REST API if git wasn't available
      }
    }

    try {
      const encodedPath = cleanPath.split("/").map(encodeURIComponent).join("/");
      const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const data = await this.requestJson(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}${q}`,
        { timeoutMs: 14_000 }
      );

      if (data?.encoding === "base64" && typeof data.content === "string") {
        const txt = Buffer.from(data.content.replace(/\s+/g, ""), "base64").toString("utf8");
        await this.store.setCached(cacheKey, txt, 10 * 60 * 1000);
        return txt;
      }
      throw new Error(`无法读取文本文件: ${filePath}`);
    } catch (err) {
      if (err instanceof RateLimitError) {
        const txt = await this._getFileTextViaGit(owner, repo, cleanPath, ref);
        await this.store.setCached(cacheKey, txt, 10 * 60 * 1000);
        return txt;
      }
      throw err;
    }
  }

  async getBlobBuffer(owner, repo, blobSha) {
    const data = await this.requestJson(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`,
      { timeoutMs: 20_000 }
    );
    if (data?.encoding === "base64" && typeof data.content === "string") {
      return Buffer.from(data.content.replace(/\s+/g, ""), "base64");
    }
    return Buffer.from(data?.content || "", "utf8");
  }

  async getReadme(owner, repo, ref = "", subpath = "", existingPathsSet = null) {
    const candidates = [];
    if (subpath) {
      const cleanSub = subpath.replace(/^\/+|\/+$/g, "");
      candidates.push(
        `${cleanSub}/SKILL.md`,
        `${cleanSub}/README.zh.md`,
        `${cleanSub}/README_CN.md`,
        `${cleanSub}/README.md`
      );
    }
    candidates.push("README.zh.md", "README_CN.md", "README.md", "SKILL.md");

    for (const candidate of candidates) {
      if (existingPathsSet && !existingPathsSet.has(candidate)) {
        continue; // Zero wasted 404 requests!
      }
      try {
        const text = await this.getFileText(owner, repo, candidate, ref);
        if (text && text.trim()) {
          return {
            path: candidate,
            text: text.length > 75_000 ? text.slice(0, 75_000) + "\n\n...(文档过长已截断)..." : text,
          };
        }
      } catch {
        // try next candidate
      }
    }
    return { path: "", text: "" };
  }
}
