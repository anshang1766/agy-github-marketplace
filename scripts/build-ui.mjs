#!/usr/bin/env node
/**
 * Bundles `ui/src/app.js` + `@modelcontextprotocol/ext-apps` + `ui/src/styles.css`
 * into a single self-contained HTML file (`ui/dist/marketplace.html`) compliant with
 * Antigravity MCP App strict CSP (`default-src 'none'`, inline JS & CSS allowed)
 * and Antigravity Localhost Sidecar (`http://127.0.0.1:<port>/`).
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { renderBootStageHtml } from "../ui/src/boot-template.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ENTRY_JS = path.join(ROOT, "ui", "src", "app.js");
const STYLES_CSS = path.join(ROOT, "ui", "src", "styles.css");
const OUT_DIR = path.join(ROOT, "ui", "dist");
const OUT_HTML = path.join(OUT_DIR, "marketplace.html");

const result = await esbuild.build({
  entryPoints: [ENTRY_JS],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  charset: "utf8",
  minify: true,
  write: false,
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const cssCode = await fs.readFile(STYLES_CSS, "utf8");

const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark" style="background:#0f1117;color:#eef2ff">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>反重力 GitHub 插件与技能市场</title>
  <style>${cssCode}</style>
</head>
<body style="margin:0;background:#0f1117;color:#eef2ff">
  <div id="app">
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-row">
          <div class="brand">
            <div class="brand-logo">⚡</div>
            <div>
              <span class="brand-title">反重力 GitHub 插件市场</span>
            </div>
          </div>
          <div class="topbar-actions">
            <select id="header-scope-select" class="scope-select" title="选择一键安装的目标范围">
              <option value="global" selected>安装到: 全局 (~/.gemini/config)</option>
            </select>
            <button class="pill-stat" id="header-quota-pill" title="点击打开设置">免配额就绪</button>
            <button class="btn btn-sm" id="header-refresh-btn" title="刷新状态">↻</button>
          </div>
        </div>
        <nav class="nav-tabs">
          <button class="nav-tab active" data-tab="featured">🔥 扩展广场 <span id="tab-count-featured" class="tab-count">1263</span></button>
          <button class="nav-tab" data-tab="daily">✨ 每日推荐 <span id="tab-count-daily" class="tab-count tab-count-hot">🔥48</span></button>
          <button class="nav-tab" data-tab="search">🔍 GitHub 全网搜索</button>
          <button class="nav-tab" data-tab="inspect">📦 仓库解析直装</button>
          <button class="nav-tab" data-tab="upload">📤 上传与投稿</button>
          <button class="nav-tab" data-tab="installed">🧩 已安装管理 <span id="tab-count-installed" class="tab-count">...</span></button>
          <button class="nav-tab" data-tab="settings">⚙️ 设置与加速</button>
        </nav>
      </header>
      <main class="main-content">
        ${renderBootStageHtml({ initialPct: 10 })}
      </main>
    </div>
  </div>
  <div id="modal-root"></div>
  <div id="toast-root" class="toast-container"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

await fs.mkdir(OUT_DIR, { recursive: true });
await fs.writeFile(OUT_HTML, html, "utf8");

const sizeKb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
console.log(`[build:ui] Built single-file MCP App -> ${OUT_HTML} (${sizeKb} KB)`);
