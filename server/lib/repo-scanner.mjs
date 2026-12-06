/**
 * Multi-Layout Repository Scanner & Security Auditor for Google Antigravity.
 *
 * Inspects ANY GitHub repository's recursive Git tree and identifies all installable
 * Antigravity plugins, cross-platform plugins (Claude Code / Gemini CLI / Cursor / Codex),
 * MCP servers, UI Sidecars, and standalone or vault SKILL.md packages.
 */

const HIGH_RISK_PATTERNS = [
  { re: /curl\s+[^\n|]+\|\s*(?:ba)?sh/i, label: "检测到远程脚本管道执行 (curl | sh)" },
  { re: /wget\s+[^\n|]+\|\s*(?:ba)?sh/i, label: "检测到远程脚本管道执行 (wget | sh)" },
  { re: /Invoke-Expression|iex\s+\(/i, label: "检测到 PowerShell 动态代码执行 (Invoke-Expression)" },
  { re: /eval\s*\(\s*atob\s*\(/i, label: "检测到 Base64 混淆代码执行 (eval/atob)" },
];

/**
 * Lightweight YAML frontmatter parser for SKILL.md & agent markdown files.
 */
export function parseFrontmatter(markdown = "") {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { attributes: {}, body: normalized };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { attributes: {}, body: normalized };
  }
  const rawYaml = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, "");
  const attributes = {};

  const lines = rawYaml.split("\n");
  let currentKey = null;
  let multilineBuffer = [];

  const flushMultiline = () => {
    if (currentKey) {
      attributes[currentKey] = multilineBuffer.join(" ").trim();
      currentKey = null;
      multilineBuffer = [];
    }
  };

  for (const line of lines) {
    if (currentKey) {
      if (/^\s+\S/.test(line)) {
        multilineBuffer.push(line.trim());
        continue;
      } else {
        flushMultiline();
      }
    }
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, key, rawVal] = m;
    const val = rawVal.trim();
    if (val === ">" || val === ">-" || val === "|" || val === "|-") {
      currentKey = key;
      multilineBuffer = [];
    } else {
      attributes[key] = val.replace(/^["']|["']$/g, "");
    }
  }
  flushMultiline();

  return { attributes, body };
}

/**
 * Parses JSONC (JSON with comments & trailing commas, as supported by Antigravity plugin.json).
 */
export function parseJsonLenient(text = "") {
  try {
    return JSON.parse(text);
  } catch {
    // Strip // and /* */ comments outside strings + trailing commas
    const stripped = text
      .replace(/^\uFEFF/, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:\\])\/\/.*$/gm, "$1")
      .replace(/,\s*([}\]])/g, "$1");
    return JSON.parse(stripped);
  }
}

export function sanitizeSlug(input = "") {
  return (
    String(input)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "extension"
  );
}

/**
 * Inspects a GitHub repository and returns structured suites (plugins + skills),
 * layout classification, component counts, and security risk summary.
 */
export async function inspectGitHubRepository({
  github,
  repoInput,
  forceRefresh = false,
}) {
  const parsed = typeof repoInput === "string"
    ? { ...(await import("./github-client.mjs")).parseGitHubInput(repoInput) }
    : repoInput;

  const repoMeta = await github.getRepo(parsed.owner, parsed.repo, { forceRefresh });
  const branch = parsed.ref || repoMeta.default_branch || "main";
  const treeResp = await github.getRepoTree(parsed.owner, parsed.repo, branch, { forceRefresh });
  const treeSha = treeResp.sha || branch;

  const blobs = (treeResp.tree || []).filter((n) => n.type === "blob");
  const blobByPath = new Map(blobs.map((b) => [b.path, b]));

  // 1. Discover all SKILL.md locations across the repo
  const skillPaths = [];
  for (const b of blobs) {
    if (b.path === "SKILL.md" || b.path.endsWith("/SKILL.md")) {
      // Skip hidden test fixtures or node_modules
      if (b.path.includes("node_modules/") || b.path.startsWith(".git/")) continue;
      const folder = b.path === "SKILL.md" ? "" : b.path.slice(0, -"/SKILL.md".length);
      const skillSlug = folder ? sanitizeSlug(folder.split("/").pop()) : sanitizeSlug(parsed.repo);
      skillPaths.push({
        skillFile: b.path,
        subpath: folder,
        slug: skillSlug,
        sha: b.sha,
        size: b.size || 0,
      });
    }
  }

  // 2. Detect root plugin manifests across Antigravity / Claude Code / Gemini CLI / Cursor
  const rootManifestCandidates = [
    { path: "plugin.json", layout: "antigravity-native", label: "原生反重力插件 (plugin.json)" },
    { path: ".antigravity-plugin/plugin.json", layout: "antigravity-native", label: "原生反重力插件 (.antigravity-plugin)" },
    { path: ".gemini-plugin/plugin.json", layout: "gemini-plugin", label: "Gemini 插件 (.gemini-plugin)" },
    { path: ".claude-plugin/plugin.json", layout: "claude-plugin", label: "Claude Code 插件 (自动适配反重力)" },
    { path: "gemini-extension.json", layout: "gemini-extension", label: "Gemini CLI 扩展 (自动适配反重力)" },
    { path: ".cursor-plugin/plugin.json", layout: "cursor-plugin", label: "Cursor 插件 (自动适配反重力)" },
  ];

  let rootManifestInfo = null;
  let rootManifestJson = null;
  for (const cand of rootManifestCandidates) {
    if (blobByPath.has(cand.path)) {
      rootManifestInfo = cand;
      try {
        const raw = await github.getFileText(parsed.owner, parsed.repo, cand.path, branch);
        rootManifestJson = parseJsonLenient(raw);
      } catch {
        rootManifestJson = {};
      }
      break;
    }
  }

  // 3. Detect multi-plugin monorepos (e.g. anthropics/claude-plugins-official, plugins/*/plugin.json, .claude-plugin/marketplace.json)
  const subPluginMap = new Map();

  // Check marketplace.json if present
  for (const mpPath of [".claude-plugin/marketplace.json", "marketplace.json"]) {
    if (blobByPath.has(mpPath)) {
      try {
        const mpRaw = await github.getFileText(parsed.owner, parsed.repo, mpPath, branch);
        const mpJson = parseJsonLenient(mpRaw);
        const mpList = Array.isArray(mpJson?.plugins) ? mpJson.plugins : [];
        for (const item of mpList) {
          const sourcePath = typeof item?.source === "string"
            ? item.source.replace(/^\.\/+|^\/+|\/+$/g, "")
            : "";
          // Only include in-repo relative paths (skip external URL pointers that don't live in this tree)
          if (sourcePath && !sourcePath.startsWith("http") && !sourcePath.includes("..")) {
            const existsInTree = blobs.some((b) => b.path.startsWith(sourcePath + "/"));
            if (existsInTree) {
              const slug = sanitizeSlug(item.name || sourcePath.split("/").pop());
              subPluginMap.set(sourcePath, {
                slug,
                name: item.name || slug,
                description: item.description || "",
                subpath: sourcePath,
                category: item.category || "",
                layout: "sub-plugin",
              });
            }
          }
        }
      } catch {
        // ignore invalid marketplace.json
      }
    }
  }

  // Also scan direct sub-plugin manifests: plugins/<name>/plugin.json or plugins/<name>/.claude-plugin/plugin.json
  for (const b of blobs) {
    const m = /^((?:plugins|packages|extensions|external_plugins)\/[^/]+)\/(?:plugin\.json|\.claude-plugin\/plugin\.json|gemini-extension\.json)$/.exec(
      b.path
    );
    if (m) {
      const subpath = m[1];
      if (!subPluginMap.has(subpath)) {
        const slug = sanitizeSlug(subpath.split("/").pop());
        subPluginMap.set(subpath, {
          slug,
          name: slug,
          description: `位于 ${subpath} 的子插件套件`,
          subpath,
          category: "",
          layout: b.path.includes(".claude-plugin") ? "claude-sub-plugin" : "antigravity-sub-plugin",
        });
      }
    }
  }

  // 4. Component surface detection across repo
  const hasMcp = blobByPath.has("mcp_config.json") || blobByPath.has(".mcp.json");
  const hasHooks = blobByPath.has("hooks.json") || blobByPath.has("hooks/hooks.json");
  const sidecarPaths = blobs
    .filter((b) => /(?:^|\/)sidecars\/[^/]+\/sidecar\.json$/.test(b.path))
    .map((b) => b.path);
  const rulePaths = blobs
    .filter((b) => /^(?:rules\/.*\.md|AGENTS\.md|GEMINI\.md|\.agents\/rules\/.*\.md)$/.test(b.path))
    .map((b) => b.path);
  const agentPaths = blobs
    .filter((b) => /^(?:agents\/.*\.md|\.claude\/agents\/.*\.md)$/.test(b.path))
    .map((b) => b.path);
  const scriptPaths = blobs
    .filter((b) => /\.(?:sh|ps1|bat|cmd)$/i.test(b.path))
    .map((b) => b.path);

  // 5. Eagerly enrich up to the first 10 skills with YAML frontmatter descriptions
  // (keeps inspection super fast ~1s even on 300-skill vaults!)
  const skillsPreviewLimit = github.store.getEffectiveGithubToken() ? 10 : 4;
  const enrichedSkills = await Promise.all(
    skillPaths.map(async (sk, idx) => {
      // Prioritize matching subpath if user pasted a deep skill link
      const isFocused = parsed.subpath && sk.subpath === parsed.subpath;
      if (idx < skillsPreviewLimit || isFocused) {
        try {
          const md = await github.getFileText(parsed.owner, parsed.repo, sk.skillFile, branch);
          const { attributes } = parseFrontmatter(md);
          return {
            ...sk,
            name: attributes.name || sk.slug,
            description: attributes.description || `来自 ${sk.subpath || parsed.repo} 的 Agent 技能`,
          };
        } catch {
          // fallback below
        }
      }
      return {
        ...sk,
        name: sk.slug,
        description: sk.subpath ? `路径: ${sk.subpath}/SKILL.md` : "根目录 SKILL.md 技能",
      };
    })
  );

  // 6. Security Risk Pre-Audit
  const findings = [];
  let riskTier = "green"; // green | blue | yellow | red

  if (hasMcp || sidecarPaths.length > 0) {
    riskTier = "blue";
    if (hasMcp) findings.push("包含本地或远程 MCP 服务配置 (mcp_config.json / .mcp.json)");
    if (sidecarPaths.length > 0) findings.push(`包含 ${sidecarPaths.length} 个后台 Sidecar 服务面板`);
  }
  if (hasHooks || scriptPaths.length > 0) {
    riskTier = "yellow";
    if (hasHooks) findings.push("包含生命周期钩子 (hooks.json)，会在 Agent 事件触发时执行命令");
    if (scriptPaths.length > 0) findings.push(`包含 ${scriptPaths.length} 个脚本文件 (${scriptPaths.slice(0, 3).join(", ")})`);
  }

  // Inspect hooks.json / mcp_config.json for high-risk shell patterns if present
  for (const sensitiveFile of ["hooks.json", "hooks/hooks.json", "mcp_config.json", ".mcp.json"]) {
    if (blobByPath.has(sensitiveFile)) {
      try {
        const raw = await github.getFileText(parsed.owner, parsed.repo, sensitiveFile, branch);
        for (const rule of HIGH_RISK_PATTERNS) {
          if (rule.re.test(raw)) {
            riskTier = "red";
            findings.push(`⚠️ [${sensitiveFile}] ${rule.label}`);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  if (findings.length === 0) {
    findings.push("纯 Markdown 技能 / 提示词规则仓库，无后台进程与生命周期脚本。");
  }

  // 7. Determine primary layout & recommended one-click install action
  let layoutSummary = "通用 GitHub 仓库";
  let recommendedAction = "plugin"; // "plugin" | "skill" | "choose-subitem"

  if (rootManifestInfo) {
    layoutSummary = rootManifestInfo.label;
    recommendedAction = "plugin";
  } else if (subPluginMap.size > 0) {
    layoutSummary = `多套件插件源 (${subPluginMap.size} 个子插件)`;
    recommendedAction = "choose-subitem";
  } else if (enrichedSkills.length === 1 && enrichedSkills[0].subpath === "") {
    layoutSummary = "独立单技能仓库 (Root SKILL.md)";
    recommendedAction = "skill";
  } else if (enrichedSkills.length > 0) {
    layoutSummary = `多技能集合仓库 (${enrichedSkills.length} 个 SKILL.md)`;
    recommendedAction = enrichedSkills.length === 1 ? "skill" : "choose-subitem";
  } else if (hasMcp) {
    layoutSummary = "MCP 服务仓库 (自动封装为反重力插件)";
    recommendedAction = "plugin";
  }

  // Fetch README (passing known blob paths so non-existent README variants cost 0 requests)
  const readme = await github.getReadme(
    parsed.owner,
    parsed.repo,
    branch,
    parsed.subpath,
    new Set(blobByPath.keys())
  );

  const subPlugins = [...subPluginMap.values()];

  return {
    repo: {
      id: repoMeta.full_name,
      owner: parsed.owner,
      repo: parsed.repo,
      fullName: repoMeta.full_name,
      displayName:
        rootManifestJson?.displayName ||
        rootManifestJson?.name ||
        repoMeta.name,
      description:
        rootManifestJson?.description ||
        repoMeta.description ||
        "暂无描述",
      stars: repoMeta.stargazers_count || 0,
      forks: repoMeta.forks_count || 0,
      updatedAt: repoMeta.pushed_at || repoMeta.updated_at || "",
      defaultBranch: branch,
      commitSha: treeSha,
      license: repoMeta.license?.spdx_id || "",
      htmlUrl: repoMeta.html_url || `https://github.com/${repoMeta.full_name}`,
      avatarUrl: repoMeta.owner?.avatar_url || "",
      totalFiles: blobs.length,
      treeTruncated: Boolean(treeResp.truncated),
    },
    focusedSubpath: parsed.subpath || "",
    layout: {
      type: rootManifestInfo?.layout || (subPlugins.length ? "multi-plugin" : enrichedSkills.length ? "skills-repo" : "generic"),
      summary: layoutSummary,
      recommendedAction,
      isInstallable: Boolean(rootManifestInfo || subPlugins.length > 0 || enrichedSkills.length > 0 || hasMcp || rulePaths.length > 0),
    },
    components: {
      skillsCount: enrichedSkills.length,
      subPluginsCount: subPlugins.length,
      hasMcp,
      hasHooks,
      sidecarsCount: sidecarPaths.length,
      rulesCount: rulePaths.length,
      agentsCount: agentPaths.length,
    },
    security: {
      riskTier,
      findings,
    },
    skills: enrichedSkills,
    subPlugins,
    readme,
    rateLimit: github.store.getRateLimit(),
  };
}
