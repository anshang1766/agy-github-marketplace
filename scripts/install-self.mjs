#!/usr/bin/env node
/**
 * Builds the UI bundle and installs `agy-github-marketplace` into
 * `~/.gemini/config/plugins/agy-github-marketplace/` for Google Antigravity.
 */

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  notifyLanguageServerRefreshMcp,
  runNpmCommand,
} from "../server/lib/installer.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const TARGET_DIR = path.join(os.homedir(), ".gemini", "config", "plugins", "agy-github-marketplace");

console.log("[install:global] 1/4 Building single-file MCP App UI...");
await execFileAsync(process.execPath, [path.join(ROOT, "scripts", "build-ui.mjs")], {
  cwd: ROOT,
});

console.log(`[install:global] 2/4 Staging plugin files -> ${TARGET_DIR}`);
await fs.mkdir(TARGET_DIR, { recursive: true });

// Briefly unlink sidecar.json & plugin.json so Antigravity's file watcher cleanly restarts
// the running sidecar process and picks up any updated `sidecar.json` entrypoints live!
for (const markerRel of ["sidecars/marketplace/sidecar.json", "plugin.json"]) {
  const markerPath = path.join(TARGET_DIR, markerRel);
  if (existsSync(markerPath)) {
    await fs.unlink(markerPath).catch(() => {});
  }
}
await new Promise((r) => setTimeout(r, 400));

const itemsToCopy = [
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "package.json",
  "package-lock.json",
  "assets",
  "server",
  "sidecars",
  "skills",
  ["ui/dist/marketplace.html", "ui/dist/marketplace.html"],
];

for (const entry of itemsToCopy) {
  const [srcRel, destRel] = Array.isArray(entry) ? entry : [entry, entry];
  const srcPath = path.join(ROOT, srcRel);
  const destPath = path.join(TARGET_DIR, destRel);
  if (!existsSync(srcPath)) continue;
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  await fs.cp(srcPath, destPath, { recursive: true });
}

const sdkCheckPath = path.join(TARGET_DIR, "node_modules", "@modelcontextprotocol", "sdk", "package.json");
if (!existsSync(sdkCheckPath)) {
  console.log("[install:global] 3/4 Installing production runtime dependencies...");
  await runNpmCommand(
    ["install", "--omit=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"],
    { cwd: TARGET_DIR, timeout: 90_000 }
  );
} else {
  console.log("[install:global] 3/4 Production runtime dependencies already present, skipping npm install.");
}

console.log("[install:global] 4/4 Notifying Antigravity Language Server to refresh MCP servers...");
// Clear stale live-registry-overlay caches so fresh seed-catalog translations take effect immediately
for (const staleOverlay of [
  path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "agy-github-marketplace", "live-registry-overlay.json"),
  path.join(os.homedir(), ".gemini", "antigravity", "sidecar_data", "agy-github-marketplace", "marketplace", "data", "live-registry-overlay.json"),
]) {
  if (existsSync(staleOverlay)) {
    await fs.unlink(staleOverlay).catch(() => {});
  }
}
const refreshed = await notifyLanguageServerRefreshMcp("agy-github-marketplace_github-marketplace");
await notifyLanguageServerRefreshMcp();

// Record source metadata so in-app self-updater knows current installed version & commit
let headSha = "";
try {
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: ROOT });
  headSha = stdout.trim();
} catch {
  // ignore if downloaded as ZIP
}
const pkgJson = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"));
await fs.writeFile(
  path.join(TARGET_DIR, ".agy-market-source.json"),
  JSON.stringify(
    {
      repoId: "anshang1766/agy-github-marketplace",
      owner: "anshang1766",
      repo: "agy-github-marketplace",
      branch: "main",
      version: pkgJson.version || "1.2.0",
      commitSha: headSha,
      installKind: "plugin",
      installedAt: new Date().toISOString(),
    },
    null,
    2
  ),
  "utf8"
);

console.log(
  `[install:global] ✅ Installed successfully at ${TARGET_DIR} (LS MCP refresh: ${
    refreshed ? "notified" : "auto-discovery"
  })`
);
