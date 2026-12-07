/**
 * Unified 3-Channel Host Bridge supporting:
 * 1. Antigravity Native Sidecar (`window.__AGY_SIDECAR__` / `window.sidecar` on `127.0.0.1`)
 * 2. Antigravity MCP App (`ui://` iframe via `@modelcontextprotocol/ext-apps`)
 * 3. Automatic Authenticated `127.0.0.1` Loopback Fallback (`window.__AGY_LOCAL_BRIDGE__`)
 *    if an orphaned/restored `ui://` tab does not answer `ui/initialize` within 1.5s!
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

export function isSidecarOrLocalHttpMode() {
  if (typeof window === "undefined") return false;
  if (window.__AGY_SIDECAR__ || window.sidecar) return true;
  const proto = window.location.protocol;
  const host = window.location.hostname;
  return (
    (proto === "http:" || proto === "https:") &&
    (host === "127.0.0.1" || host === "localhost")
  );
}

function syncThemeFromContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function detectSidecarThemeFromCssVars(vars) {
  const bg =
    vars?.["--color-background"] ||
    vars?.["--background"] ||
    getComputedStyle(document.documentElement).getPropertyValue("--background").trim();
  if (!bg) return null;
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
  probe.style.color = bg;
  if (!probe.style.color) return null;
  (document.body || document.documentElement).appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  const nums = (resolved.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3) return null;
  const scale = resolved.startsWith("color(") ? 1 : 255;
  const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.58 ? "light" : "dark";
}

function fileUriToLocalPath(uri) {
  if (!uri || typeof uri !== "string") return "";
  if (!uri.startsWith("file://")) return uri;
  try {
    const u = new URL(uri);
    let p = decodeURIComponent(u.pathname || "");
    if (/^\/[A-Za-z]:/.test(p)) {
      p = p.slice(1);
    }
    return p;
  } catch {
    return "";
  }
}

async function parseJsonResponseSafe(res) {
  const raw = await res.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = null;
  }
  if (!res.ok || data?.error) {
    const reason = data?.error || (raw ? raw.slice(0, 140) : `HTTP ${res.status}`);
    const err = new Error(reason);
    err.status = res.status;
    throw err;
  }
  return data || {};
}

export function createMarketplaceBridge({ onInitialData } = {}) {
  // Mode A: Sidecar or Standalone Localhost HTTP Web Mode
  if (isSidecarOrLocalHttpMode()) {
    let detectedWorkspaceRoot = "";

    async function resolveSidecarWorkspaceFast() {
      if (detectedWorkspaceRoot) return detectedWorkspaceRoot;
      if (typeof window.sidecar?.getWorkspaceUris !== "function") return "";
      try {
        const uris = await Promise.race([
          window.sidecar.getWorkspaceUris(),
          new Promise((resolve) => setTimeout(() => resolve([]), 120)),
        ]);
        if (Array.isArray(uris) && uris.length > 0) {
          detectedWorkspaceRoot = fileUriToLocalPath(uris[0]) || "";
        }
      } catch {
        // ignore
      }
      return detectedWorkspaceRoot;
    }

    async function callSidecarTool(name, args = {}) {
      const wsRoot = await resolveSidecarWorkspaceFast();
      const enrichedArgs =
        wsRoot && !args.workspaceRoot ? { ...args, workspaceRoot: wsRoot } : args;

      const fetcher =
        typeof window.sidecar?.fetch === "function"
          ? window.sidecar.fetch.bind(window.sidecar)
          : window.fetch.bind(window);

      try {
        const res = await fetcher("/api/tool", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, arguments: enrichedArgs }),
        });
        return await parseJsonResponseSafe(res);
      } catch (err) {
        if (name === "mp_bootstrap" && (err?.status === 401 || err?.status === 403)) {
          const qs = new URLSearchParams();
          if (enrichedArgs.workspaceRoot) qs.set("workspaceRoot", enrichedArgs.workspaceRoot);
          if (enrichedArgs.initialTab) qs.set("initialTab", enrichedArgs.initialTab);
          if (enrichedArgs.initialQuery) qs.set("initialQuery", enrichedArgs.initialQuery);
          const getRes = await window.fetch(`/api/bootstrap?${qs.toString()}`, { method: "GET" });
          return await parseJsonResponseSafe(getRes);
        }
        throw err;
      }
    }

    return {
      mode: window.sidecar ? "sidecar" : "web",
      async connect() {
        if (!window.sidecar) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 500);
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            const s = document.createElement("script");
            s.src = `/preload.js${window.location.search || ""}`;
            s.onload = done;
            s.onerror = done;
            document.head.appendChild(s);
          });
        }

        const applyDetectedTheme = (vars) => {
          const hostTheme = detectSidecarThemeFromCssVars(vars);
          if (hostTheme) {
            document.documentElement.setAttribute("data-theme", hostTheme);
            return;
          }
          const prefersLight =
            window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
          document.documentElement.setAttribute("data-theme", prefersLight ? "light" : "dark");
        };

        applyDetectedTheme();
        window.addEventListener("message", (ev) => {
          if (ev.data?.type === "theme-change") {
            applyDetectedTheme(ev.data.payload?.cssVariables);
          }
        });

        if (typeof window.sidecar?.onWorkspaceChange === "function") {
          window.sidecar.onWorkspaceChange((uris) => {
            if (Array.isArray(uris) && uris.length > 0) {
              detectedWorkspaceRoot = fileUriToLocalPath(uris[0]) || "";
            }
          });
        }
      },
      callTool: callSidecarTool,
      openExternal(url) {
        if (!url || !/^https?:\/\//i.test(url)) return;
        callSidecarTool("mp_open_external_url", { url }).catch(() => {
          window.open(url, "_blank", "noopener,noreferrer");
        });
      },
    };
  }

  // Mode B: Antigravity MCP App (`ui://` isolated iframe) + Authenticated Localhost Fallback
  let activeApp = null;
  let mcpConnected = false;
  let useLocalFallback = false;

  function getInjectedLocalBridge() {
    const info = typeof window !== "undefined" ? window.__AGY_LOCAL_BRIDGE__ : null;
    if (info && typeof info.url === "string" && typeof info.bridgeKey === "string") {
      return info;
    }
    return null;
  }

  async function callViaLocalFallback(name, args = {}) {
    const info = getInjectedLocalBridge();
    if (!info) {
      throw new Error("本地桥接通道尚未就绪，请关闭当前标签页后重新点击左侧「GitHub 插件市场」。");
    }
    const res = await window.fetch(`${info.url}/api/tool`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agy-Bridge-Key": info.bridgeKey,
      },
      body: JSON.stringify({ name, arguments: args }),
    });
    return parseJsonResponseSafe(res);
  }

  function createFreshMcpApp() {
    const instance = new App({ name: "Antigravity GitHub Marketplace", version: "1.2.2" }, {});
    instance.ontoolinput = () => {};
    instance.ontoolresult = (result) => {
      if (result?.structuredContent && typeof onInitialData === "function") {
        onInitialData(result.structuredContent);
      }
    };
    instance.onhostcontextchanged = (ctx) => {
      syncThemeFromContext(ctx);
    };
    return instance;
  }

  // Instantiate immediately so early host notifications before connect() are never missed
  activeApp = createFreshMcpApp();

  return {
    mode: "mcp-app",
    async connect() {
      if (mcpConnected || useLocalFallback) return;

      if (!activeApp) {
        activeApp = createFreshMcpApp();
      }

      const localInfo = getInjectedLocalBridge();
      const timeoutMs = localInfo ? 1600 : 7500;

      try {
        const result = await Promise.race([
          activeApp.connect().then(() => "mcp-ok"),
          new Promise((resolve) => setTimeout(() => resolve("mcp-timeout"), timeoutMs)),
        ]);

        if (result === "mcp-ok") {
          mcpConnected = true;
          syncThemeFromContext(activeApp.getHostContext());
          return;
        }

        // Timed out waiting for ui/initialize (e.g. restored orphaned tab across restart)
        try {
          await activeApp.close?.();
        } catch {
          // ignore
        }
        activeApp = null;

        if (localInfo) {
          useLocalFallback = true;
          return;
        }
        throw new Error("宿主通道响应超时，请关闭当前市场标签页后重新从侧边栏点开。");
      } catch (err) {
        activeApp = null;
        if (localInfo) {
          useLocalFallback = true;
          return;
        }
        throw err;
      }
    },
    async callTool(name, args = {}) {
      if (useLocalFallback || !activeApp) {
        return callViaLocalFallback(name, args);
      }
      try {
        const res = await activeApp.callServerTool({
          name,
          arguments: args,
        });
        if (res?.isError) {
          const errMsg =
            res?.structuredContent?.error ||
            res?.content?.find((c) => c.type === "text")?.text ||
            `调用 ${name} 失败`;
          throw new Error(errMsg.replace(/^Error:\s*/i, ""));
        }
        return res?.structuredContent || {};
      } catch (err) {
        if (getInjectedLocalBridge() && /timed out|-32001/i.test(err?.message || "")) {
          useLocalFallback = true;
          return callViaLocalFallback(name, args);
        }
        throw err;
      }
    },
    openExternal(url) {
      if (!url || !/^https?:\/\//i.test(url)) return;
      if (useLocalFallback || !activeApp) {
        callViaLocalFallback("mp_open_external_url", { url }).catch(() => {
          window.open(url, "_blank", "noopener,noreferrer");
        });
        return;
      }
      try {
        const caps = activeApp.getHostCapabilities?.();
        if (caps?.openLinks || typeof activeApp.openLink === "function") {
          activeApp.openLink({ url }).catch(() => {
            window.open(url, "_blank", "noopener,noreferrer");
          });
          return;
        }
      } catch {
        // fallback
      }
      window.open(url, "_blank", "noopener,noreferrer");
    },
  };
}
