#!/usr/bin/env node
/**
 * Builds `server/data/seed-catalog.json` by aggregating:
 * 1. Public Antigravity Plugin Registry (`https://domush.github.io/antigravity-plugin-registry/index.json` — 500+ plugins)
 * 2. Bilingual curated descriptions & additional repos from `biTQ-m/awesome-antigravity-plugins` (`README_CN.md`)
 * 3. Individual standalone `SKILL.md` packages from top open-source Skill Vaults
 *    (`anthropics/skills`, `obra/superpowers`, `mattpocock/skills`, `vercel-labs/agent-skills`,
 *     `supabase/agent-skills`, `cloudflare/skills`, `huggingface/skills`, `trailofbits/skills`,
 *     `remotion-dev/skills`, `expo/skills`, `rmyndharis/antigravity-skills`)
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseFrontmatter, sanitizeSlug } from "../server/lib/repo-scanner.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_FILE = path.join(ROOT, "server", "data", "seed-catalog.json");

const SKILL_VAULTS = [
  { repoId: "anthropics/skills", stars: 38500, category: "official-skills", tag: "Anthropic官方", maxSkills: 50 },
  { repoId: "obra/superpowers", stars: 14800, category: "workflow-dev", tag: "工程工作流", maxSkills: 50 },
  { repoId: "vercel-labs/agent-skills", stars: 16200, category: "frontend-ui", tag: "Vercel前端", maxSkills: 50 },
  { repoId: "mattpocock/skills", stars: 4300, category: "workflow-dev", tag: "TypeScript工程", maxSkills: 50 },
  { repoId: "huggingface/skills", stars: 3600, category: "ai-data", tag: "HuggingFace AI", maxSkills: 40 },
  { repoId: "trailofbits/skills", stars: 3000, category: "security-ops", tag: "安全审计", maxSkills: 40 },
  { repoId: "supabase/agent-skills", stars: 2900, category: "backend-cloud", tag: "Supabase数据库", maxSkills: 40 },
  { repoId: "cloudflare/skills", stars: 2500, category: "backend-cloud", tag: "Cloudflare云", maxSkills: 40 },
  { repoId: "remotion-dev/skills", stars: 2200, category: "frontend-ui", tag: "视频动效", maxSkills: 30 },
  { repoId: "expo/skills", stars: 1900, category: "frontend-ui", tag: "ReactNative移动", maxSkills: 30 },
  { repoId: "rmyndharis/antigravity-skills", stars: 2250, category: "antigravity-skills", tag: "反重力技能库", maxSkills: 180 },
];

function inferCategory({ id = "", name = "", summary = "", tags = [], components = [], hasSidebarUi = false }) {
  const hay = `${id} ${name} ${summary} ${tags.join(" ")}`.toLowerCase();
  if (hasSidebarUi || hay.includes("sidecar") || hay.includes("mcp-app") || hay.includes("hud") || hay.includes("statusline") || hay.includes("context") || hay.includes("quota") || hay.includes("monitor") || hay.includes("dashboard")) {
    return "ui-monitor";
  }
  if (hay.includes("react") || hay.includes("vue") || hay.includes("css") || hay.includes("tailwind") || hay.includes("ui") || hay.includes("frontend") || hay.includes("design") || hay.includes("figma") || hay.includes("browser") || hay.includes("playwright")) {
    return "frontend-ui";
  }
  if (hay.includes("security") || hay.includes("audit") || hay.includes("vuln") || hay.includes("guard") || hay.includes("auth") || hay.includes("安全")) {
    return "security-ops";
  }
  if (hay.includes("sql") || hay.includes("postgres") || hay.includes("supabase") || hay.includes("docker") || hay.includes("cloud") || hay.includes("aws") || hay.includes("k8s") || hay.includes("deploy") || hay.includes("api") || hay.includes("server")) {
    return "backend-cloud";
  }
  if (hay.includes("ml") || hay.includes("llm") || hay.includes("model") || hay.includes("rag") || hay.includes("embedding") || hay.includes("python") || hay.includes("data") || hay.includes("jupyter") || hay.includes("pdf") || hay.includes("docx") || hay.includes("xlsx") || hay.includes("office")) {
    return "ai-data";
  }
  if (components.includes("mcp_stdio") || components.includes("mcp_remote") || hay.includes("mcp")) {
    return "mcp-connectors";
  }
  return "workflow-dev";
}

function mapRegistryRisk(sec, components = []) {
  if (components.includes("hooks")) return "yellow";
  if (components.includes("mcp_stdio") || components.includes("mcp_remote")) return "blue";
  if (sec?.riskTier === "low") return "green";
  if (sec?.riskTier === "high") return "yellow";
  return "green";
}

async function fetchAwesomeChineseDescriptions(tmpRoot) {
  const cnMap = new Map();
  const dir = path.join(tmpRoot, "awesome");
  try {
    await execFileAsync("git", ["clone", "--depth", "1", "https://github.com/biTQ-m/awesome-antigravity-plugins.git", dir], {
      timeout: 35_000,
    });
    const text = await fs.readFile(path.join(dir, "README_CN.md"), "utf8");
    const re = /([🛡️🟢🔵🟡🔴])?\s*\*\*\[([^\]]+)\]\(https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\)\*\*\s*[—-]\s*([^\r\n]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const badge = m[1] || "";
      const title = m[2].trim();
      const repoId = m[3].trim();
      const desc = m[4].replace(/`([^`]+)`/g, "$1").trim();
      if (badge === "🔴") continue; // skip broken/alert repos
      cnMap.set(repoId.toLowerCase(), { repoId, title, desc });
    }
    console.log(`[seed] Extracted ${cnMap.size} Chinese curated entries from awesome-antigravity-plugins`);
  } catch (err) {
    console.warn("[seed] Warning fetching awesome-antigravity-plugins:", err.message);
  }
  return cnMap;
}

async function fetchRegistryPlugins(cnMap) {
  console.log("[seed] Fetching public Antigravity plugin registry index.json...");
  const [idxRes, denyRes] = await Promise.all([
    fetch("https://domush.github.io/antigravity-plugin-registry/index.json", { signal: AbortSignal.timeout(20_000) }),
    fetch("https://domush.github.io/antigravity-plugin-registry/denylist.json", { signal: AbortSignal.timeout(10_000) }).catch(() => null),
  ]);
  const idx = await idxRes.json();
  const deny = denyRes && denyRes.ok ? await denyRes.json() : { blockedRepos: [] };
  const blocked = new Set((deny.blockedRepos || []).map((x) => String(x).toLowerCase()));
  // Also exclude self / other marketplace wrappers to avoid recursive clutter
  blocked.add("agy-github-marketplace");

  const pluginsMap = new Map();

  for (const p of idx.plugins || []) {
    const repoId = p.id;
    if (!repoId || blocked.has(repoId.toLowerCase())) continue;
    const [owner, repo] = repoId.split("/");
    const cnHit = cnMap.get(repoId.toLowerCase());
    const comps = p.surface?.components || [];
    const hasSidebarUi = Boolean(p.surface?.hasSidebarUi);
    const summary = cnHit?.desc || p.summary || "Antigravity 社区扩展插件";
    const displayName = cnHit?.title?.replace(/\s*\(`[^`]+`\)\s*$/, "") || p.name || repo;
    const category = inferCategory({
      id: repoId,
      name: displayName,
      summary,
      tags: p.tags || [],
      components: comps,
      hasSidebarUi,
    });

    pluginsMap.set(repoId.toLowerCase(), {
      uid: `plugin:${repoId}`,
      kind: "plugin",
      repoId,
      owner,
      repo,
      subpath: "",
      slug: sanitizeSlug(p.pluginName || repo),
      displayName,
      description: summary.slice(0, 220),
      stars: p.stats?.stars || (cnHit ? 25 : 0),
      updatedAt: p.stats?.pushedAt || p.release?.publishedAt || "",
      category,
      riskTier: mapRegistryRisk(p.security, comps),
      hasUi: hasSidebarUi,
      components: comps,
      tags: (p.tags || []).slice(0, 4),
      curated: Boolean(cnHit),
    });
  }

  // Add any curated awesome-antigravity-plugins entries not yet in registry
  for (const [lowerKey, cn] of cnMap.entries()) {
    if (pluginsMap.has(lowerKey)) continue;
    const [owner, repo] = cn.repoId.split("/");
    if (!owner || !repo) continue;
    const hasUi = /Sidecar|MCP App|HUD|面板|状态栏/i.test(cn.desc);
    const comps = [];
    if (/Skill/i.test(cn.desc)) comps.push("skills");
    if (/MCP/i.test(cn.desc)) comps.push("mcp_stdio");
    if (/Hook/i.test(cn.desc)) comps.push("hooks");
    if (/Rules/i.test(cn.desc)) comps.push("rules");

    pluginsMap.set(lowerKey, {
      uid: `plugin:${cn.repoId}`,
      kind: "plugin",
      repoId: cn.repoId,
      owner,
      repo,
      subpath: "",
      slug: sanitizeSlug(repo),
      displayName: cn.title.replace(/`([^`]+)`/g, "$1"),
      description: cn.desc.slice(0, 220),
      stars: 30,
      updatedAt: "",
      category: inferCategory({ id: cn.repoId, name: cn.title, summary: cn.desc, hasSidebarUi: hasUi, components: comps }),
      riskTier: comps.includes("hooks") ? "yellow" : comps.includes("mcp_stdio") || hasUi ? "blue" : "green",
      hasUi,
      components: comps,
      tags: ["精选收录"],
      curated: true,
    });
  }

  console.log(`[seed] Total merged Antigravity plugins: ${pluginsMap.size}`);
  return [...pluginsMap.values()];
}

async function harvestStandaloneSkills(tmpRoot) {
  const allSkills = [];
  const seenSkillKeys = new Set();

  for (const vault of SKILL_VAULTS) {
    const [owner, repo] = vault.repoId.split("/");
    const cloneDir = path.join(tmpRoot, `vault_${owner}_${repo}`);
    console.log(`[seed] Cloning skill vault ${vault.repoId}...`);
    try {
      await execFileAsync(
        "git",
        ["clone", "--depth", "1", `https://github.com/${vault.repoId}.git`, cloneDir],
        { timeout: 60_000 }
      );

      // Walk cloneDir to find SKILL.md files
      const foundFiles = [];
      async function walk(curr, rel = "", depth = 0) {
        if (depth > 4) return;
        const entries = await fs.readdir(curr, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.name === ".git" || ent.name === "node_modules") continue;
          const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
          const full = path.join(curr, ent.name);
          if (ent.isFile() && ent.name === "SKILL.md") {
            foundFiles.push({ full, subpath: rel });
          } else if (ent.isDirectory()) {
            await walk(full, nextRel, depth + 1);
          }
        }
      }
      await walk(cloneDir);

      let countForVault = 0;
      for (const sf of foundFiles) {
        if (countForVault >= vault.maxSkills) break;
        const raw = await fs.readFile(sf.full, "utf8").catch(() => "");
        const { attributes } = parseFrontmatter(raw);
        const folderName = sf.subpath ? sf.subpath.split("/").pop() : repo;
        const slug = sanitizeSlug(attributes.name || folderName);
        const uid = `skill:${vault.repoId}#${sf.subpath}`;
        if (seenSkillKeys.has(uid)) continue;
        seenSkillKeys.add(uid);

        const desc =
          (attributes.description || "").trim() ||
          `来自 ${vault.repoId} 的 ${slug} 专业技能包`;

        const cat = inferCategory({
          id: vault.repoId,
          name: slug,
          summary: desc,
          tags: [vault.tag],
        });

        allSkills.push({
          uid,
          kind: "skill",
          repoId: vault.repoId,
          owner,
          repo,
          subpath: sf.subpath,
          slug,
          displayName: attributes.name || folderName,
          description: desc.slice(0, 200),
          stars: vault.stars,
          updatedAt: "",
          category: cat,
          riskTier: "green",
          hasUi: false,
          components: ["skills"],
          tags: [vault.tag, "Skill"],
          curated: true,
        });
        countForVault++;
      }
      console.log(`[seed]   -> Harvested ${countForVault} skills from ${vault.repoId}`);
      await fs.rm(cloneDir, { recursive: true, force: true }).catch(() => {});
    } catch (err) {
      console.warn(`[seed] Failed harvesting ${vault.repoId}:`, err.message);
    }
  }

  // Also add multi-plugin vault cards (like anthropics/claude-plugins-official)
  allSkills.unshift({
    uid: "vault:anthropics/claude-plugins-official",
    kind: "plugin-vault",
    repoId: "anthropics/claude-plugins-official",
    owner: "anthropics",
    repo: "claude-plugins-official",
    subpath: "",
    slug: "claude-plugins-official",
    displayName: "Anthropic Official Plugins 合集 (50+ 子插件)",
    description: "Anthropic 官方维护的多插件与 MCP 连接器仓库，点击「解析选装」可单独选择任意官方子插件自动转换为反重力原生插件安装。",
    stars: 9600,
    updatedAt: "",
    category: "mcp-connectors",
    riskTier: "blue",
    hasUi: false,
    components: ["skills", "mcp_stdio", "hooks"],
    tags: ["官方插件源", "多子插件选装"],
    curated: true,
  });

  return allSkills;
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-seed-build-"));
try {
  const cnMap = await fetchAwesomeChineseDescriptions(tmpRoot);
  const plugins = await fetchRegistryPlugins(cnMap);
  const skills = await harvestStandaloneSkills(tmpRoot);

  // Sort items: curated & higher stars first so top pages look amazing immediately
  const combined = [...plugins, ...skills].sort((a, b) => {
    const scoreA = (a.curated ? 50 : 0) + (a.hasUi ? 30 : 0) + Math.min(a.stars, 5000) / 25;
    const scoreB = (b.curated ? 50 : 0) + (b.hasUi ? 30 : 0) + Math.min(b.stars, 5000) / 25;
    return scoreB - scoreA;
  });

  const payload = {
    generatedAt: new Date().toISOString(),
    counts: {
      total: combined.length,
      plugins: plugins.length,
      skills: skills.length,
    },
    items: combined,
  };

  await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
  const jsonText = JSON.stringify(payload);
  await fs.writeFile(OUT_FILE, jsonText, "utf8");
  console.log(
    `[seed] ✅ Wrote ${OUT_FILE}: ${combined.length} items (${plugins.length} plugins + ${skills.length} skills), ${(
      Buffer.byteLength(jsonText, "utf8") / 1024
    ).toFixed(1)} KB`
  );
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
