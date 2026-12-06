import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_SETTINGS = {
  githubToken: "",
  gitMirrorPrefix: "",
  defaultScope: "global", // "global" | "workspace"
  autoInstallDeps: true,
};

export function resolveDefaultDataDir(explicitDir) {
  if (explicitDir && explicitDir.trim() && !explicitDir.includes("${")) {
    return path.resolve(explicitDir);
  }
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return path.resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agy-github-marketplace");
}

export class MarketplaceStore {
  constructor({ dataDir } = {}) {
    this.dataDir = resolveDefaultDataDir(dataDir);
    this.settingsPath = path.join(this.dataDir, "settings.json");
    this.favoritesPath = path.join(this.dataDir, "favorites.json");
    this.cachePath = path.join(this.dataDir, "http-cache.json");
    this._settings = { ...DEFAULT_SETTINGS };
    this._favorites = new Set();
    this._memoryCache = new Map();
    this._rateLimit = {
      limit: null,
      remaining: null,
      resetAt: null,
      authenticated: false,
    };
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await this._loadSettings();
    await this._loadFavorites();
    await this._loadCache();
  }

  async _loadSettings() {
    try {
      if (existsSync(this.settingsPath)) {
        const raw = JSON.parse(await fs.readFile(this.settingsPath, "utf8"));
        this._settings = {
          ...DEFAULT_SETTINGS,
          ...(raw && typeof raw === "object" ? raw : {}),
        };
      }
    } catch (err) {
      console.error("[agy-market] Failed reading settings.json:", err.message);
    }
  }

  async _loadFavorites() {
    try {
      if (existsSync(this.favoritesPath)) {
        const raw = JSON.parse(await fs.readFile(this.favoritesPath, "utf8"));
        if (Array.isArray(raw)) {
          this._favorites = new Set(raw.filter((x) => typeof x === "string"));
        }
      }
    } catch (err) {
      console.error("[agy-market] Failed reading favorites.json:", err.message);
    }
  }

  async _loadCache() {
    try {
      if (existsSync(this.cachePath)) {
        const raw = JSON.parse(await fs.readFile(this.cachePath, "utf8"));
        const now = Date.now();
        if (raw && typeof raw === "object") {
          for (const [k, entry] of Object.entries(raw)) {
            if (entry && entry.expiresAt > now) {
              this._memoryCache.set(k, entry);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  getSettings() {
    return { ...this._settings };
  }

  getPublicSettings() {
    const token = this._settings.githubToken || process.env.GITHUB_TOKEN || "";
    return {
      hasGithubToken: Boolean(token.trim()),
      githubTokenPreview: token.trim()
        ? `${token.trim().slice(0, 4)}••••${token.trim().slice(-4)}`
        : "",
      gitMirrorPrefix: this._settings.gitMirrorPrefix || "",
      defaultScope: this._settings.defaultScope || "global",
      autoInstallDeps: this._settings.autoInstallDeps !== false,
    };
  }

  getEffectiveGithubToken() {
    return (this._settings.githubToken || process.env.GITHUB_TOKEN || "").trim();
  }

  async updateSettings(patch = {}) {
    const next = { ...this._settings };
    if (typeof patch.githubToken === "string") {
      // Empty string clears token; "__KEEP__" preserves existing token
      if (patch.githubToken !== "__KEEP__") {
        next.githubToken = patch.githubToken.trim();
      }
    }
    if (typeof patch.gitMirrorPrefix === "string") {
      next.gitMirrorPrefix = patch.gitMirrorPrefix.trim().replace(/\/+$/, "");
    }
    if (patch.defaultScope === "global" || patch.defaultScope === "workspace") {
      next.defaultScope = patch.defaultScope;
    }
    if (typeof patch.autoInstallDeps === "boolean") {
      next.autoInstallDeps = patch.autoInstallDeps;
    }
    this._settings = next;
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.writeFile(this.settingsPath, JSON.stringify(next, null, 2), "utf8");
    return this.getPublicSettings();
  }

  getFavorites() {
    return [...this._favorites];
  }

  async toggleFavorite(repoId) {
    if (!repoId || typeof repoId !== "string") return this.getFavorites();
    if (this._favorites.has(repoId)) {
      this._favorites.delete(repoId);
    } else {
      this._favorites.add(repoId);
    }
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.writeFile(this.favoritesPath, JSON.stringify([...this._favorites], null, 2), "utf8");
    return this.getFavorites();
  }

  updateRateLimit(info) {
    this._rateLimit = { ...this._rateLimit, ...info };
  }

  getRateLimit() {
    return {
      ...this._rateLimit,
      authenticated: Boolean(this.getEffectiveGithubToken()),
    };
  }

  getCached(key) {
    const entry = this._memoryCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this._memoryCache.delete(key);
      return null;
    }
    return entry.value;
  }

  async setCached(key, value, ttlMs = 5 * 60 * 1000) {
    // Keep memory cache bounded
    if (this._memoryCache.size > 150) {
      const oldestKey = this._memoryCache.keys().next().value;
      if (oldestKey) this._memoryCache.delete(oldestKey);
    }
    this._memoryCache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
    // Persist lightweight cache entries asynchronously (best-effort)
    try {
      const serializable = {};
      let totalChars = 0;
      for (const [k, v] of this._memoryCache.entries()) {
        const str = JSON.stringify(v);
        if (totalChars + str.length > 1_500_000) break;
        serializable[k] = v;
        totalChars += str.length;
      }
      await fs.writeFile(this.cachePath, JSON.stringify(serializable), "utf8");
    } catch {
      // Best-effort cache write
    }
  }

  async clearCache() {
    this._memoryCache.clear();
    try {
      if (existsSync(this.cachePath)) await fs.unlink(this.cachePath);
    } catch {
      // Ignore
    }
  }
}
