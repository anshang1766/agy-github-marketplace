/**
 * Unified Host Bridge supporting:
 * 1. Antigravity MCP App (`ui://` iframe via `@modelcontextprotocol/ext-apps`)
 * 2. Antigravity UI Sidecar (`http://127.0.0.1:<port>` with `window.sidecar`)
 * 3. Standalone Browser Preview (`http://127.0.0.1:18765`)
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

export function isHttpMode() {
  return (
    typeof window !== "undefined" &&
    (window.location.protocol === "http:" || window.location.protocol === "https:")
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

export function createMarketplaceBridge({ onInitialData } = {}) {
  // Mode A: Sidecar or Standalone HTTP Web Mode
  if (isHttpMode()) {
    return {
      mode: window.sidecar ? "sidecar" : "web",
      async connect() {
        // Dynamically load sidecar /preload.js only in HTTP mode (never in ui:// CSP mode)
        if (!window.sidecar) {
          await new Promise((resolve) => {
            const s = document.createElement("script");
            s.src = "/preload.js";
            s.onload = resolve;
            s.onerror = resolve;
            document.head.appendChild(s);
          });
        }
        const preferslight =
          window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
        document.documentElement.setAttribute("data-theme", preferslight ? "light" : "dark");
      },
      async callTool(name, args = {}) {
        const fetcher =
          typeof window.sidecar?.fetch === "function"
            ? window.sidecar.fetch.bind(window.sidecar)
            : window.fetch.bind(window);
        const res = await fetcher("/api/tool", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, arguments: args }),
        });
        const data = await res.json();
        if (!res.ok || data?.error) {
          throw new Error(data?.error || `请求失败 (HTTP ${res.status})`);
        }
        return data;
      },
      openExternal(url) {
        if (!url || !/^https?:\/\//i.test(url)) return;
        window.open(url, "_blank", "noopener,noreferrer");
      },
    };
  }

  // Mode B: Antigravity Native MCP App (`ui://` isolated iframe)
  const app = new App({ name: "Antigravity GitHub Marketplace", version: "1.0.0" }, {});

  app.ontoolinput = () => {
    // Handled via initial bootstrap
  };

  app.ontoolresult = (result) => {
    if (result?.structuredContent && typeof onInitialData === "function") {
      onInitialData(result.structuredContent);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    syncThemeFromContext(ctx);
  };

  return {
    mode: "mcp-app",
    async connect() {
      await app.connect();
      const ctx = app.getHostContext();
      syncThemeFromContext(ctx);
    },
    async callTool(name, args = {}) {
      const res = await app.callServerTool({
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
    },
    openExternal(url) {
      if (!url || !/^https?:\/\//i.test(url)) return;
      try {
        const caps = app.getHostCapabilities?.();
        if (caps?.openLinks || typeof app.openLink === "function") {
          app.openLink({ url }).catch(() => {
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
