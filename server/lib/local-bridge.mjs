/**
 * Localhost-only (`127.0.0.1`) authenticated HTTP fallback bridge for Marketplace UI.
 *
 * Ensures that even if Antigravity restores an orphaned `ui://` tab across restarts where
 * the outer frame does not reply to MCP App `ui/initialize` (`MCP error -32001`), the UI
 * seamlessly falls back within 1.5s to `127.0.0.1` instead of ever getting stuck!
 *
 * Security:
 * - Binds strictly to `127.0.0.1` (never exposed to network interfaces).
 * - Requires a fresh 256-bit random `X-Agy-Bridge-Key` secret stored in `plugin_data` (0o600),
 *   preventing drive-by localhost CSRF from untrusted browser tabs.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

export const BRIDGE_CANDIDATE_PORTS = [18791, 18792, 18793];
export const BRIDGE_CONNECT_DOMAINS = BRIDGE_CANDIDATE_PORTS.map(
  (p) => `http://127.0.0.1:${p}`
);

export function getSharedPluginDataDir(explicitDir = "") {
  if (explicitDir && explicitDir.trim() && !explicitDir.includes("${")) {
    return path.resolve(explicitDir);
  }
  return path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "plugin_data",
    "agy-github-marketplace"
  );
}

export function getBridgeInfoPath(dataDir = "") {
  return path.join(getSharedPluginDataDir(dataDir), "local-bridge.json");
}

export async function readActiveBridgeInfo(dataDir = "") {
  const infoPath = getBridgeInfoPath(dataDir);
  try {
    if (!existsSync(infoPath)) return null;
    const parsed = JSON.parse(await fs.readFile(infoPath, "utf8"));
    if (
      parsed &&
      typeof parsed.url === "string" &&
      parsed.url.startsWith("http://127.0.0.1:") &&
      typeof parsed.bridgeKey === "string" &&
      parsed.bridgeKey.length >= 32
    ) {
      return { url: parsed.url, bridgeKey: parsed.bridgeKey };
    }
  } catch {
    // ignore
  }
  return null;
}

async function probeBridgeAlive(info) {
  if (!info?.url || !info?.bridgeKey) return false;
  try {
    const res = await fetch(`${info.url}/api/health`, {
      method: "GET",
      headers: { "X-Agy-Bridge-Key": info.bridgeKey },
      signal: AbortSignal.timeout(450),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function safeTimingEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function ensureLocalLoopbackBridge({ getService, dataDir = "", onSelfUpdate } = {}) {
  const existing = await readActiveBridgeInfo(dataDir);
  if (existing && (await probeBridgeAlive(existing))) {
    return existing;
  }

  const sharedDir = getSharedPluginDataDir(dataDir);
  await fs.mkdir(sharedDir, { recursive: true });
  const bridgeKey = crypto.randomBytes(24).toString("hex");

  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Agy-Bridge-Key",
    "Cache-Control": "no-store",
  };

  for (const port of BRIDGE_CANDIDATE_PORTS) {
    const srv = http.createServer(async (req, res) => {
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }

      const providedKey = req.headers["x-agy-bridge-key"];
      if (!safeTimingEqual(typeof providedKey === "string" ? providedKey : "", bridgeKey)) {
        res.writeHead(401, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unauthorized bridge key" }));
        return;
      }

      if (req.method === "GET" && req.url?.startsWith("/api/health")) {
        res.writeHead(200, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === "POST" && req.url?.startsWith("/api/tool")) {
        let rawBody = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          if (rawBody.length < 36 * 1024 * 1024) {
            rawBody += chunk;
          }
        });
        req.on("end", async () => {
          try {
            const payload = rawBody ? JSON.parse(rawBody) : {};
            const service = await getService();
            const result = await service.dispatchAppTool(payload?.name, payload?.arguments || {});
            if (payload?.name === "mp_self_update" && typeof onSelfUpdate === "function") {
              onSelfUpdate();
            }
            res.writeHead(200, {
              ...corsHeaders,
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(JSON.stringify(result ?? {}));
          } catch (err) {
            res.writeHead(500, {
              ...corsHeaders,
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(JSON.stringify({ error: err?.message || String(err) }));
          }
        });
        return;
      }

      res.writeHead(404, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    const bound = await new Promise((resolve) => {
      srv.once("error", () => resolve(false));
      srv.listen(port, "127.0.0.1", () => resolve(true));
    });

    if (bound) {
      srv.unref?.();
      const info = { url: `http://127.0.0.1:${port}`, bridgeKey };
      await fs
        .writeFile(getBridgeInfoPath(dataDir), JSON.stringify(info, null, 2), {
          encoding: "utf8",
          mode: 0o600,
        })
        .catch(() => {});
      return info;
    }
  }

  return readActiveBridgeInfo(dataDir);
}
