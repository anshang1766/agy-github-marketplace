/**
 * Smart Bilingual CJK Tokenizer & Synonym Query Expander (`search-expander.mjs`).
 *
 * Solves two fundamental search problems for Chinese Antigravity users:
 * 1. Chinese queries have no spaces (e.g. "开机动画", "反重力配额监控") — naive whitespace splitting
 *    treats the entire phrase as one rigid substring and misses "启动动画" or "开屏特效".
 * 2. Many GitHub repositories use English terms (`splash`, `boot animation`, `theme`, `quota`,
 *    `statusline`, `cleaner`) while users search in colloquial Chinese (or vice versa).
 */

const STOP_WORDS = new Set([
  "的",
  "了",
  "和",
  "与",
  "或",
  "及",
  "在",
  "用",
  "给",
  "找",
  "一个",
  "一款",
  "反重力",
  "antigravity",
  "google",
  "agy",
]);

/**
 * Bidirectional concept groups: if ANY trigger term appears in the user's query,
 * the concept expands to match ANY synonym in `terms` locally, and uses `ghKeywords`
 * to construct parallel English + Chinese GitHub search queries!
 */
const CONCEPT_GROUPS = [
  {
    triggers: ["开机动画", "启动动画", "开屏动画", "欢迎动画", "开机画面", "启动画面", "开屏", "开机", "splash"],
    terms: ["开机", "启动动画", "启动画面", "开屏", "欢迎动画", "splash", "boot animation", "startup animation", "boot", "intro"],
    ghKeywords: ["splash", "boot animation", "开机动画", "启动动画"],
  },
  {
    triggers: ["动画", "动效", "粒子", "特效", "animation", "particle"],
    terms: ["动画", "动效", "粒子", "特效", "animation", "motion", "particle", "canvas", "webgl"],
    ghKeywords: ["animation", "splash"],
  },
  {
    triggers: ["壁纸", "背景", "毛玻璃", "亚克力", "透明", "background", "wallpaper"],
    terms: ["壁纸", "背景", "毛玻璃", "亚克力", "透明", "background", "wallpaper", "acrylic", "mica", "glass"],
    ghKeywords: ["background", "wallpaper", "theme"],
  },
  {
    triggers: ["主题", "皮肤", "美化", "外观", "配色", "暗黑", "theme", "skin", "beautify"],
    terms: ["主题", "皮肤", "美化", "外观", "配色", "theme", "skin", "beautify", "custom-theme", "css"],
    ghKeywords: ["theme", "beautify"],
  },
  {
    triggers: ["汉化", "中文", "语言包", "本地化", "chinese", "zh-cn", "zhcn", "i18n", "langpack"],
    terms: ["汉化", "中文", "语言包", "简体", "chinese", "zh-cn", "zhcn", "i18n", "langpack", "localization"],
    ghKeywords: ["chinese", "汉化", "langpack"],
  },
  {
    triggers: ["桌宠", "挂件", "宠物", "猫娘", "看板娘", "搭子", "哈基米", "pet", "neko", "mascot"],
    terms: ["桌宠", "挂件", "宠物", "猫娘", "看板娘", "搭子", "哈基米", "pet", "neko", "mascot", "companion", "observer", "hakimi"],
    ghKeywords: ["pet", "observer", "neko"],
  },
  {
    triggers: ["配额", "额度", "余量", "用量", "限额", "限流", "quota", "usage"],
    terms: ["配额", "额度", "余量", "用量", "quota", "usage", "limit", "pulse", "token"],
    ghKeywords: ["quota", "usage monitor"],
  },
  {
    triggers: ["监控", "看板", "仪表盘", "状态栏", "观察", "monitor", "dashboard", "statusline", "cockpit"],
    terms: ["监控", "看板", "仪表盘", "状态栏", "观察", "monitor", "watcher", "dashboard", "statusline", "powerline", "cockpit", "observer"],
    ghKeywords: ["monitor", "dashboard", "statusline"],
  },
  {
    triggers: ["上下文", "记忆", "压缩", "轨迹", "context", "memory"],
    terms: ["上下文", "记忆", "压缩", "轨迹", "context", "memory", "compact", "trajectory"],
    ghKeywords: ["context", "memory"],
  },
  {
    triggers: ["反代", "路由", "桥接", "多账号", "切号", "号池", "中转", "router", "bridge", "proxy", "swap"],
    terms: ["反代", "路由", "桥接", "多账号", "切号", "中转", "router", "bridge", "proxy", "swap", "byom", "auth"],
    ghKeywords: ["bridge", "router", "swap"],
  },
  {
    triggers: ["清理", "垃圾", "缓存", "瘦身", "卸载残留", "cleaner", "clean"],
    terms: ["清理", "缓存", "瘦身", "cleaner", "clean", "purge", "reset"],
    ghKeywords: ["cleaner", "clean"],
  },
  {
    triggers: ["手机", "移动", "安卓", "远程", "通知", "提醒", "mobile", "android", "telegram", "notifier"],
    terms: ["手机", "移动", "安卓", "远程", "通知", "提醒", "mobile", "android", "remote", "telegram", "notifier", "webhook"],
    ghKeywords: ["mobile", "notifier", "remote"],
  },
  {
    triggers: ["自动确认", "审批", "挂机", "免确认", "权限", "yolo", "autopilot", "approve"],
    terms: ["自动确认", "审批", "挂机", "权限", "approve", "autopilot", "auto-accept", "yolo", "permission"],
    ghKeywords: ["approve", "autopilot"],
  },
  {
    triggers: ["视频", "剪辑", "字幕", "录屏", "video", "remotion", "ffmpeg"],
    terms: ["视频", "剪辑", "字幕", "动图", "video", "remotion", "ffmpeg", "caption", "subtitle", "gif"],
    ghKeywords: ["video", "remotion"],
  },
  {
    triggers: ["文档", "表格", "幻灯片", "办公", "报告", "论文", "pdf", "docx", "xlsx", "pptx", "word", "excel"],
    terms: ["文档", "表格", "幻灯片", "报告", "论文", "pdf", "docx", "xlsx", "pptx", "word", "excel", "markdown", "latex"],
    ghKeywords: ["pdf", "docx", "office"],
  },
  {
    triggers: ["浏览器", "网页", "爬虫", "抓取", "自动化测试", "browser", "playwright", "puppeteer"],
    terms: ["浏览器", "网页", "爬虫", "抓取", "browser", "playwright", "puppeteer", "scrape", "computer-use"],
    ghKeywords: ["browser", "playwright"],
  },
];

/**
 * Splits continuous Chinese/mixed text into meaningful sub-tokens when no spaces are present.
 */
export function segmentMixedQuery(rawQuery = "") {
  const cleaned = String(rawQuery || "")
    .trim()
    .toLowerCase();
  if (!cleaned) return [];

  // 1. Extract ASCII words/identifiers (`[a-z0-9_./-]+`) and CJK chunks (`[\u4e00-\u9fa5]+`)
  const parts = cleaned.match(/[a-z0-9_./-]+|[\u4e00-\u9fa5]+/g) || [];
  const tokens = [];

  for (const part of parts) {
    if (STOP_WORDS.has(part)) continue;
    if (/^[a-z0-9_./-]+$/.test(part)) {
      tokens.push(part);
      continue;
    }

    // CJK chunk: strip leading/trailing "反重力" if combined (e.g. "反重力开机动画" -> "开机动画")
    const stripped = part.replace(/^反重力|反重力$/g, "").trim() || part;
    if (stripped.length <= 2) {
      tokens.push(stripped);
      continue;
    }

    // Greedy dictionary match against known CJK triggers first, then 2-char sliding bigrams
    let remaining = stripped;
    const allKnownZh = [];
    for (const cg of CONCEPT_GROUPS) {
      for (const tr of cg.triggers) {
        if (/^[\u4e00-\u9fa5]{2,}$/.test(tr)) allKnownZh.push(tr);
      }
    }
    allKnownZh.sort((a, b) => b.length - a.length);

    let matchedAny = false;
    for (const kw of allKnownZh) {
      if (kw.length < stripped.length && remaining.includes(kw)) {
        tokens.push(kw);
        remaining = remaining.replace(kw, " ");
        matchedAny = true;
      }
    }

    const leftovers = remaining.split(/\s+/).filter(Boolean);
    if (matchedAny) {
      for (const lf of leftovers) {
        if (lf.length >= 2 && !STOP_WORDS.has(lf)) tokens.push(lf);
      }
    } else {
      // Fallback: 2-character overlapping bigrams (e.g. "开机动画" -> "开机", "动画")
      if (stripped.length === 4) {
        tokens.push(stripped.slice(0, 2), stripped.slice(2, 4));
      } else {
        tokens.push(stripped);
        for (let i = 0; i < stripped.length - 1; i += 2) {
          tokens.push(stripped.slice(i, i + 2));
        }
      }
    }
  }

  return [...new Set(tokens.filter((t) => t && !STOP_WORDS.has(t)))];
}

/**
 * Builds structured concept matchers for local catalog scoring + expanded GitHub search queries.
 */
export function expandSearchIntent(rawQuery = "") {
  const raw = String(rawQuery || "").trim().toLowerCase();
  if (!raw) {
    return {
      raw: "",
      conceptGroups: [],
       githubQueries: [],
    };
  }

  const baseTokens = segmentMixedQuery(raw);
  const matchedConcepts = [];
  const coveredTokens = new Set();

  // Match full query and segmented tokens against CONCEPT_GROUPS
  for (const cg of CONCEPT_GROUPS) {
    const hit = cg.triggers.some(
      (tr) => raw.includes(tr.toLowerCase()) || baseTokens.includes(tr.toLowerCase())
    );
    if (hit) {
      matchedConcepts.push({
        synonyms: cg.terms.map((t) => t.toLowerCase()),
        ghKeywords: cg.ghKeywords,
      });
      for (const tok of baseTokens) {
        if (cg.triggers.some((tr) => tr.includes(tok) || tok.includes(tr)) || cg.terms.includes(tok)) {
          coveredTokens.add(tok);
        }
      }
    }
  }

  // Any remaining tokens not covered by a concept group become standalone required/scored concepts
  for (const tok of baseTokens) {
    if (!coveredTokens.has(tok)) {
      matchedConcepts.push({
        synonyms: [tok],
        ghKeywords: [tok],
      });
    }
  }

  // Build 1..3 clean Blackbird-compatible GitHub search queries (NO broken unquoted OR clauses!)
  const ghQueries = [];
  const cleanRawNoAgy = raw.replace(/\b(?:google\s+)?antigravity\b|反重力/gi, "").trim();

  if (cleanRawNoAgy) {
    // 1. Original user term paired with antigravity (catches Chinese & exact-name repos)
    ghQueries.push(`antigravity ${cleanRawNoAgy}`);
  } else {
    ghQueries.push("antigravity plugin");
  }

  // 2. English synonym expansion paired with antigravity (e.g. "开机动画" -> "antigravity splash", "antigravity boot animation")
  for (const mc of matchedConcepts) {
    for (const gk of mc.ghKeywords.slice(0, 2)) {
      const qStr = `antigravity ${gk}`;
      if (!ghQueries.includes(qStr)) {
        ghQueries.push(qStr);
      }
    }
  }

  // 3. Also include raw query + AI if Chinese (catches general AI desktop tools like `wynneceles/ai-boot-animations`!)
  if (/[\u4e00-\u9fa5]/.test(cleanRawNoAgy) && cleanRawNoAgy.length >= 2) {
    ghQueries.push(`${cleanRawNoAgy} AI`);
  }

  return {
    raw,
    baseTokens,
    conceptGroups: matchedConcepts,
    githubQueries: ghQueries.slice(0, 4),
  };
}

/**
 * Scores a catalog item against an expanded search intent.
 * Returns 0 if irrelevant, or a positive relevance score.
 */
export function scoreCatalogItemMatch(item, intent) {
  if (!intent || !intent.raw) return 1;

  const titleHay = `${item.displayName || ""} ${item.slug || ""} ${item.repoId || ""}`.toLowerCase();
  const fullHay = `${titleHay} ${item.subpath || ""} ${item.description || ""} ${
    item.descriptionEn || ""
  } ${(item.tags || []).join(" ")}`.toLowerCase();

  let score = 0;

  // Exact full phrase match gets huge priority boost
  if (titleHay.includes(intent.raw)) {
    score += 160;
  } else if (fullHay.includes(intent.raw)) {
    score += 95;
  }

  const groups = intent.conceptGroups;
  if (groups.length === 0) {
    return score;
  }

  let matchedGroupCount = 0;
  for (const grp of groups) {
    let groupHitTitle = false;
    let groupHitBody = false;
    for (const syn of grp.synonyms) {
      if (titleHay.includes(syn)) {
        groupHitTitle = true;
        groupHitBody = true;
        break;
      }
      if (fullHay.includes(syn)) {
        groupHitBody = true;
      }
    }
    if (groupHitTitle) {
      matchedGroupCount++;
      score += 55;
    } else if (groupHitBody) {
      matchedGroupCount++;
      score += 32;
    }
  }

  // Require ALL concept groups when <= 2 groups, or at least ceil(70%) when >= 3 groups,
  // EXCEPT when the primary specific concept (like "splash" / "boot animation") strongly hits title!
  const minRequired = groups.length <= 2 ? groups.length : Math.ceil(groups.length * 0.66);
  if (matchedGroupCount < minRequired && score < 90) {
    return 0;
  }

  return score;
}
