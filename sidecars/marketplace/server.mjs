/**
 * Antigravity Aux Pane Sidecar host for GitHub Plugin & Skill Marketplace.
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

await service.init();

const app = new SidecarApp();

app.page("/", async () => {
  const html = await fs.readFile(HTML_PATH, "utf8");
  return new Response(html, { contentType: "text/html; charset=utf-8" });
});

app.api(
  "/api/tool",
  async (payload) => {
    const name = payload?.name;
    const args = payload?.arguments || {};
    return service.dispatchAppTool(name, args);
  },
  "POST"
);

await app.run();
