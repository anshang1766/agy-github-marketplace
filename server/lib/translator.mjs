/**
 * Automatic English -> Simplified Chinese Description Translator (`DescriptionTranslator`).
 *
 * Used for dynamic items coming from:
 * - Live GitHub Search (`mp_search_github`)
 * - Repository Deep Inspector (`mp_inspect_repo` — repo description & uncached SKILL.md descriptions)
 * - Newly discovered plugins from Live Cloud Registry Sync (`mp_sync_registry`)
 *
 * Combines:
 * 1. Persistent disk cache (`translations-cache.json`) so every text is translated at most once.
 * 2. Online neural translation via `api.mymemory.translated.net` (tested reachable & fast in China network).
 * 3. Offline domain-glossary phrase translator fallback if offline or rate-limited.
 */

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const HAS_CJK_RE = /[\u4e00-\u9fa5]/;

const PHRASE_GLOSSARY = [
  [/\bUse this skill when(?:ever)?\s+(?:the user wants to|you need to|working with|asked to)?\s*/gi, "适用于："],
  [/\bA skill (?:for|that helps)\s+/gi, "用于"],
  [/\bAn? (?:MCP server|Model Context Protocol server) (?:for|that)\s+/gi, "MCP 工具服务：用于"],
  [/\bGoogle Antigravity\b/gi, "反重力 (Antigravity)"],
  [/\bplugin\b/gi, "插件"],
  [/\bskills?\b/gi, "技能"],
  [/\bworkflow(?:s)?\b/gi, "工作流"],
  [/\bcontext window\b/gi, "上下文窗口"],
  [/\bquota monitor(?:ing)?\b/gi, "配额监控"],
  [/\btoken usage\b/gi, "Token 用量"],
  [/\bdashboard\b/gi, "数据看板"],
  [/\bstatus\s*bar|statusline\b/gi, "状态栏"],
  [/\bsidebar\b/gi, "侧边栏"],
  [/\bcode review\b/gi, "代码审查"],
  [/\bsecurity audit(?:ing)?\b/gi, "安全审计"],
  [/\btest-driven development\b/gi, "测试驱动开发 (TDD)"],
  [/\bbrowser automation\b/gi, "浏览器自动化"],
  [/\bdatabase\b/gi, "数据库"],
  [/\bauthentication\b/gi, "身份认证"],
  [/\bdeployment|deploy\b/gi, "部署"],
  [/\bperformance optimization\b/gi, "性能优化"],
  [/\bdocumentation\b/gi, "技术文档"],
];

export function hasChinese(text = "") {
  return HAS_CJK_RE.test(text);
}

function offlineFallbackSummary(enText = "") {
  if (!enText || hasChinese(enText)) return enText;
  let out = enText.trim();
  for (const [re, zh] of PHRASE_GLOSSARY) {
    out = out.replace(re, zh);
  }
  return hasChinese(out) ? out : `[扩展功能] ${enText}`;
}

export class DescriptionTranslator {
  constructor({ dataDir }) {
    this.cachePath = path.join(dataDir, "translations-cache.json");
    this._cache = new Map();
    this._dirty = false;
    this._saveTimer = null;
  }

  async init() {
    try {
      if (existsSync(this.cachePath)) {
        const raw = JSON.parse(await fs.readFile(this.cachePath, "utf8"));
        if (raw && typeof raw === "object") {
          for (const [k, v] of Object.entries(raw)) {
            if (typeof v === "string" && v) this._cache.set(k, v);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  _scheduleSave() {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(async () => {
      this._saveTimer = null;
      if (!this._dirty) return;
      this._dirty = false;
      try {
        const obj = {};
        // Keep last 3,000 translations
        const entries = [...this._cache.entries()].slice(-3000);
        for (const [k, v] of entries) obj[k] = v;
        await fs.mkdir(path.dirname(this.cachePath), { recursive: true });
        await fs.writeFile(this.cachePath, JSON.stringify(obj), "utf8");
      } catch {
        // best effort
      }
    }, 1500);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  async translateOne(text = "") {
    const clean = String(text || "").trim();
    if (!clean || hasChinese(clean)) return clean;

    const key = clean.slice(0, 260);
    if (this._cache.has(key)) {
      return this._cache.get(key);
    }

    try {
      const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
        key
      )}&langpair=en|zh-CN`;
      const res = await fetch(url, { signal: AbortSignal.timeout(4500) });
      if (res.ok) {
        const data = await res.json();
        const translated = (data?.responseData?.translatedText || "").trim();
        if (
          translated &&
          hasChinese(translated) &&
          !translated.toUpperCase().includes("MYMEMORY WARNING")
        ) {
          this._cache.set(key, translated);
          this._scheduleSave();
          return translated;
        }
      }
    } catch {
      // fall through to offline glossary fallback
    }

    return offlineFallbackSummary(clean);
  }

  /**
   * Translates an array of items' `description` field in bounded parallel batches.
   */
  async translateItems(items = [], { maxOnline = 16, concurrency = 5 } = {}) {
    let onlineCount = 0;
    let idx = 0;

    async function worker(self) {
      while (idx < items.length) {
        const current = items[idx++];
        if (!current || !current.description || hasChinese(current.description)) continue;
        const key = current.description.trim().slice(0, 260);
        if (self._cache.has(key)) {
          current.descriptionEn = current.description;
          current.description = self._cache.get(key);
          continue;
        }
        if (onlineCount < maxOnline) {
          onlineCount++;
          const zh = await self.translateOne(current.description);
          current.descriptionEn = current.description;
          current.description = zh;
        } else {
          current.descriptionEn = current.description;
          current.description = offlineFallbackSummary(current.description);
        }
      }
    }

    const workers = Array.from(
      { length: Math.min(concurrency, items.length) },
      () => worker(this)
    );
    await Promise.all(workers);
    return items;
  }
}
