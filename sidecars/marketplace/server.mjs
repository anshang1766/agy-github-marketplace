/**
 * Antigravity Aux Pane Sidecar Host for GitHub Plugin & Skill Marketplace.
 * Also maintains the authenticated 127.0.0.1 loopback fallback bridge so restored
 * global tabs never experience MCP connection timeouts.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SidecarApp, Response } from "sidecar_sdk";
import {
  ensureLocalLoopbackBridge,
  getSharedPluginDataDir,
} from "../../server/lib/local-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.resolve(__dirname, "../../ui/dist/marketplace.html");
const SHARED_PLUGIN_DATA_DIR = getSharedPluginDataDir();

let cachedSidecarHtml = "";
let cachedMtimeMs = 0;

function injectSidecarPreload(rawHtml) {
  const tag = '<script>window.__AGY_SIDECAR__=true;</script>\n  <script src="/preload.js"></script>';
  if (rawHtml.includes('window.__AGY_SIDECAR__=true')) {
    return rawHtml;
  }
  return rawHtml.replace("<head>", `<head>\n  ${tag}`);
}

async function getHtml() {
  try {
    const st = await fs.stat(HTML_PATH);
    if (cachedSidecarHtml && st.mtimeMs === cachedMtimeMs) {
      return cachedSidecarHtml;
    }
    const txt = await fs.readFile(HTML_PATH, "utf8");
    cachedSidecarHtml = injectSidecarPreload(txt);
    cachedMtimeMs = st.mtimeMs;
    return cachedSidecarHtml;
  } catch {
    if (cachedSidecarHtml) return cachedSidecarHtml;
    const txt = await fs.readFile(HTML_PATH, "utf8");
    return injectSidecarPreload(txt);
  }
}

getHtml().catch(() => {});

let servicePromise = null;
function getService() {
  if (!servicePromise) {
    servicePromise = (async () => {
      const { createMarketplaceService } = await import("../../server/lib/service.mjs");
      const svc = createMarketplaceService({
        dataDir: SHARED_PLUGIN_DATA_DIR,
      });
      await svc.init();
      return svc;
    })().catch((err) => {
      servicePromise = null;
      console.error("[agy-github-marketplace/sidecar] Service init failed:", err);
      throw err;
    });
  }
  return servicePromise;
}

const app = new SidecarApp();

app.page("/", async () => {
  const html = await getHtml();
  return new Response(html, { contentType: "text/html; charset=utf-8" });
});

app.api(
  "/api/bootstrap",
  async (query = {}) => {
    const service = await getService();
    return service.getBootstrap({
      workspaceRoot: typeof query?.workspaceRoot === "string" ? query.workspaceRoot : "",
      initialTab: typeof query?.initialTab === "string" ? query.initialTab : "featured",
      initialQuery: typeof query?.initialQuery === "string" ? query.initialQuery : "",
    });
  },
  "GET"
);

app.api(
  "/api/tool",
  async (payload) => {
    try {
      const service = await getService();
      const name = payload?.name;
      const args = payload?.arguments || {};
      const res = await service.dispatchAppTool(name, args);
      if (name === "mp_self_update") {
        cachedMtimeMs = 0;
      }
      return res;
    } catch (err) {
      console.error(`[agy-github-marketplace/sidecar] /api/tool (${payload?.name}) error:`, err);
      return new Response(
        JSON.stringify({ error: err?.message || String(err) }),
        { status: 500, contentType: "application/json; charset=utf-8" }
      );
    }
  },
  "POST"
);

setImmediate(() => {
  getService().catch((err) => {
    console.error("[agy-github-marketplace/sidecar] Warmup error:", err);
  });
  ensureLocalLoopbackBridge({
    getService,
    dataDir: SHARED_PLUGIN_DATA_DIR,
    onSelfUpdate: () => {
      cachedMtimeMs = 0;
    },
  }).catch(() => {});
});

await app.run();
