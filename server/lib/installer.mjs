import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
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
      await stageExternalInstallerCopy(destDir, finalSlug);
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

async function stageExternalInstallerCopy(destDir, finalSlug) {
  try {
    const rootEntries = await fs.readdir(destDir, { withFileTypes: true });
    const scriptFiles = rootEntries
      .filter(
        (e) =>
          e.isFile() &&
          !(/uninstall|卸载/i.test(e.name)) &&
          (/\.(?:bat|cmd|ps1)$/i.test(e.name) ||
            /^(?:manage|setup|install|patch|apply|deploy)[\w.-]*\.(?:cjs|mjs|js|py)$/i.test(e.name))
      )
      .map((e) => e.name);

    if (scriptFiles.length === 0) return;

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

    // If the author only provided a Node `.cjs`/`.mjs`/`.js` installer without a Windows `.bat`/`.cmd` launcher,
    // auto-generate a double-clickable Chinese `.bat` wrapper so Windows users don't need a terminal!
    const hasWinBat = scriptFiles.some((n) => /\.(?:bat|cmd)$/i.test(n));
    const nodeInstaller = scriptFiles.find((n) =>
      /^(?:install|setup|manage|patch|apply)[\w.-]*\.(?:cjs|mjs|js)$/i.test(n)
    );
    if (!hasWinBat && nodeInstaller) {
      const batContent = [
        "@echo off",
        "chcp 65001 >nul",
        'cd /d "%~dp0"',
        "echo ========================================================",
        `echo   🚀 正在执行扩展安装脚本: ${nodeInstaller}`,
        "echo   提示：若提示文件占用，请先按 Ctrl+Q 完全退出 Antigravity 后再双击运行！",
        "echo ========================================================",
        "echo.",
        `node "${nodeInstaller}"`,
        "echo.",
        "pause",
      ].join("\r\n");
      for (const targetRoot of [extInstallerDir, destDir]) {
        await fs
          .writeFile(path.join(targetRoot, "双击运行安装向导.bat"), batContent, "utf8")
          .catch(() => {});
      }
    }
  } catch {
    // best effort
  }
}

const LOCAL_HIGH_RISK_PATTERNS = [
  { re: /curl\s+[^\n|]+\|\s*(?:ba)?sh/i, label: "远程脚本管道执行 (curl | sh)" },
  { re: /wget\s+[^\n|]+\|\s*(?:ba)?sh/i, label: "远程脚本管道执行 (wget | sh)" },
  { re: /Invoke-Expression|\biex\s*\(/i, label: "PowerShell 动态代码执行 (Invoke-Expression)" },
  { re: /powershell[^\n]*\s-(?:enc|encodedcommand)\s+[A-Za-z0-9+/=]{24,}/i, label: "PowerShell Base64 编码命令执行" },
  { re: /eval\s*\(\s*atob\s*\(/i, label: "Base64 混淆脚本执行 (eval/atob)" },
];

/**
 * Pure Node.js Central-Directory ZIP extractor with strict Zip-Slip path traversal protection.
 */
export async function extractZipBufferSafe(zipBuf, destRoot) {
  const resolvedRoot = path.resolve(destRoot);
  await fs.mkdir(resolvedRoot, { recursive: true });

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail of buffer
  let eocdOffset = -1;
  const minEocd = Math.max(0, zipBuf.length - 65558);
  for (let i = zipBuf.length - 22; i >= minEocd; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("无效的 .zip 压缩包文件（未找到 ZIP 目录索引）。");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (cdOffset === 0xffffffff || totalEntries === 0xffff) {
    throw new Error("暂不支持超大 ZIP64 归档，请上传常规插件/技能压缩包（≤ 25 MB）。");
  }

  let ptr = cdOffset;
  let extractedFiles = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > zipBuf.length || zipBuf.readUInt32LE(ptr) !== 0x02014b50) {
      break;
    }
    const flags = zipBuf.readUInt16LE(ptr + 8);
    const method = zipBuf.readUInt16LE(ptr + 10);
    const compSize = zipBuf.readUInt32LE(ptr + 20);
    const uncompSize = zipBuf.readUInt32LE(ptr + 24);
    const nameLen = zipBuf.readUInt16LE(ptr + 28);
    const extraLen = zipBuf.readUInt16LE(ptr + 30);
    const commentLen = zipBuf.readUInt16LE(ptr + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(ptr + 42);

    const isUtf8 = Boolean(flags & 0x0800);
    const rawName = zipBuf
      .subarray(ptr + 46, ptr + 46 + nameLen)
      .toString(isUtf8 ? "utf8" : "utf8")
      .replace(/\\/g, "/");

    ptr += 46 + nameLen + extraLen + commentLen;

    // Skip macOS metadata, .git internals, and empty names
    if (
      !rawName ||
      rawName.startsWith("__MACOSX/") ||
      rawName.includes("/__MACOSX/") ||
      rawName.startsWith(".git/") ||
      rawName.includes("/.git/") ||
      rawName.endsWith("/.DS_Store") ||
      rawName === ".DS_Store"
    ) {
      continue;
    }

    const cleanRel = rawName.replace(/^\/+/, "");
    const targetPath = path.resolve(resolvedRoot, cleanRel);
    const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
    const normTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
    if (!normTarget.startsWith(normRoot + path.sep) && normTarget !== normRoot) {
      throw new Error(`压缩包包含越界路径，已安全拦截: ${rawName}`);
    }

    if (rawName.endsWith("/")) {
      await fs.mkdir(targetPath, { recursive: true });
      continue;
    }

    if (uncompSize > 30 * 1024 * 1024) {
      throw new Error(`压缩包内单文件体积过大 (>30MB): ${rawName}`);
    }

    if (localHeaderOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`压缩包文件头损坏: ${rawName}`);
    }
    const lhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);

    let fileData;
    if (method === 0) {
      fileData = compSlice;
    } else if (method === 8) {
      fileData = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 (method=${method}): ${rawName}`);
    }

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, fileData);
    extractedFiles++;
  }

  if (extractedFiles === 0) {
    throw new Error("压缩包内没有找到任何有效文件。");
  }
  return extractedFiles;
}

/**
 * Static 4-tier security auditor for local directories & uploaded packages.
 */
export async function auditLocalDirectorySecurity(rootDir) {
  const findings = [];
  let hasHighRisk = false;
  let hasScripts = false;
  let hasMcp = false;
  let hasSidecar = false;

  async function walk(dir, depth = 0) {
    if (depth > 6) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name === ".git") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "sidecars") hasSidecar = true;
        await walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (ent.name === "mcp_config.json" || ent.name === ".mcp.json") hasMcp = true;
        if (ent.name === "hooks.json" || /\.(?:sh|ps1|bat|cmd)$/i.test(ent.name)) {
          hasScripts = true;
        }
        if (/\.(?:sh|ps1|bat|cmd|js|mjs|cjs|py|json|md)$/i.test(ent.name)) {
          const stat = await fs.stat(full).catch(() => null);
          if (stat && stat.size <= 512 * 1024) {
            const txt = await fs.readFile(full, "utf8").catch(() => "");
            for (const pat of LOCAL_HIGH_RISK_PATTERNS) {
              if (pat.re.test(txt)) {
                hasHighRisk = true;
                findings.push(`${ent.name}: ${pat.label}`);
              }
            }
          }
        }
      }
    }
  }

  await walk(rootDir);
  const riskTier = hasHighRisk
    ? "red"
    : hasScripts
    ? "yellow"
    : hasMcp || hasSidecar
    ? "blue"
    : "green";

  return { riskTier, findings: [...new Set(findings)].slice(0, 8), hasMcp, hasSidecar, hasScripts };
}

/**
 * Unwraps single outer wrapper folder (e.g. `my-plugin-main/`) inside extracted ZIP archives.
 */
async function unwrapSingleRootFolder(dir) {
  for (let round = 0; round < 3; round++) {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).filter(
      (e) => e.name !== ".DS_Store" && e.name !== "__MACOSX"
    );
    if (entries.length === 1 && entries[0].isDirectory()) {
      const innerDir = path.join(dir, entries[0].name);
      const tmpSwap = `${dir}-unwrap-${round}`;
      await fs.rename(innerDir, tmpSwap);
      await removeDirSafe(dir);
      await fs.rename(tmpSwap, dir);
    } else {
      break;
    }
  }
}

/**
 * Installs an extension directly from a user-uploaded `.zip` archive, standalone `SKILL.md` file,
 * or a local folder path on disk!
 */
export async function installFromLocalUpload({
  store,
  fileName = "",
  dataBase64 = "",
  localDirPath = "",
  installKind = "auto", // "auto" | "plugin" | "skill"
  scope = "",
  targetSlug = "",
  workspaceRoot = "",
  allowHighRisk = false,
}) {
  const effectiveScope = scope || store.getSettings().defaultScope || "global";
  if (effectiveScope === "workspace" && !workspaceRoot) {
    throw new Error("当前会话没有活动工作区，请选择「全局安装 (Global)」。");
  }

  const hasFilePayload = Boolean(fileName && dataBase64);
  const hasDirInput = Boolean(localDirPath && localDirPath.trim());
  if (!hasFilePayload && !hasDirInput) {
    throw new Error("请选择要上传的 .zip / SKILL.md 文件，或填写有效的本地文件夹路径。");
  }

  const tempBase = path.join(
    os.tmpdir(),
    `agy-market-upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  const stagingDir = path.join(tempBase, "staged");
  await fs.mkdir(stagingDir, { recursive: true });

  try {
    let inferredName = "custom-extension";
    let originLabel = "local-upload";

    if (hasFilePayload) {
      const cleanPayload = String(dataBase64).replace(/^data:[^;]+;base64,/, "");
      if (cleanPayload.length > 36 * 1024 * 1024) {
        throw new Error("上传文件体积超过上限（最大支持 25 MB）。");
      }
      const buf = Buffer.from(cleanPayload, "base64");
      const baseExt = path.extname(fileName).toLowerCase();
      const stem = path.basename(fileName, baseExt);

      if (baseExt === ".md") {
        const mdText = buf.toString("utf8");
        const { attributes } = parseFrontmatter(mdText);
        inferredName = attributes.name || (stem.toLowerCase() === "skill" ? "custom-skill" : stem);
        await fs.writeFile(path.join(stagingDir, "SKILL.md"), mdText, "utf8");
        originLabel = `upload:${fileName}`;
      } else if (baseExt === ".zip") {
        inferredName = stem.replace(/-(?:main|master|latest)$/i, "") || "uploaded-extension";
        await extractZipBufferSafe(buf, stagingDir);
        await unwrapSingleRootFolder(stagingDir);
        originLabel = `upload:${fileName}`;
      } else {
        throw new Error(`不支持的文件格式「${baseExt || fileName}」：请上传 .zip 压缩包或 SKILL.md 文件。`);
      }
    } else {
      const resolvedSrc = path.resolve(localDirPath.trim());
      if (!existsSync(resolvedSrc)) {
        throw new Error(`本地路径不存在: ${resolvedSrc}`);
      }
      const st = await fs.stat(resolvedSrc);
      if (st.isFile() && /\.md$/i.test(resolvedSrc)) {
        const mdText = await fs.readFile(resolvedSrc, "utf8");
        const { attributes } = parseFrontmatter(mdText);
        inferredName = attributes.name || path.basename(path.dirname(resolvedSrc)) || "local-skill";
        await fs.writeFile(path.join(stagingDir, "SKILL.md"), mdText, "utf8");
      } else if (st.isFile() && /\.zip$/i.test(resolvedSrc)) {
        const buf = await fs.readFile(resolvedSrc);
        inferredName = path.basename(resolvedSrc, ".zip").replace(/-(?:main|master)$/i, "");
        await extractZipBufferSafe(buf, stagingDir);
        await unwrapSingleRootFolder(stagingDir);
      } else if (st.isDirectory()) {
        inferredName = path.basename(resolvedSrc);
        await fs.cp(resolvedSrc, stagingDir, {
          recursive: true,
          filter: (src) => {
            const bn = path.basename(src);
            return bn !== ".git" && bn !== "node_modules";
          },
        });
      } else {
        throw new Error("请提供本地扩展文件夹路径，或 .zip / SKILL.md 文件路径。");
      }
      originLabel = `local-path:${resolvedSrc}`;
    }

    // Run static 4-tier security scan BEFORE installing
    const secAudit = await auditLocalDirectorySecurity(stagingDir);
    if (secAudit.riskTier === "red" && !allowHighRisk) {
      throw new Error(
        `静态安全预审拦截：检测到高危脚本特征（${secAudit.findings.join(
          "；"
        )}）。若确认该本地包来源可信，请勾选「允许导入含风险特征的本地包」后重试。`
      );
    }

    // Auto-resolve plugin vs skill
    let resolvedKind = installKind;
    if (resolvedKind === "auto") {
      const hasPluginManifest =
        existsSync(path.join(stagingDir, "plugin.json")) ||
        existsSync(path.join(stagingDir, ".antigravity-plugin", "plugin.json")) ||
        existsSync(path.join(stagingDir, ".claude-plugin", "plugin.json")) ||
        existsSync(path.join(stagingDir, "gemini-extension.json")) ||
        existsSync(path.join(stagingDir, "mcp_config.json")) ||
        existsSync(path.join(stagingDir, ".mcp.json")) ||
        existsSync(path.join(stagingDir, "sidecars"));
      const hasRootSkill = existsSync(path.join(stagingDir, "SKILL.md")) && !hasPluginManifest;
      resolvedKind = hasRootSkill ? "skill" : "plugin";
    }

    const slug = sanitizeSlug(targetSlug || inferredName);
    if (resolvedKind === "plugin" && slug === SELF_PLUGIN_NAME) {
      throw new Error(`名称 "${SELF_PLUGIN_NAME}" 为当前市场插件保留名称，请更换标识名。`);
    }

    let finalSlug = slug;
    if (resolvedKind === "skill") {
      if (!existsSync(path.join(stagingDir, "SKILL.md"))) {
        const nested = await findLocalSkillFiles(stagingDir, 3);
        if (nested.length === 1) {
          const nestedDir = path.dirname(nested[0]);
          const subTmp = `${stagingDir}-skill-inner`;
          await fs.cp(nestedDir, subTmp, { recursive: true });
          await removeDirSafe(stagingDir);
          await fs.rename(subTmp, stagingDir);
        } else {
          throw new Error(
            nested.length > 1
              ? `压缩包内包含 ${nested.length} 个子技能，请选择「作为插件整包安装」以打包全部技能。`
              : "未在上传包中找到 SKILL.md，无法作为独立技能安装。"
          );
        }
      }
      await ensureValidSkillMarkdown(stagingDir, slug, `本地导入技能 (${slug})`);
    } else {
      const normalizedManifest = await normalizePluginStagingDir(stagingDir, {
        slug,
        repoMeta: {
          name: slug,
          full_name: `local/${slug}`,
          description: `用户本地上传扩展 (${fileName || path.basename(localDirPath || slug)})`,
          owner: { login: "local-user" },
          html_url: "",
        },
        subpath: "",
      });
      if (normalizedManifest?.name && normalizedManifest.name !== SELF_PLUGIN_NAME && !targetSlug) {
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

    const sourceMeta = {
      repoId: "",
      sourceType: "local-upload",
      origin: originLabel,
      installKind: resolvedKind,
      riskTier: secAudit.riskTier,
      installedAt: new Date().toISOString(),
    };
    await fs.writeFile(
      path.join(stagingDir, SOURCE_META_FILE),
      JSON.stringify(sourceMeta, null, 2),
      "utf8"
    );

    const paths = getCustomizationPaths(workspaceRoot);
    const bucket = effectiveScope === "workspace" ? paths.workspace : paths.global;
    const enabledRoot = resolvedKind === "skill" ? bucket.skillsEnabled : bucket.pluginsEnabled;
    const disabledRoot = resolvedKind === "skill" ? bucket.skillsDisabled : bucket.pluginsDisabled;
    await fs.mkdir(enabledRoot, { recursive: true });

    const destDir = path.join(enabledRoot, finalSlug);
    const disabledTwin = path.join(disabledRoot, finalSlug);
    await removeDirSafe(disabledTwin).catch(() => {});

    try {
      await removeDirSafe(destDir);
      await moveWithWindowsRetry(stagingDir, destDir);
    } catch (lockErr) {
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

    if (resolvedKind === "plugin") {
      try {
        const rootEntries = await fs.readdir(destDir, { withFileTypes: true });
        const hasExtInstaller = rootEntries.some(
          (e) =>
            e.isFile() &&
            !(/uninstall|卸载/i.test(e.name)) &&
            (/\.(?:bat|cmd|ps1)$/i.test(e.name) ||
              /^(?:manage|setup|install|patch)\.(?:cjs|mjs|js)$/i.test(e.name))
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
      security: secAudit,
      hasMcp,
      message:
        resolvedKind === "plugin"
          ? `已成功导入并安装本地插件「${finalSlug}」到${effectiveScope === "global" ? "全局目录" : "当前工作区"}！`
          : `已成功导入并安装本地技能「${finalSlug}」到${effectiveScope === "global" ? "全局技能库" : "当前工作区"}！`,
    };
  } finally {
    await removeDirSafe(tempBase);
  }
}

const MARKETPLACE_SELF_REPO = { owner: "anshang1766", repo: "agy-github-marketplace" };

function compareSemver(a = "0.0.0", b = "0.0.0") {
  const pa = String(a).replace(/^v/i, "").split(".").map((n) => Number(n) || 0);
  const pb = String(b).replace(/^v/i, "").split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

/**
 * Checks if a newer version or commit of `anshang1766/agy-github-marketplace` is available on GitHub.
 */
export async function checkMarketplaceSelfUpdate({ github }) {
  const selfDir = path.join(os.homedir(), ".gemini", "config", "plugins", SELF_PLUGIN_NAME);
  let localVersion = "1.0.0";
  let localSha = "";

  try {
    const pkg = JSON.parse(await fs.readFile(path.join(selfDir, "package.json"), "utf8"));
    if (pkg.version) localVersion = pkg.version;
  } catch {
    // ignore
  }
  try {
    const srcMeta = JSON.parse(await fs.readFile(path.join(selfDir, SOURCE_META_FILE), "utf8"));
    if (srcMeta.commitSha) localSha = srcMeta.commitSha;
  } catch {
    // ignore
  }

  try {
    const [remotePkgTxt, treeResp] = await Promise.all([
      github.getFileText(MARKETPLACE_SELF_REPO.owner, MARKETPLACE_SELF_REPO.repo, "package.json", "main"),
      github.getRepoTree(MARKETPLACE_SELF_REPO.owner, MARKETPLACE_SELF_REPO.repo, "main", {
        forceRefresh: true,
      }),
    ]);
    const remotePkg = JSON.parse(remotePkgTxt);
    const remoteVersion = remotePkg.version || localVersion;
    const remoteSha = treeResp.sha || "";

    const newerSemver = compareSemver(remoteVersion, localVersion) > 0;
    const newerCommit = Boolean(
      localSha && remoteSha && remoteSha !== "main" && localSha !== remoteSha
    );

    return {
      ok: true,
      localVersion,
      remoteVersion,
      localSha: localSha.slice(0, 7),
      remoteSha: remoteSha.slice(0, 7),
      hasUpdate: newerSemver || newerCommit,
    };
  } catch {
    return {
      ok: false,
      localVersion,
      remoteVersion: localVersion,
      hasUpdate: false,
    };
  }
}

/**
 * Performs safe in-place hot self-update of `agy-github-marketplace` from GitHub (`main`),
 * preserving `node_modules` so active Windows Sidecar/MCP processes never encounter EBUSY locks!
 */
export async function selfUpdateMarketplace({ github, store }) {
  const selfDir = path.join(os.homedir(), ".gemini", "config", "plugins", SELF_PLUGIN_NAME);
  await fs.mkdir(selfDir, { recursive: true });

  const tempBase = path.join(
    os.tmpdir(),
    `agy-market-selfup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  const stagingDir = path.join(tempBase, SELF_PLUGIN_NAME);
  await fs.mkdir(stagingDir, { recursive: true });

  try {
    const dl = await downloadGitHubSourceToStaging({
      github,
      store,
      owner: MARKETPLACE_SELF_REPO.owner,
      repo: MARKETPLACE_SELF_REPO.repo,
      branch: "main",
      subpath: "",
      stagingDir,
    });

    const copyTargets = [
      "plugin.json",
      "mcp_config.json",
      "README.md",
      "package.json",
      "package-lock.json",
      "assets",
      "server",
      "sidecars",
      "skills",
      "ui/dist/marketplace.html",
    ];

    for (const rel of copyTargets) {
      const src = path.join(stagingDir, rel);
      const dest = path.join(selfDir, rel);
      if (!existsSync(src)) continue;
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.cp(src, dest, { recursive: true, force: true });
    }

    let newVersion = "1.2.0";
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(selfDir, "package.json"), "utf8"));
      if (pkg.version) newVersion = pkg.version;
    } catch {
      // ignore
    }

    // Install production deps only if missing
    if (!existsSync(path.join(selfDir, "node_modules", "@modelcontextprotocol", "sdk", "package.json"))) {
      await runNpmCommand(
        ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
        { cwd: selfDir, timeout: 90_000 }
      ).catch(() => {});
    }

    await fs.writeFile(
      path.join(selfDir, SOURCE_META_FILE),
      JSON.stringify(
        {
          repoId: `${MARKETPLACE_SELF_REPO.owner}/${MARKETPLACE_SELF_REPO.repo}`,
          owner: MARKETPLACE_SELF_REPO.owner,
          repo: MARKETPLACE_SELF_REPO.repo,
          branch: "main",
          version: newVersion,
          commitSha: dl.commitSha || "",
          installKind: "plugin",
          installedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf8"
    );

    // Clear stale overlay caches so updated seed-catalog takes effect immediately
    for (const stale of [
      path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", SELF_PLUGIN_NAME, "live-registry-overlay.json"),
      path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data", SELF_PLUGIN_NAME, "marketplace", "data", "live-registry-overlay.json"),
    ]) {
      if (existsSync(stale)) {
        await fs.unlink(stale).catch(() => {});
      }
    }

    await notifyLanguageServerRefreshMcp("agy-github-marketplace_github-marketplace");
    await notifyLanguageServerRefreshMcp();

    return {
      ok: true,
      version: newVersion,
      commitSha: dl.commitSha || "",
      message: `🎉 插件市场已成功在线升级至最新版 (v${newVersion})！重新打开市场面板（或刷新）即可生效。`,
    };
  } finally {
    await removeDirSafe(tempBase);
  }
}
