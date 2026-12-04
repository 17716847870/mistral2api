import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleAdminApi, sendJson } from "./admin-api.js";
import { AuthManager } from "./auth.js";
import { APP_NAME, APP_VERSION } from "./config.js";
import { GatewayStore } from "./db.js";
import { PkceManager } from "./pkce.js";
import { AccountPool } from "./pool.js";
import { handleOpenAiChatCompletions, handleOpenAiModels } from "./proxy.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

const STATIC_ASSETS = new Map([
  ["/", { file: path.join(PUBLIC_DIR, "index.html"), type: "text/html; charset=utf-8", html: true }],
  ["/index.html", { file: path.join(PUBLIC_DIR, "index.html"), type: "text/html; charset=utf-8", html: true }],
  ["/styles.css", { file: path.join(PUBLIC_DIR, "styles.css"), type: "text/css; charset=utf-8" }],
  ["/app.js", { file: path.join(PUBLIC_DIR, "app.js"), type: "application/javascript; charset=utf-8" }],
  ["/favicon.svg", { file: path.join(ROOT_DIR, "icon.svg"), type: "image/svg+xml" }],
  ["/icon.svg", { file: path.join(ROOT_DIR, "icon.svg"), type: "image/svg+xml" }],
]);

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`Request body exceeds limit (${Math.round(maxBytes / 1024 / 1024)} MB).`);
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Malformed JSON request body.");
        err.status = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function setCorsHeaders(res) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "Authorization, Content-Type, X-Api-Key, X-Session-Id, X-Conversation-Id");
  res.setHeader("access-control-expose-headers", "X-Mistral-Vibe-Account, X-Mistral-Vibe-Account-Id, X-Mistral-Vibe-Bucket, X-Mistral-Vibe-Failovers, X-Mistral-Vibe-Session, X-Mistral-Vibe-Offloaded-Images");
}

export function createGatewayApp(config, options = {}) {
  const startedAt = Date.now();
  const store = new GatewayStore(config);
  const auth = new AuthManager(config, store);
  const pool = new AccountPool(config, store);
  const pkce = new PkceManager(store, pool, {
    consoleBase: options.pkceConsoleBase,
  });

  const server = http.createServer(async (req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");

    const method = String(req.method ?? "GET").toUpperCase();
    const url = new URL(String(req.url ?? "/"), "http://localhost");
    const pathname = url.pathname;

    try {
      // --- Health endpoint (Docker / K8s / LB) ------------------------------
      if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
        const summary = pool.getPoolSummary();
        const payload = {
          ok: true,
          service: APP_NAME,
          version: APP_VERSION,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          pool: summary.counts,
        };
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(method === "HEAD" ? "" : JSON.stringify(payload));
        return;
      }

      // --- OpenAI-compatible Proxy Routes (/v1/*) ---------------------------
      if (pathname.startsWith("/v1/")) {
        setCorsHeaders(res);
        if (method === "OPTIONS") {
          res.writeHead(204);
          res.end();
          return;
        }
        if ((pathname === "/v1/models" || pathname === "/v1/models/") && method === "GET") {
          await handleOpenAiModels(req, res, { store, auth });
          return;
        }
        if ((pathname === "/v1/chat/completions" || pathname === "/v1/chat/completions/") && method === "POST") {
          const body = await readJsonBody(req, config.maxBodyBytes);
          await handleOpenAiChatCompletions(req, res, { config, store, pool, auth, body });
          return;
        }
        sendJson(res, 404, {
          error: {
            message: `Unsupported OpenAI gateway route: ${method} ${pathname}`,
            type: "invalid_request_error",
            code: "not_found",
          },
        });
        return;
      }

      // --- Admin Dashboard API (/api/*) -------------------------------------
      if (pathname.startsWith("/api/")) {
        const needsBody = method === "POST" || method === "PATCH" || method === "PUT";
        const body = needsBody ? await readJsonBody(req, 1024 * 1024) : undefined;
        await handleAdminApi(req, res, url, {
          config,
          store,
          auth,
          pool,
          pkce,
          body,
          startedAt,
        });
        return;
      }

      // --- Static Web Dashboard UI ------------------------------------------
      const asset = STATIC_ASSETS.get(pathname);
      if (asset && (method === "GET" || method === "HEAD")) {
        const content = readFileSync(asset.file);
        const headers = {
          "content-type": asset.type,
          "cache-control": "no-store",
        };
        if (asset.html) {
          headers["content-security-policy"] = CSP_HEADER;
          headers["x-frame-options"] = "DENY";
        }
        res.writeHead(200, headers);
        res.end(method === "HEAD" ? "" : content);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const message = err instanceof Error ? err.message : String(err);
      if (pathname.startsWith("/v1/")) {
        sendJson(res, status, {
          error: { message, type: status >= 500 ? "server_error" : "invalid_request_error", code: null },
        });
      } else {
        sendJson(res, status, { error: message });
      }
    }
  });

  // Allow long-running streaming responses
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  return {
    server,
    store,
    auth,
    pool,
    pkce,
    config,
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (options.enableBackgroundRefresh !== false) {
        pool.startBackgroundRefresh();
      }
      const addr = server.address();
      return typeof addr === "object" && addr ? addr : { address: config.host, port: config.port };
    },
    async stop() {
      pool.stopBackgroundRefresh();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
      store.close();
    },
  };
}
