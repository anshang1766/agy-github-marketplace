#!/usr/bin/env node
/**
 * Bundles `ui/src/app.js` + `@modelcontextprotocol/ext-apps` + `ui/src/styles.css`
 * into a single self-contained HTML file (`ui/dist/marketplace.html`) compliant with
 * Antigravity MCP App strict CSP (`default-src 'none'`, inline JS & CSS allowed).
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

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
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>反重力 GitHub 插件与技能市场</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="app"></div>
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
