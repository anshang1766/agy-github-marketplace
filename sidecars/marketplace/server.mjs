/**
 * Antigravity Aux Pane Sidecar host for GitHub Plugin & Skill Marketplace.
 *
 * Serves the HTML shell immediately (<10ms) so the animated Starlight Boot Loader
 * renders on frame 0 while `service.init()` warms the 1,260+ catalog concurrently!
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SidecarApp, Response } from "sidecar_sdk";
import { createMarketplaceService } from "../../server/lib/service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.resolve(__dirname, "../../ui/dist/marketplace.html");

const service = createMarketplaceService({
  dataDir: process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || "",
});

// Start catalog/store warmup concurrently so HTTP port binds immediately!
const initReady = service.init();
let cachedHtml = "";

const app = new SidecarApp();

app.page("/", async () => {
  if (!cachedHtml) {
    cachedHtml = await fs.readFile(HTML_PATH, "utf8");
  }
  return new Response(cachedHtml, { contentType: "text/html; charset=utf-8" });
});

app.api(
  "/api/tool",
  async (payload) => {
    await initReady;
    const name = payload?.name;
    const args = payload?.arguments || {};
    return service.dispatchAppTool(name, args);
  },
  "POST"
);

await app.run();
