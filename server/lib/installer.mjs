import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseGitHubInput } from "./github-client.mjs";
import {
  getCustomizationPaths,
  SELF_PLUGIN_NAME,
  SOURCE_META_FILE,
} from "./local-scanner.mjs";
import { parseFrontmatter, parseJsonLenient, sanitizeSlug } from "./repo-scanner.mjs";

const execFileAsync = promisify(execFile);

export async function runNpmCommand(args, { cwd, timeout = 90_000 } = {}) {
  const bundledNpmCli = path.join(
    path.dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js"
  );
  if (existsSync(bundledNpmCli)) {
    return execFileAsync(process.execPath, [bundledNpmCli, ...args], { cwd, timeout });
  }
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  return execFileAsync(npmBin, args, {
    cwd,
    timeout,
    shell: process.platform === "win32",
  });
}

const ALLOWED_PLUGIN_MANIFEST_KEYS = new Set([
  "name",
  "displayName",
  "description",
  "version",
  "author",
  "homepage",
  "repository",
  "logo",
  "suggestedPrompts",
  "disabled",
]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function moveWithWindowsRetry(src, dest, retries = 4) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES") && attempt < retries) {
        await sleep(300 * (attempt + 1));
        continue;
      }
      if (err.code === "EXDEV") {
        await fs.cp(src, dest, { recursive: true, force: true });
        await fs.rm(src, { recursive: true, force: true });
        return;
      }
      throw err;
    }
  }
}

async function removeDirSafe(target) {
  if (!existsSync(target)) return;
  // First unlink manifest markers (`plugin.json` / `SKILL.md`) so Antigravity Language Server
  // immediately stops any running Sidecar holding a Windows CWD lock on subdirectories!
  for (const marker of ["plugin.json", "SKILL.md", "mcp_config.json"]) {
    const mp = path.join(target, marker);
    if (existsSync(mp)) {
      await fs.unlink(mp).catch(() => {});
    }
  }
  for (let i = 0; i < 6; i++) {
    try {
      await fs.rm(target, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i === 5) throw err;
      await sleep(350 * (i + 1));
    }
  }
}

/**
 * Gently asks Antigravity Language Server to reload MCP servers if an MCP plugin changed.
 */
export async function notifyLanguageServerRefreshMcp(serverName = "") {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) return false;

  try {
    const body = serverName ? { serverName } : {};
    const res = await fetch(
      `http://${lsAddr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-codeium-csrf-token": csrf,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(4000),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Runs parallel bounded worker queue.
 */
async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Ensures SKILL.md has valid Antigravity YAML frontmatter (`name` and `description`).
 */
async function ensureValidSkillMarkdown(skillDir, fallbackSlug, fallbackDescription) {
  const skillMdPath = path.join(skillDir, "SKILL.md");
  if (!existsSync(skillMdPath)) return false;

  const raw = await fs.readFile(skillMdPath, "utf8");
  const { attributes, body } = parseFrontmatter(raw);
  const safeName = sanitizeSlug(attributes.name || fallbackSlug);
  const safeDesc =
    (attributes.description || "").trim() ||
    fallbackDescription ||
    `Use this skill when working with ${safeName} workflows.`;

  if (!attributes.name || !attributes.description) {
    const escapedDesc = safeDesc.replace(/"/g, '\\"').replace(/\r?\n/g, " ");
    const updated = `---\nname: ${safeName}\ndescription: "${escapedDesc}"\n---\n\n${body || raw}`;
    await fs.writeFile(skillMdPath, updated, "utf8");
  }
  return true;
}

/**
 * Recursively finds SKILL.md files in a local staging folder.
 */
async function findLocalSkillFiles(rootDir, maxDepth = 4) {
  const results = [];
  async function walk(curr, depth) {
    if (depth > maxDepth) return;
    let entries = [];
    try {
      entries = await fs.readdir(curr, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name.startsWith(".agy-")) continue;
      const full = path.join(curr, ent.name);
      if (ent.isFile() && ent.name === "SKILL.md") {
        results.push(full);
      } else if (ent.isDirectory()) {
        await walk(full, depth + 1);
      }
    }
  }
  await walk(rootDir, 0);
  return results;
}

/**
 * Cross-Platform Layout Adapter for Google Antigravity:
 * Converts Claude Code (.claude-plugin), Gemini CLI (gemini-extension.json),
 * Cursor (.cursor-plugin), or loose SKILL.md vaults into a 100% valid native
 * Google Antigravity plugin directory.
 */
async function normalizePluginStagingDir(stagingDir, { slug, repoMeta, subpath }) {
  // 1. Read candidate manifests
  const candidates = [
    path.join(stagingDir, "plugin.json"),
    path.join(stagingDir, ".antigravity-plugin", "plugin.json"),
    path.join(stagingDir, ".gemini-plugin", "plugin.json"),
    path.join(stagingDir, ".claude-plugin", "plugin.json"),
    path.join(stagingDir, "gemini-extension.json"),
    path.join(stagingDir, ".cursor-plugin", "plugin.json"),
  ];

  let rawManifest = {};
  for (const cand of candidates) {
    if (existsSync(cand)) {
      try {
        rawManifest = parseJsonLenient(await fs.readFile(cand, "utf8"));
        break;
      } catch {
        // try next
      }
    }
  }

  // 2. Stage .mcp.json -> mcp_config.json if needed
  const rootMcp = path.join(stagingDir, "mcp_config.json");
  const dotMcp = path.join(stagingDir, ".mcp.json");
  if (!existsSync(rootMcp) && existsSync(dotMcp)) {
    try {
      const mcpRaw = parseJsonLenient(await fs.readFile(dotMcp, "utf8"));
      const normalizedMcp = mcpRaw.mcpServers ? mcpRaw : { mcpServers: mcpRaw };
      await fs.writeFile(rootMcp, JSON.stringify(normalizedMcp, null, 2), "utf8");
    } catch {
      await fs.copyFile(dotMcp, rootMcp);
    }
  } else if (!existsSync(rootMcp) && rawManifest.mcpServers && typeof rawManifest.mcpServers === "object") {
    // Gemini CLI / Claude inline mcpServers inside extension manifest
    await fs.writeFile(rootMcp, JSON.stringify({ mcpServers: rawManifest.mcpServers }, null, 2), "utf8");
  }

  // 3. Stage hooks/hooks.json -> root hooks.json (required by native Antigravity plugins!)
  const rootHooks = path.join(stagingDir, "hooks.json");
  const nestedHooks = path.join(stagingDir, "hooks", "hooks.json");
  if (!existsSync(rootHooks) && existsSync(nestedHooks)) {
    await fs.copyFile(nestedHooks, rootHooks);
  }

  // 4. Stage .claude/agents -> agents/
  const rootAgents = path.join(stagingDir, "agents");
  const claudeAgents = path.join(stagingDir, ".claude", "agents");
  if (!existsSync(rootAgents) && existsSync(claudeAgents)) {
    await fs.cp(claudeAgents, rootAgents, { recursive: true });
  }

  // 5. Stage CLAUDE.md or root GEMINI.md -> rules/AGENTS.md if rules/ doesn't exist
  const rulesDir = path.join(stagingDir, "rules");
  if (!existsSync(rulesDir)) {
    for (const ruleCandidate of ["AGENTS.md", "GEMINI.md", "CLAUDE.md"]) {
      const srcRule = path.join(stagingDir, ruleCandidate);
      if (existsSync(srcRule)) {
        await fs.mkdir(rulesDir, { recursive: true });
        await fs.copyFile(srcRule, path.join(rulesDir, "AGENTS.md"));
        break;
      }
    }
  }

  // 6. Ensure all discovered SKILL.md packages are exposed at skills/<skill-name>/SKILL.md
  const allSkillFiles = await findLocalSkillFiles(stagingDir, 4);
  const standardSkillsRoot = path.join(stagingDir, "skills");
  for (const skillFile of allSkillFiles) {
    const skillFolder = path.dirname(skillFile);
    const parentOfSkillFolder = path.dirname(skillFolder);
    if (path.resolve(parentOfSkillFolder) === path.resolve(standardSkillsRoot)) {
      // Already in skills/<name>/SKILL.md — just ensure valid frontmatter
      await ensureValidSkillMarkdown(skillFolder, path.basename(skillFolder), repoMeta.description);
      continue;
    }
    // Skill is at root or nested deeper (e.g. categories/web/foo/SKILL.md) -> expose under skills/<name>/
    const derivedName =
      path.resolve(skillFolder) === path.resolve(stagingDir)
        ? slug
        : sanitizeSlug(path.basename(skillFolder));
    const destSkillDir = path.join(standardSkillsRoot, derivedName);
    if (!existsSync(path.join(destSkillDir, "SKILL.md"))) {
      await fs.mkdir(destSkillDir, { recursive: true });
      if (path.resolve(skillFolder) === path.resolve(stagingDir)) {
        // Root SKILL.md: copy SKILL.md and optional helper dirs without recursing into skills/
        await fs.copyFile(skillFile, path.join(destSkillDir, "SKILL.md"));
        for (const sub of ["scripts", "references", "resources", "examples"]) {
          const srcSub = path.join(stagingDir, sub);
          if (existsSync(srcSub)) {
            await fs.cp(srcSub, path.join(destSkillDir, sub), { recursive: true });
          }
        }
      } else {
        await fs.cp(skillFolder, destSkillDir, { recursive: true });
      }
      await ensureValidSkillMarkdown(destSkillDir, derivedName, repoMeta.description);
    }
  }

  // 7. Auto-expose UI Sidecar views in the Top-Left Sidebar (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`)
  // so every visual plugin downloaded from the marketplace appears directly under 左上角「插件」!
  const sidecarsRoot = path.join(stagingDir, "sidecars");
  if (existsSync(sidecarsRoot)) {
    try {
      const scEntries = await fs.readdir(sidecarsRoot, { withFileTypes: true });
      for (const scEnt of scEntries) {
        if (!scEnt.isDirectory()) continue;
        const scJsonPath = path.join(sidecarsRoot, scEnt.name, "sidecar.json");
        if (!existsSync(scJsonPath)) continue;
        try {
          const scJson = parseJsonLenient(await fs.readFile(scJsonPath, "utf8"));
          if (scJson?.has_web_ui && Array.isArray(scJson?.ui_config?.views) && scJson.ui_config.views.length > 0) {
            const hasSidebar = scJson.ui_config.views.some(
              (v) => v?.entrypoint === "SIDECAR_UI_ENTRYPOINT_SIDEBAR"
            );
            if (!hasSidebar) {
              const primaryView =
                scJson.ui_config.views.find(
                  (v) => v?.entrypoint === "SIDECAR_UI_ENTRYPOINT_AUX_PANE"
                ) || scJson.ui_config.views[0];
              scJson.ui_config.views.push({
                path: primaryView.path || "/",
                entrypoint: "SIDECAR_UI_ENTRYPOINT_SIDEBAR",
                title:
                  scJson.ui_config.display_name ||
                  scJson.display_name ||
                  primaryView.title ||
                  rawManifest.displayName ||
                  slug,
              });
              await fs.writeFile(scJsonPath, JSON.stringify(scJson, null, 2), "utf8");
            }
          }
        } catch {
          // ignore malformed sidecar.json
        }
      }
    } catch {
      // ignore
    }
  }

  // 8. Build clean, spec-compliant Antigravity plugin.json
  const cleanManifest = {};
  for (const key of Object.keys(rawManifest)) {
    if (ALLOWED_PLUGIN_MANIFEST_KEYS.has(key)) {
      cleanManifest[key] = rawManifest[key];
    }
  }

  cleanManifest.name = sanitizeSlug(cleanManifest.name || slug);
  if (!cleanManifest.displayName) {
    cleanManifest.displayName = rawManifest.displayName || rawManifest.title || repoMeta.name || slug;
  }
  if (!cleanManifest.description || typeof cleanManifest.description !== "string") {
    cleanManifest.description =
      repoMeta.description ||
      `Installed from GitHub ${repoMeta.full_name}${subpath ? ` (${subpath})` : ""}`;
  }
  if (!cleanManifest.repository) {
    cleanManifest.repository = `https://github.com/${repoMeta.full_name}`;
  }
  // Validate logo is relative path with supported extension
  if (typeof cleanManifest.logo === "string") {
    if (
      /^https?:\/\//i.test(cleanManifest.logo) ||
      path.isAbsolute(cleanManifest.logo) ||
      !/\.(?:svg|png|jpe?g|webp)$/i.test(cleanManifest.logo) ||
      !existsSync(path.join(stagingDir, cleanManifest.logo))
    ) {
      delete cleanManifest.logo;
    }
  }

  await fs.writeFile(
    path.join(stagingDir, "plugin.json"),
    JSON.stringify(cleanManifest, null, 2),
    "utf8"
  );

  return cleanManifest;
}

/**
 * Downloads files from GitHub into stagingDir using fastest reliable strategy:
 * - Strategy 1 (Subpath or <= 65 files & < 5MB): Parallel GitHub Git Blobs API (immune to raw.githubusercontent hangs!)
 * - Strategy 2 (Larger repos): `git clone --depth 1` (with optional mirror fallback)
 */
async function downloadGitHubSourceToStaging({
  github,
  store,
  owner,
  repo,
  branch,
  subpath = "",
  stagingDir,
}) {
  const cleanSubpath = subpath.replace(/^\/+|\/+$/g, "");
  const treeResp = await github.getRepoTree(owner, repo, branch);
  const allBlobs = (treeResp.tree || []).filter((n) => n.type === "blob");

  const targetBlobs = cleanSubpath
    ? allBlobs.filter((b) => b.path.startsWith(cleanSubpath + "/"))
    : allBlobs;

  if (cleanSubpath && targetBlobs.length === 0) {
    throw new Error(`仓库 ${owner}/${repo}@${branch} 中未找到子路径: ${cleanSubpath}`);
  }

  const totalBytes = targetBlobs.reduce((sum, b) => sum + (b.size || 0), 0);
  const hasToken = Boolean(store.getEffectiveGithubToken());
  const canUseBlobsApi =
    hasToken &&
    !treeResp.truncated &&
    targetBlobs.length > 0 &&
    targetBlobs.length <= 75 &&
    totalBytes <= 6 * 1024 * 1024;

  if (canUseBlobsApi) {
    try {
      await mapConcurrent(targetBlobs, 6, async (blob) => {
        const relPath = cleanSubpath
          ? blob.path.slice(cleanSubpath.length + 1)
          : blob.path;
        if (!relPath || relPath.includes("..")) return;
        const destFile = path.join(stagingDir, ...relPath.split("/"));
        await fs.mkdir(path.dirname(destFile), { recursive: true });
        const buf = await github.getBlobBuffer(owner, repo, blob.sha);
        await fs.writeFile(destFile, buf);
      });
      return { commitSha: treeResp.sha || branch, strategy: "github-blobs-api", filesCount: targetBlobs.length };
    } catch {
      // Fall back to git clone below
    }
  }

  // Strategy 2: git clone --depth 1 (with sparse checkout when subpath is set)
  const settings = store.getSettings();
  const mirrorPrefix = (settings.gitMirrorPrefix || "").trim();
  const directUrl = `https://github.com/${owner}/${repo}.git`;
  const urlsToTry = mirrorPrefix ? [`${mirrorPrefix}/${directUrl}`, directUrl] : [directUrl];

  let lastGitErr = null;
  for (const cloneUrl of urlsToTry) {
    const tempCloneDir = `${stagingDir}-git`;
    await removeDirSafe(tempCloneDir);
    try {
      if (cleanSubpath) {
        await execFileAsync(
          "git",
          ["clone", "--depth", "1", "--filter=blob:none", "--sparse", "--branch", branch, cloneUrl, tempCloneDir],
          { timeout: 55_000 }
        );
        await execFileAsync("git", ["-C", tempCloneDir, "sparse-checkout", "set", cleanSubpath], {
          timeout: 30_000,
        });
        const extractedSub = path.join(tempCloneDir, ...cleanSubpath.split("/"));
        if (!existsSync(extractedSub)) {
          throw new Error(`Sparse checkout 未找到路径 ${cleanSubpath}`);
        }
        await fs.cp(extractedSub, stagingDir, { recursive: true });
      } else {
        await execFileAsync(
          "git",
          ["clone", "--depth", "1", "--branch", branch, cloneUrl, tempCloneDir],
          { timeout: 60_000 }
        );
        await removeDirSafe(path.join(tempCloneDir, ".git"));
        await fs.cp(tempCloneDir, stagingDir, { recursive: true });
      }
      await removeDirSafe(tempCloneDir);
      return { commitSha: treeResp.sha || branch, strategy: "git-clone", filesCount: targetBlobs.length };
    } catch (err) {
      lastGitErr = err;
      await removeDirSafe(tempCloneDir);
    }
  }

  throw new Error(`下载仓库失败: ${lastGitErr?.message || "未知错误"}`);
}

/**
 * Installs a Plugin or Skill from GitHub in one click!
 */
export async function installFromGitHub({
  github,
  store,
  repoInput,
  subpath = "",
  installKind = "auto", // "auto" | "plugin" | "skill"
  scope = "", // "global" | "workspace"
  targetSlug = "",
  workspaceRoot = "",
}) {
  const parsed = parseGitHubInput(repoInput);
  const effectiveSubpath = (subpath || parsed.subpath || "").replace(/^\/+|\/+$/g, "");
  const effectiveScope = scope || store.getSettings().defaultScope || "global";

  if (effectiveScope === "workspace" && !workspaceRoot) {
    throw new Error("当前会话没有活动工作区，请选择「全局安装 (Global)」。");
  }

  const repoMeta = await github.getRepo(parsed.owner, parsed.repo);
  const branch = parsed.ref || repoMeta.default_branch || "main";

  // Resolve installKind if "auto"
  let resolvedKind = installKind;
  if (resolvedKind === "auto") {
    const treeResp = await github.getRepoTree(parsed.owner, parsed.repo, branch);
    const blobs = (treeResp.tree || []).filter((n) => n.type === "blob");
    const prefix = effectiveSubpath ? effectiveSubpath + "/" : "";
    const scopedPaths = new Set(
      blobs
        .filter((b) => (prefix ? b.path.startsWith(prefix) : true))
        .map((b) => (prefix ? b.path.slice(prefix.length) : b.path))
    );
    const hasPluginManifest =
      scopedPaths.has("plugin.json") ||
      scopedPaths.has(".antigravity-plugin/plugin.json") ||
      scopedPaths.has(".claude-plugin/plugin.json") ||
      scopedPaths.has("gemini-extension.json") ||
      scopedPaths.has("mcp_config.json") ||
      scopedPaths.has(".mcp.json");
    const hasRootSkillOnly = scopedPaths.has("SKILL.md") && !hasPluginManifest;
    resolvedKind = hasRootSkillOnly ? "skill" : "plugin";
  }

  const defaultName = effectiveSubpath
    ? effectiveSubpath.split("/").pop()
    : parsed.repo;
  const slug = sanitizeSlug(targetSlug || defaultName);

  if (resolvedKind === "plugin" && slug === SELF_PLUGIN_NAME) {
    throw new Error(`名称 "${SELF_PLUGIN_NAME}" 为当前市场插件保留名称，请勿覆盖自身。`);
  }

  const paths = getCustomizationPaths(workspaceRoot);
  const bucket = effectiveScope === "workspace" ? paths.workspace : paths.global;
  const enabledRoot = resolvedKind === "skill" ? bucket.skillsEnabled : bucket.pluginsEnabled;
  const disabledRoot = resolvedKind === "skill" ? bucket.skillsDisabled : bucket.pluginsDisabled;

  await fs.mkdir(enabledRoot, { recursive: true });

  const tempBase = path.join(os.tmpdir(), `agy-market-stage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const stagingDir = path.join(tempBase, slug);
  await fs.mkdir(stagingDir, { recursive: true });

  try {
    const dl = await downloadGitHubSourceToStaging({
      github,
      store,
      owner: parsed.owner,
      repo: parsed.repo,
      branch,
      subpath: effectiveSubpath,
      stagingDir,
    });

    let finalSlug = slug;
    if (resolvedKind === "skill") {
      // Ensure SKILL.md exists at root of skill dir
      if (!existsSync(path.join(stagingDir, "SKILL.md"))) {
        const nested = await findLocalSkillFiles(stagingDir, 3);
        if (nested.length === 1) {
          const nestedDir = path.dirname(nested[0]);
          const subMoveTmp = `${stagingDir}-nested`;
          await fs.cp(nestedDir, subMoveTmp, { recursive: true });
          await removeDirSafe(stagingDir);
          await fs.rename(subMoveTmp, stagingDir);
        } else {
          throw new Error(
            nested.length > 1
              ? `检测到该路径下包含 ${nested.length} 个子技能，请选择具体单个技能安装，或选择「作为插件整包安装」。`
              : `该路径下未找到 SKILL.md 文件，无法作为独立技能安装。`
          );
        }
      }
      await ensureValidSkillMarkdown(stagingDir, slug, repoMeta.description);
    } else {
      // Plugin normalization & optional npm production dependencies
      const normalizedManifest = await normalizePluginStagingDir(stagingDir, {
        slug,
        repoMeta,
        subpath: effectiveSubpath,
      });
      // Align directory name with plugin.json `name` so sidecar IDs & plugin paths match manifest!
      if (normalizedManifest?.name && normalizedManifest.name !== SELF_PLUGIN_NAME) {
        finalSlug = sanitizeSlug(normalizedManifest.name);
      }

      const pkgJsonPath = path.join(stagingDir, "package.json");
      if (
        store.getSettings().autoInstallDeps !== false &&
        existsSync(pkgJsonPath) &&
        !existsSync(path.join(stagingDir, "node_modules"))
      ) {
        try {
          const pkg = JSON.parse(await fs.readFile(pkgJsonPath, "utf8"));
          if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
            await runNpmCommand(
              ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
              { cwd: stagingDir, timeout: 90_000 }
            );
          }
        } catch (depErr) {
          console.error(`[agy-market] Warning: npm install in ${finalSlug} failed:`, depErr.message);
        }
      }
    }

    // Write provenance metadata for future updates & UI tracking
    const sourceMeta = {
      repoId: repoMeta.full_name,
      owner: parsed.owner,
      repo: parsed.repo,
      subpath: effectiveSubpath,
      branch,
      commitSha: dl.commitSha,
      installKind: resolvedKind,
      strategy: dl.strategy,
      installedAt: new Date().toISOString(),
    };
    await fs.writeFile(
      path.join(stagingDir, SOURCE_META_FILE),
      JSON.stringify(sourceMeta, null, 2),
      "utf8"
    );

    const destDir = path.join(enabledRoot, finalSlug);
    const disabledTwin = path.join(disabledRoot, finalSlug);
    // Also clean up old repo-named dir if manifest `name` differed from `slug`
    if (finalSlug !== slug) {
      await removeDirSafe(path.join(enabledRoot, slug)).catch(() => {});
      await removeDirSafe(path.join(disabledRoot, slug)).catch(() => {});
    }

    try {
      await removeDirSafe(disabledTwin);
    } catch {
      // ignore if locked
    }

    try {
      await removeDirSafe(destDir);
      await moveWithWindowsRetry(stagingDir, destDir);
    } catch (lockErr) {
      // On Windows, an active sidecar/MCP server may hold a CWD handle on destDir (EBUSY).
      // Fall back to in-place recursive file overwrite, which succeeds even when CWD is open!
      if (lockErr.code === "EBUSY" || lockErr.code === "EPERM" || lockErr.code === "EACCES") {
        await fs.mkdir(destDir, { recursive: true });
        await fs.cp(stagingDir, destDir, { recursive: true, force: true });
      } else {
        throw lockErr;
      }
    }

    const hasMcp = resolvedKind === "plugin" && existsSync(path.join(destDir, "mcp_config.json"));
    if (hasMcp) {
      await notifyLanguageServerRefreshMcp();
    }

    // If this plugin includes standalone `.bat` / `.cmd` / `manage.cjs` / `setup.cjs` scripts
    // (like Antigravity-Background or desktop HUD installers), stage an unlocked copy outside
    // `~/.gemini/config/plugins/` so running its `.cmd`/`.bat` never locks `destDir` on Windows!
    if (resolvedKind === "plugin") {
      try {
        const rootEntries = await fs.readdir(destDir, { withFileTypes: true });
        const hasExtInstaller = rootEntries.some(
          (e) =>
            e.isFile() &&
            !(/uninstall|卸载/i.test(e.name)) &&
            (/\.(?:bat|cmd|ps1)$/i.test(e.name) || /^(?:manage|setup|install|patch)\.(?:cjs|mjs|js)$/i.test(e.name))
        );
        if (hasExtInstaller) {
          const extInstallerDir = path.join(
            os.homedir(),
            ".gemini",
            "antigravity",
            "plugin_data",
            "agy-github-marketplace",
            "external-installers",
            finalSlug
          );
          await removeDirSafe(extInstallerDir).catch(() => {});
          await fs.mkdir(extInstallerDir, { recursive: true });
          await fs.cp(destDir, extInstallerDir, { recursive: true, force: true });
        }
      } catch {
        // best effort
      }
    }

    return {
      ok: true,
      kind: resolvedKind,
      scope: effectiveScope,
      slug: finalSlug,
      destDir,
      customizationLink: resolvedKind === "plugin" ? `customization://${finalSlug}` : "",
      strategy: dl.strategy,
      commitSha: dl.commitSha,
      hasMcp,
      message:
        resolvedKind === "plugin"
          ? `已成功安装插件「${finalSlug}」到 ${effectiveScope === "global" ? "全局目录" : "当前工作区"}！`
          : `已成功安装技能「${finalSlug}」到 ${effectiveScope === "global" ? "全局技能库" : "当前工作区"}（下一轮对话即自动生效）！`,
    };
  } finally {
    await removeDirSafe(tempBase);
  }
}

/**
 * Non-destructive Enable / Disable by moving directory between enabled & *-disabled sibling dirs.
 */
export async function toggleLocalExtension({
  kind,
  scope,
  dirName,
  enable,
  workspaceRoot = "",
}) {
  if (kind === "plugin" && dirName === SELF_PLUGIN_NAME) {
    throw new Error("不能在市场内部停用市场插件自身；如需管理请前往反重力设置 -> Customizations。");
  }
  const paths = getCustomizationPaths(workspaceRoot);
  const bucket = scope === "workspace" ? paths.workspace : paths.global;
  if (!bucket) throw new Error("未找到对应的工作区目录。");

  const enabledRoot = kind === "skill" ? bucket.skillsEnabled : bucket.pluginsEnabled;
  const disabledRoot = kind === "skill" ? bucket.skillsDisabled : bucket.pluginsDisabled;

  const src = path.join(enable ? disabledRoot : enabledRoot, dirName);
  const dest = path.join(enable ? enabledRoot : disabledRoot, dirName);

  if (!existsSync(src)) {
    if (existsSync(dest)) {
      return { ok: true, enabled: enable, path: dest, message: "状态已是最新。" };
    }
    throw new Error(`未找到目标目录: ${src}`);
  }

  await moveWithWindowsRetry(src, dest);
  if (kind === "plugin" && existsSync(path.join(dest, "mcp_config.json"))) {
    await notifyLanguageServerRefreshMcp();
  }

  return {
    ok: true,
    enabled: enable,
    path: dest,
    message: `${kind === "plugin" ? "插件" : "技能"}「${dirName}」已${enable ? "启用" : "停用"}。`,
  };
}

/**
 * Uninstalls a local user plugin or standalone skill.
 */
export async function uninstallLocalExtension({
  kind,
  scope,
  dirName,
  workspaceRoot = "",
}) {
  if (kind === "plugin" && dirName === SELF_PLUGIN_NAME) {
    throw new Error("不能在市场内部卸载市场插件自身。");
  }
  const paths = getCustomizationPaths(workspaceRoot);
  const bucket = scope === "workspace" ? paths.workspace : paths.global;
  if (!bucket) throw new Error("未找到对应的工作区目录。");

  const enabledDir = path.join(kind === "skill" ? bucket.skillsEnabled : bucket.pluginsEnabled, dirName);
  const disabledDir = path.join(kind === "skill" ? bucket.skillsDisabled : bucket.pluginsDisabled, dirName);

  const hadMcp =
    kind === "plugin" &&
    (existsSync(path.join(enabledDir, "mcp_config.json")) ||
      existsSync(path.join(disabledDir, "mcp_config.json")));

  await removeDirSafe(enabledDir);
  await removeDirSafe(disabledDir);

  if (hadMcp) {
    await notifyLanguageServerRefreshMcp();
  }

  return {
    ok: true,
    message: `已彻底卸载${kind === "plugin" ? "插件" : "技能"}「${dirName}」。`,
  };
}

/**
 * Opens an installed extension's local folder in the OS File Explorer (`explorer.exe` / `open` / `xdg-open`).
 * Strictly validates that targetPath resides within `~/.gemini/config` or `<workspace>/.agents`.
 */
export async function openLocalExtensionFolder({ itemPath, workspaceRoot = "" }) {
  if (!itemPath || typeof itemPath !== "string") {
    throw new Error("缺少目录路径参数。");
  }
  const resolved = path.resolve(itemPath);
  if (!existsSync(resolved)) {
    throw new Error(`目录不存在: ${resolved}`);
  }

  const allowedRoots = [
    path.resolve(os.homedir(), ".gemini", "config"),
    path.resolve(os.homedir(), ".gemini", "antigravity"),
  ];
  if (workspaceRoot && workspaceRoot.trim()) {
    allowedRoots.push(path.resolve(workspaceRoot, ".agents"));
  }
  const isAllowed = allowedRoots.some((root) => {
    const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
    const normTarget = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    return normTarget.startsWith(normRoot + path.sep) || normTarget === normRoot;
  });
  if (!isAllowed) {
    throw new Error("出于安全限制，仅允许打开插件与技能安装目录。");
  }

  const isExternalStaging = resolved
    .toLowerCase()
    .includes(path.join("external-installers", "").toLowerCase());
  if (isExternalStaging && existsSync(path.join(resolved, "manage.cjs"))) {
    // Release any live plugin copy lock in `~/.gemini/config/plugins/<slug>` so `manage.cjs`
    // never hits Windows EBUSY when renaming destination!
    const slugName = path.basename(resolved);
    const livePluginDir = path.join(os.homedir(), ".gemini", "config", "plugins", slugName);
    if (existsSync(livePluginDir)) {
      await removeDirSafe(livePluginDir).catch(() => {});
    }
  }

  if (process.platform === "win32") {
    // Note: explorer.exe often exits with code 1 on Windows even when opening window succeeds!
    await execFileAsync("explorer.exe", [resolved], { timeout: 6000 }).catch(() => {});
  } else if (process.platform === "darwin") {
    await execFileAsync("open", [resolved], { timeout: 6000 });
  } else {
    await execFileAsync("xdg-open", [resolved], { timeout: 6000 });
  }

  return {
    ok: true,
    path: resolved,
    message: `已在资源管理器中打开目录: ${resolved}`,
  };
}
