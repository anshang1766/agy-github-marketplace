#!/usr/bin/env node
/**
 * Standalone local HTTP preview server for testing & browser access (`npm run start:web`).
 */

import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMarketplaceService } from "./lib/service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.resolve(__dirname, "../ui/dist/marketplace.html");
const PORT = Number(process.env.PORT || 18765);

const service = createMarketplaceService({
  resolveWorkspaceRoots: async () => [process.cwd()],
});

await service.init();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    try {
      const html = await fs.readFile(HTML_PATH, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`UI not built yet. Run npm run build:ui first. (${err.message})`);
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/preload.js") {
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end("/* standalone mode - no sidecar preload needed */");
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tool") {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", async () => {
      try {
        const { name, arguments: toolArgs } = JSON.parse(raw || "{}");
        const result = await service.dispatchAppTool(name, toolArgs || {});
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err.message || String(err) }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[agy-github-marketplace] Web preview running at http://127.0.0.1:${PORT}`);
});
