import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFrontmatter, parseJsonLenient } from "./repo-scanner.mjs";

export const SELF_PLUGIN_NAME = "agy-github-marketplace";
export const SOURCE_META_FILE = ".agy-market-source.json";

export function getCustomizationPaths(workspaceRoot = "") {
  const globalConfigRoot = path.join(os.homedir(), ".gemini", "config");
  const paths = {
    global: {
      pluginsEnabled: path.join(globalConfigRoot, "plugins"),
      pluginsDisabled: path.join(globalConfigRoot, "plugins-disabled"),
      skillsEnabled: path.join(globalConfigRoot, "skills"),
      skillsDisabled: path.join(globalConfigRoot, "skills-disabled"),
    },
    workspace: null,
  };

  if (workspaceRoot && typeof workspaceRoot === "string" && workspaceRoot.trim()) {
    const wsAgents = path.join(path.resolve(workspaceRoot), ".agents");
    paths.workspace = {
      root: path.resolve(workspaceRoot),
      pluginsEnabled: path.join(wsAgents, "plugins"),
      pluginsDisabled: path.join(wsAgents, "plugins-disabled"),
      skillsEnabled: path.join(wsAgents, "skills"),
      skillsDisabled: path.join(wsAgents, "skills-disabled"),
    };
  }
  return paths;
}

/**
 * Strictly READ-ONLY check of `~/.gemini/config/config.json` to see if any sidecars
 * were explicitly switched off (`enabled: false`). Never mutates config.json.
 */
async function readDisabledSidecarsSet() {
  const cfgPath = path.join(os.homedir(), ".gemini", "config", "config.json");
  const disabledSet = new Set();
  if (!existsSync(cfgPath)) return disabledSet;
  try {
    const raw = JSON.parse(await fs.readFile(cfgPath, "utf8"));
    if (raw?.sidecars && typeof raw.sidecars === "object") {
      for (const [id, val] of Object.entries(raw.sidecars)) {
        if (val?.enabled === false) {
          disabledSet.add(id);
        }
      }
    }
  } catch {
    // ignore
  }
  return disabledSet;
}

async function readGitRemoteOrigin(dirPath) {
  const gitConfig = path.join(dirPath, ".git", "config");
  if (!existsSync(gitConfig)) return null;
  try {
    const txt = await fs.readFile(gitConfig, "utf8");
    const m = /url\s*=\s*(?:https?:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\s*$/m.exec(
      txt
    );
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function readSourceMeta(dirPath) {
  const metaPath = path.join(dirPath, SOURCE_META_FILE);
  if (existsSync(metaPath)) {
    try {
      return JSON.parse(await fs.readFile(metaPath, "utf8"));
    } catch {
      // ignore
    }
  }
  const gitOrigin = await readGitRemoteOrigin(dirPath);
  if (gitOrigin) {
    const [owner, repo] = gitOrigin.split("/");
    return {
      repoId: gitOrigin,
      owner,
      repo,
      subpath: "",
      branch: "main",
      commitSha: "",
      adoptedFromGit: true,
    };
  }
  return null;
}

async function countSubdirsWithFile(parentDir, fileName) {
  if (!existsSync(parentDir)) return [];
  try {
    const entries = await fs.readdir(parentDir, { withFileTypes: true });
    const found = [];
    for (const ent of entries) {
      if (ent.isDirectory() && existsSync(path.join(parentDir, ent.name, fileName))) {
        found.push(ent.name);
      }
    }
    return found;
  } catch {
    return [];
  }
}

async function inspectBundledSidecars(pluginDir) {
  const scRoot = path.join(pluginDir, "sidecars");
  if (!existsSync(scRoot)) return [];
  const list = [];
  try {
    const entries = await fs.readdir(scRoot, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const scJsonPath = path.join(scRoot, ent.name, "sidecar.json");
      if (!existsSync(scJsonPath)) continue;
      let scJson = {};
      try {
        scJson = parseJsonLenient(await fs.readFile(scJsonPath, "utf8"));
      } catch {
        scJson = {};
      }
      const views = Array.isArray(scJson?.ui_config?.views) ? scJson.ui_config.views : [];
      const firstView = views[0] || {};
      list.push({
        folder: ent.name,
        displayName: firstView.title || scJson.display_name || ent.name,
        hasWebUi: Boolean(scJson.has_web_ui),
        viewPath: firstView.path || "/",
      });
    }
  } catch {
    // ignore
  }
  return list;
}

async function detectExternalSetupScripts(dirPath) {
  const scripts = [];
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const n = ent.name;
      if (/uninstall|卸载/i.test(n)) continue;
      if (
        /\.(?:bat|cmd|ps1)$/i.test(n) ||
        /^(?:manage|setup|install|patch|apply|deploy)[\w.-]*\.(?:cjs|mjs|js|py|sh)$/i.test(n)
      ) {
        scripts.push(n);
      }
    }
  } catch {
    // ignore
  }
  return scripts;
}

/**
 * Extracts the concise "安装 / 快速开始 / 打开 / Installation / Quick Start / Usage" snippet
 * directly from the plugin's own README so post-install instructions match the author's real steps!
 */
async function extractReadmeInstallSnippet(dirPath) {
  for (const name of ["README.zh.md", "README_CN.md", "README.md"]) {
    const p = path.join(dirPath, name);
    if (!existsSync(p)) continue;
    try {
      const raw = (await fs.readFile(p, "utf8")).replace(/\r\n/g, "\n");
      const lines = raw.split("\n");
      const matchHeading = /^#{1,3}\s+.*(?:安装|快速开始|使用|入口|启用|Quick\s*Start|Install|Usage|Getting\s*Started)/i;
      let startIdx = -1;
      let startLevel = 2;
      for (let i = 0; i < lines.length; i++) {
        const hm = /^(#{1,3})\s+(.*)$/.exec(lines[i].trim());
        if (hm && matchHeading.test(lines[i].trim())) {
          startIdx = i;
          startLevel = hm[1].length;
          break;
        }
      }
      if (startIdx !== -1) {
        const captured = [];
        for (let j = startIdx; j < lines.length && captured.length < 36; j++) {
          if (j > startIdx) {
            const nextH = /^(#{1,3})\s+/.exec(lines[j].trim());
            if (nextH && nextH[1].length <= startLevel) {
              // Allow one consecutive related sub-section (like "在 Antigravity 中打开")
              if (!/(?:打开|使用|入口|启动|Open|Usage)/i.test(lines[j])) {
                break;
              }
            }
          }
          captured.push(lines[j]);
        }
        const snippet = captured.join("\n").trim();
        if (snippet.length > 20) {
          return snippet.slice(0, 1800);
        }
      }
    } catch {
      // ignore
    }
  }
  return "";
}

function buildPluginActivationInfo({
  name,
  dirName,
  enabled,
  isSelf,
  sidecarDetails,
  disabledSidecarsSet,
  hasMcp,
  bundledSkills,
  externalScripts,
  suggestedPrompts,
  readmeInstallSnippet,
}) {
  if (!enabled) {
    return {
      mode: "disabled",
      badgeText: "",
      badgeTier: "",
      needsAttention: false,
      steps: ["当前已停用，点击「▶ 启用」即可恢复加载。"],
      readmeSnippet: "",
    };
  }
  if (isSelf) {
    return {
      mode: "active",
      badgeText: "🟢 运行中",
      badgeTier: "green",
      needsAttention: false,
      steps: ["当前市场插件已激活运行。"],
      readmeSnippet: "",
    };
  }

  const steps = [];
  let needsAttention = false;
  let badgeText = "";
  let badgeTier = "green";

  if (externalScripts.length > 0) {
    needsAttention = true;
    badgeText = `⚠️ 需运行独立安装脚本 (${externalScripts[0]})`;
    badgeTier = "yellow";
    steps.push(
      `第 1 步（执行专属安装脚本）：该插件包含系统级安装器「${externalScripts.join(" / ")}」。请先彻底退出反重力（含右下角托盘图标），然后点击「📂 打开安装器目录」双击运行里面的脚本（注：已为你准备了免目录冲突的独立安装器目录，不会再出现占用失败）。`
    );
  }

  const uiSidecars = sidecarDetails.filter((s) => s.hasWebUi);
  if (uiSidecars.length > 0) {
    const viewNames = uiSidecars.map((s) => `「${s.displayName}」`).join("、");
    const anyDisabled = uiSidecars.some(
      (s) =>
        disabledSidecarsSet.has(`${name}/${s.folder}`) ||
        disabledSidecarsSet.has(`${dirName}/${s.folder}`)
    );
    if (anyDisabled) {
      needsAttention = true;
      if (!badgeText) {
        badgeText = "⚠️ 需在自定义配置中开启侧栏";
        badgeTier = "yellow";
      }
      steps.push(
        `开启侧栏开关：点击左侧边栏「自定义配置 (Customizations)」→ 找到本插件开启开关。`
      );
    } else {
      if (!badgeText) {
        badgeText = `🖥️ 左上角「插件」栏已挂载 ${uiSidecars[0].displayName}`;
        badgeTier = "green";
      }
      steps.push(
        `${externalScripts.length > 0 ? "第 2 步（打开设置界面）" : "如何打开它的设置界面"}：已自动将该插件挂载到反重力左上角「插件」列表！直接在左侧边栏「插件」下方点击 ${viewNames} 即可打开设置页（也可在聊天界面右侧栏「＋」号中打开）。`
      );
    }
  }

  if (hasMcp) {
    if (!badgeText) {
      badgeText = "🟢 MCP 服务已生效";
      badgeTier = "green";
    }
    steps.push(
      `MCP 工具服务已自动注册：若包含独立应用页会显示在左侧边栏「插件」下方；工具能力可直接在任意对话中让 AI 调用。`
    );
  }

  if (bundledSkills.length > 0 && uiSidecars.length === 0 && !hasMcp && externalScripts.length === 0) {
    badgeText = "💬 对话自动触发（无独立界面）";
    badgeTier = "blue";
    steps.push(
      `这是 AI 技能包（${bundledSkills.join(", ")}），没有单独的界面窗口——直接回到聊天对话向 AI 布置相关任务，AI 就会自动按该技能执行！`
    );
  }

  if (Array.isArray(suggestedPrompts) && suggestedPrompts.length > 0) {
    steps.push(`💡 可在对话中直接输入试试：「${suggestedPrompts[0]}」`);
  }

  if (steps.length === 0) {
    badgeText = "🟢 已加载生效";
    steps.push("插件规则与配置已自动加载至反重力环境。");
  }

  return {
    mode: needsAttention ? "needs-action" : "ready",
    badgeText,
    badgeTier,
    needsAttention,
    steps,
    readmeSnippet: readmeInstallSnippet || "",
  };
}

async function inspectLocalPluginDir(dirPath, { scope, enabled, disabledSidecarsSet }) {
  const dirName = path.basename(dirPath);
  const manifestPath = path.join(dirPath, "plugin.json");
  if (!existsSync(manifestPath)) return null;

  let manifest = {};
  try {
    manifest = parseJsonLenient(await fs.readFile(manifestPath, "utf8"));
  } catch {
    manifest = {};
  }

  const name = manifest.name || dirName;
  const sourceMeta = await readSourceMeta(dirPath);
  const bundledSkills = await countSubdirsWithFile(path.join(dirPath, "skills"), "SKILL.md");
  const sidecarDetails = await inspectBundledSidecars(dirPath);
  const externalScripts = await detectExternalSetupScripts(dirPath);
  const readmeInstallSnippet = await extractReadmeInstallSnippet(dirPath);
  const hasMcp = existsSync(path.join(dirPath, "mcp_config.json"));
  const hasHooks = existsSync(path.join(dirPath, "hooks.json"));
  const hasRules = existsSync(path.join(dirPath, "rules"));
  const isSelf = name === SELF_PLUGIN_NAME || dirName === SELF_PLUGIN_NAME;

  const activation = buildPluginActivationInfo({
    name,
    dirName,
    enabled,
    isSelf,
    sidecarDetails,
    disabledSidecarsSet,
    hasMcp,
    bundledSkills,
    externalScripts,
    suggestedPrompts: manifest.suggestedPrompts,
    readmeInstallSnippet,
  });

  const unlockedInstallerDir = path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "plugin_data",
    "agy-github-marketplace",
    "external-installers",
    dirName
  );
  const folderToOpen =
    externalScripts.length > 0 && existsSync(unlockedInstallerDir)
      ? unlockedInstallerDir
      : dirPath;

  return {
    key: `${scope}:plugin:${dirName}`,
    kind: "plugin",
    scope,
    enabled,
    isSelf,
    dirName,
    name,
    displayName: manifest.displayName || name,
    version: manifest.version || "",
    description: manifest.description || "本地已安装的反重力插件",
    path: dirPath,
    openFolderPath: folderToOpen,
    customizationLink: `customization://${dirName}`,
    components: {
      skills: bundledSkills,
      sidecars: sidecarDetails.map((s) => s.folder),
      sidecarViews: sidecarDetails,
      externalScripts,
      hasMcp,
      hasHooks,
      hasRules,
    },
    activation,
    source: sourceMeta,
  };
}

async function inspectLocalSkillDir(dirPath, { scope, enabled }) {
  const dirName = path.basename(dirPath);
  const skillMdPath = path.join(dirPath, "SKILL.md");
  if (!existsSync(skillMdPath)) return null;

  let name = dirName;
  let description = "本地已安装的独立 Agent 技能";
  try {
    const raw = await fs.readFile(skillMdPath, "utf8");
    const { attributes } = parseFrontmatter(raw);
    if (attributes.name) name = attributes.name;
    if (attributes.description) description = attributes.description;
  } catch {
    // ignore
  }

  const sourceMeta = await readSourceMeta(dirPath);

  return {
    key: `${scope}:skill:${dirName}`,
    kind: "skill",
    scope,
    enabled,
    isSelf: false,
    dirName,
    name,
    displayName: name,
    version: "",
    description,
    path: dirPath,
    customizationLink: "",
    components: {
      skills: [name],
      sidecars: [],
      sidecarViews: [],
      externalScripts: [],
      hasMcp: false,
      hasHooks: false,
      hasRules: false,
    },
    activation: {
      mode: enabled ? "ready" : "disabled",
      badgeText: enabled ? "💬 对话自动触发（无独立窗口）" : "",
      badgeTier: "blue",
      needsAttention: false,
      steps: [
        `【独立技能 Skill】技能包没有单独的弹窗界面，从下一轮对话开始，你在聊天中提出对应需求时反重力会自动读取并执行「${name}」技能！`,
      ],
    },
    source: sourceMeta,
  };
}

async function scanDirectoryItems(parentDir, inspector, opts) {
  if (!parentDir || !existsSync(parentDir)) return [];
  const results = [];
  try {
    const entries = await fs.readdir(parentDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const item = await inspector(path.join(parentDir, ent.name), opts);
      if (item) results.push(item);
    }
  } catch (err) {
    console.error(`[agy-market] Failed scanning ${parentDir}:`, err.message);
  }
  return results;
}

export async function scanAllLocalExtensions({ workspaceRoots = [] } = {}) {
  const primaryWorkspace = workspaceRoots[0] || "";
  const paths = getCustomizationPaths(primaryWorkspace);
  const disabledSidecarsSet = await readDisabledSidecarsSet();

  const tasks = [
    scanDirectoryItems(paths.global.pluginsEnabled, inspectLocalPluginDir, {
      scope: "global",
      enabled: true,
      disabledSidecarsSet,
    }),
    scanDirectoryItems(paths.global.pluginsDisabled, inspectLocalPluginDir, {
      scope: "global",
      enabled: false,
      disabledSidecarsSet,
    }),
    scanDirectoryItems(paths.global.skillsEnabled, inspectLocalSkillDir, {
      scope: "global",
      enabled: true,
    }),
    scanDirectoryItems(paths.global.skillsDisabled, inspectLocalSkillDir, {
      scope: "global",
      enabled: false,
    }),
  ];

  if (paths.workspace) {
    tasks.push(
      scanDirectoryItems(paths.workspace.pluginsEnabled, inspectLocalPluginDir, {
        scope: "workspace",
        enabled: true,
        disabledSidecarsSet,
      }),
      scanDirectoryItems(paths.workspace.pluginsDisabled, inspectLocalPluginDir, {
        scope: "workspace",
        enabled: false,
        disabledSidecarsSet,
      }),
      scanDirectoryItems(paths.workspace.skillsEnabled, inspectLocalSkillDir, {
        scope: "workspace",
        enabled: true,
      }),
      scanDirectoryItems(paths.workspace.skillsDisabled, inspectLocalSkillDir, {
        scope: "workspace",
        enabled: false,
      })
    );
  }

  const groups = await Promise.all(tasks);
  const items = groups.flat().sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === "plugin" ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  const installedByRepo = {};
  for (const item of items) {
    if (item.source?.repoId) {
      const repoKey = item.source.repoId.toLowerCase();
      if (!installedByRepo[repoKey]) installedByRepo[repoKey] = [];
      installedByRepo[repoKey].push({
        key: item.key,
        kind: item.kind,
        scope: item.scope,
        enabled: item.enabled,
        dirName: item.dirName,
        subpath: item.source.subpath || "",
        commitSha: item.source.commitSha || "",
      });
    }
  }

  return {
    items,
    installedByRepo,
    workspaceRoot: primaryWorkspace,
  };
}
