/**
 * GitHub Actions Automated Community Submission Validator & Publisher.
 *
 * Security invariants:
 * - NEVER clones or executes any code from the submitted repository.
 * - Reads all GitHub event inputs strictly from environment variables (zero shell interpolation).
 * - Inspects repository metadata, tree, and script blobs statically via GitHub REST API.
 * - Automatically rejects high-risk (`red`) scripts or non-extension repositories, commenting the
 *   exact reason on the Issue; automatically merges verified (`green` / `blue` / `yellow`) entries
 *   into `server/data/community-submissions.json` and `docs/community-submissions.json`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

const TOKEN = process.env.GITHUB_TOKEN || "";
const HOST_REPO = process.env.GITHUB_REPOSITORY || "anshang1766/agy-github-marketplace";
const ISSUE_NUMBER = String(process.env.ISSUE_NUMBER || "").trim();
const ISSUE_TITLE = String(process.env.ISSUE_TITLE || "");
const ISSUE_BODY = String(process.env.ISSUE_BODY || "");
const ISSUE_AUTHOR = String(process.env.ISSUE_AUTHOR || "contributor");

const HIGH_RISK_PATTERNS = [
  { re: /curl\s+[^\n|]+\|\s*(?:ba)?sh/i, label: "远程脚本管道执行 (curl | sh)" },
  { re: /wget\s+[^\n|]+\|\s*(?:ba)?sh/i, label: "远程脚本管道执行 (wget | sh)" },
  { re: /Invoke-Expression|\biex\s*\(/i, label: "PowerShell 动态执行 (Invoke-Expression)" },
  { re: /powershell[^\n]*\s-(?:enc|encodedcommand)\s+[A-Za-z0-9+/=]{24,}/i, label: "PowerShell Base64 编码执行" },
  { re: /eval\s*\(\s*atob\s*\(/i, label: "Base64 混淆脚本执行 (eval/atob)" },
];

const VALID_CATEGORIES = new Set([
  "ui-monitor",
  "workflow-dev",
  "frontend-ui",
  "backend-cloud",
  "ai-data",
  "mcp-connectors",
  "security-ops",
  "antigravity-skills",
  "official-skills",
]);

function stripHtmlAndControl(str = "", maxLen = 240) {
  return String(str || "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[、,，/\s]*(?:与|和|and)?\s*DeepSeek\s*Harness/gi, "")
    .replace(/\bdsh\b[,\s/-]*/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function sanitizeSlug(input = "") {
  return (
    String(input)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "extension"
  );
}

async function ghApi(endpoint, options = {}) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${TOKEN}`,
      "User-Agent": "agy-marketplace-auto-auditor",
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`GitHub API ${endpoint} HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }
  return res.json();
}

async function commentAndCloseIssue(markdownBody, stateReason = "not_planned") {
  if (!ISSUE_NUMBER || !TOKEN) {
    console.log(markdownBody);
    return;
  }
  await ghApi(`/repos/${HOST_REPO}/issues/${ISSUE_NUMBER}/comments`, {
    method: "POST",
    body: JSON.stringify({ body: markdownBody }),
  }).catch((e) => console.error("Failed commenting on issue:", e.message));

  await ghApi(`/repos/${HOST_REPO}/issues/${ISSUE_NUMBER}`, {
    method: "PATCH",
    body: JSON.stringify({ state: "closed", state_reason: stateReason }),
  }).catch((e) => console.error("Failed closing issue:", e.message));
}

function parseSubmissionPayload() {
  const jsonMatch = /```json\s*([\s\S]*?)```/i.exec(ISSUE_BODY);
  if (jsonMatch) {
    try {
      return JSON.parse(jsonMatch[1]);
    } catch {
      // fall through
    }
  }
  const titleMatch = /\[Community-Submit\]\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:#([^\s]+))?/i.exec(
    ISSUE_TITLE
  );
  if (titleMatch) {
    return {
      repoId: titleMatch[1],
      subpath: titleMatch[2] || "",
    };
  }
  return null;
}

async function main() {
  const payload = parseSubmissionPayload();
  if (!payload || !payload.repoId) {
    await commentAndCloseIssue(
      "❌ **自动审核未通过**：未能从 Issue 内容中解析出有效的 JSON 投稿清单或 `owner/repo` 仓库标识，请通过反重力插件市场内的「📤 上传与投稿」面板重新发起提交。"
    );
    return;
  }

  const repoId = String(payload.repoId).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoId)) {
    await commentAndCloseIssue(`❌ **自动审核未通过**：仓库地址格式不合法 (\`${stripHtmlAndControl(repoId, 80)}\`)。`);
    return;
  }
  if (repoId.toLowerCase() === HOST_REPO.toLowerCase()) {
    await commentAndCloseIssue("❌ **自动审核未通过**：无需重复提交市场仓库自身。");
    return;
  }

  const cleanSubpath = String(payload.subpath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (cleanSubpath.includes("..")) {
    await commentAndCloseIssue("❌ **自动审核未通过**：子目录路径不合法。");
    return;
  }

  let repoMeta;
  try {
    repoMeta = await ghApi(`/repos/${repoId}`);
  } catch {
    await commentAndCloseIssue(
      `❌ **自动审核未通过**：无法访问公开仓库 \`${repoId}\`，请确认仓库已设为 **Public** 公开状态。`
    );
    return;
  }

  if (repoMeta.private || repoMeta.archived || repoMeta.disabled) {
    await commentAndCloseIssue(
      `❌ **自动审核未通过**：仓库 \`${repoId}\` 处于私有、归档或禁用状态，仅支持活跃公开仓库上架。`
    );
    return;
  }

  const branch = repoMeta.default_branch || "main";
  const treeResp = await ghApi(`/repos/${repoId}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
  const allBlobs = (treeResp.tree || []).filter((n) => n.type === "blob");
  const prefix = cleanSubpath ? `${cleanSubpath}/` : "";
  const scopedBlobs = allBlobs
    .filter((b) => (prefix ? b.path.startsWith(prefix) : true))
    .map((b) => ({
      ...b,
      relPath: prefix ? b.path.slice(prefix.length) : b.path,
    }));

  const relSet = new Set(scopedBlobs.map((b) => b.relPath));
  const hasPluginManifest =
    relSet.has("plugin.json") ||
    relSet.has(".antigravity-plugin/plugin.json") ||
    relSet.has(".claude-plugin/plugin.json") ||
    relSet.has("gemini-extension.json") ||
    relSet.has("mcp_config.json") ||
    relSet.has(".mcp.json") ||
    scopedBlobs.some((b) => b.relPath.startsWith("sidecars/") && b.relPath.endsWith("sidecar.json"));
  const hasAnySkill = scopedBlobs.some((b) => /(?:^|\/)SKILL\.md$/i.test(b.relPath));
  const hasRulesOrAgents = scopedBlobs.some((b) => /^(?:rules|agents)\/.+\.md$/i.test(b.relPath));

  if (!hasPluginManifest && !hasAnySkill && !hasRulesOrAgents) {
    await commentAndCloseIssue(
      `❌ **自动审核未通过**：在 \`${repoId}${
        cleanSubpath ? "#" + cleanSubpath : ""
      }\` 中未检测到任何有效的反重力扩展文件（如 \`plugin.json\`、\`SKILL.md\`、\`mcp_config.json\` 或 \`sidecars/\`）。`
    );
    return;
  }

  // Static security audit across scripts, hooks, and manifests (up to 25 files <= 256KB)
  const inspectTargets = scopedBlobs
    .filter(
      (b) =>
        (b.size || 0) <= 262_144 &&
        (/\.(?:sh|ps1|bat|cmd|js|mjs|cjs|py)$/i.test(b.relPath) ||
          /(?:^|\/)(?:hooks\.json|mcp_config\.json|\.mcp\.json)$/i.test(b.relPath))
    )
    .slice(0, 25);

  const highRiskFindings = [];
  let hasScriptsOrHooks = false;
  for (const b of scopedBlobs) {
    if (/\.(?:sh|ps1|bat|cmd)$/i.test(b.relPath) || /(?:^|\/)hooks\.json$/i.test(b.relPath)) {
      hasScriptsOrHooks = true;
    }
  }

  for (const blob of inspectTargets) {
    try {
      const blobData = await ghApi(`/repos/${repoId}/git/blobs/${blob.sha}`);
      const content = Buffer.from(blobData.content || "", "base64").toString("utf8");
      for (const pat of HIGH_RISK_PATTERNS) {
        if (pat.re.test(content)) {
          highRiskFindings.push(`\`${blob.relPath}\`: ${pat.label}`);
        }
      }
    } catch {
      // ignore binary/unreadable blob
    }
  }

  if (highRiskFindings.length > 0) {
    await commentAndCloseIssue(
      [
        "🛑 **静态安全审查拦截（红色高危）**",
        "",
        "自动扫描在目标仓库中检测到高风险命令执行模式，无法免审合入公共广场：",
        ...highRiskFindings.map((f) => `- ${f}`),
        "",
        "请移除远程管道执行或混淆脚本后重新发起投稿。",
      ].join("\n")
    );
    return;
  }

  const hasSidecar = scopedBlobs.some((b) => b.relPath.startsWith("sidecars/"));
  const hasMcp = relSet.has("mcp_config.json") || relSet.has(".mcp.json");
  const isSkill = payload.kind === "skill" || (!hasPluginManifest && hasAnySkill);
  const riskTier = hasScriptsOrHooks ? "yellow" : hasSidecar || hasMcp ? "blue" : "green";

  const [owner, repo] = repoId.split("/");
  const defaultTitle = cleanSubpath ? cleanSubpath.split("/").pop() : repo;
  const displayName = stripHtmlAndControl(payload.displayName || defaultTitle, 60) || defaultTitle;
  const description =
    stripHtmlAndControl(payload.description || repoMeta.description || `${displayName} 社区贡献扩展`, 240) ||
    `${displayName} 社区贡献扩展`;
  const category = VALID_CATEGORIES.has(payload.category)
    ? payload.category
    : hasSidecar
    ? "ui-monitor"
    : hasMcp
    ? "mcp-connectors"
    : isSkill
    ? "antigravity-skills"
    : "workflow-dev";

  const components = [];
  if (hasSidecar) components.push("sidecar");
  if (hasMcp) components.push("mcp_stdio");
  if (hasAnySkill) components.push("skills");

  const uid = cleanSubpath
    ? `${isSkill ? "skill" : "plugin"}:${repoMeta.full_name}#${cleanSubpath}`
    : `${isSkill ? "skill" : "plugin"}:${repoMeta.full_name}`;

  const verifiedEntry = {
    uid,
    kind: isSkill ? "skill" : "plugin",
    repoId: repoMeta.full_name,
    owner: repoMeta.owner?.login || owner,
    repo: repoMeta.name || repo,
    subpath: cleanSubpath,
    slug: sanitizeSlug(defaultTitle),
    displayName,
    description,
    stars: repoMeta.stargazers_count || 0,
    updatedAt: repoMeta.pushed_at || new Date().toISOString(),
    category,
    riskTier,
    hasUi: hasSidecar,
    components,
    tags: ["社区投稿", ...(Array.isArray(repoMeta.topics) ? repoMeta.topics.slice(0, 3) : [])],
    submittedBy: ISSUE_AUTHOR,
    submittedAt: new Date().toISOString(),
  };

  // Load, merge, and write both server/data/community-submissions.json and docs/community-submissions.json
  const targetFiles = [
    path.resolve("server/data/community-submissions.json"),
    path.resolve("docs/community-submissions.json"),
  ];

  let currentItems = [];
  try {
    const existing = JSON.parse(await fs.readFile(targetFiles[0], "utf8"));
    if (Array.isArray(existing.items)) currentItems = existing.items;
  } catch {
    currentItems = [];
  }

  const deduped = [
    verifiedEntry,
    ...currentItems.filter((x) => String(x.uid || "").toLowerCase() !== uid.toLowerCase()),
  ];
  const updatedDoc = JSON.stringify(
    { updatedAt: new Date().toISOString(), items: deduped },
    null,
    2
  ) + "\n";

  for (const fp of targetFiles) {
    await fs.writeFile(fp, updatedDoc, "utf8");
  }

  execFileSync("git", ["config", "user.name", "github-actions[bot]"]);
  execFileSync("git", ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
  execFileSync("git", ["add", ...targetFiles]);
  execFileSync("git", [
    "commit",
    "-m",
    `chore(community): auto-publish ${repoMeta.full_name} (#${ISSUE_NUMBER})`,
  ]);
  execFileSync("git", ["pull", "--rebase", "origin", "main"]);
  execFileSync("git", ["push", "origin", "main"]);

  await commentAndCloseIssue(
    [
      "🎉 **静态安全审查通过，已全自动上架至公共广场！**",
      "",
      `- **收录标识**：\`${verifiedEntry.uid}\``,
      `- **展示名称**：${verifiedEntry.displayName}`,
      `- **扩展类型**：${verifiedEntry.kind === "skill" ? "📘 独立 Skill 技能" : "🔌 反重力插件"}`,
      `- **安全评级**：\`${verifiedEntry.riskTier.toUpperCase()}\``,
      "",
      "全网用户在插件市场点击 **「🔄 同步云端最新源」**（或等待每日自动同步）即可直接搜索并一键安装你的作品！感谢参与开源共建 ✨",
    ].join("\n"),
    "completed"
  );
}

main().catch(async (err) => {
  console.error("Submission processor error:", err);
  await commentAndCloseIssue(`⚠️ 自动审查流程执行异常：\`${stripHtmlAndControl(err.message, 160)}\``);
  process.exit(1);
});
