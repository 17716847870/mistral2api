import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return res.json();
    } catch {
      // Waiting for cluster workers to bind
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Cluster server did not become healthy within ${timeoutMs}ms`);
}

describe("Multi-worker cluster coordinator & worker proxy", () => {
  let tmpDir;
  let mockServer;
  let mockBase;
  let child;
  let appBase;
  let childLogs = "";
  const ADMIN_TOKEN = "cluster-test-admin-secret";

  before(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "mvg-cluster-"));

    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const jsonBody = rawBody ? JSON.parse(rawBody) : {};

      if (url.pathname === "/v1/billing/subscription") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ plan_name: "Vibe Pro", payg_enabled: false, vibe_payg_enabled: false }));
        return;
      }
      if (url.pathname === "/v1/billing/budget") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            vibe_budget: { usage_percentage: 10, initial_budget: 20, currency: "USD" },
            api_budget: { usage_percentage: 0, initial_budget: 10, currency: "USD" },
          }),
        );
        return;
      }
      if (url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "deepseek-v4-1-flash-1017", capabilities: { completion_chat: true } }] }));
        return;
      }
      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        const key = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
        if (key === "cluster-key-429") {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "120" });
          res.end(JSON.stringify({ error: { message: "Rate limited on account 1" } }));
          return;
        }
        if (jsonBody.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            'data: {"id":"cmpl-c1","object":"chat.completion.chunk","model":"deepseek-v4-1-flash-1017","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello "}}]}\n\n',
          );
          res.write(
            'data: {"id":"cmpl-c1","object":"chat.completion.chunk","model":"deepseek-v4-1-flash-1017","choices":[{"index":0,"delta":{"content":"cluster!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,"prompt_tokens_details":{"cached_tokens":40}}}\n\n',
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-c2",
            object: "chat.completion",
            model: jsonBody.model,
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    mockBase = `http://127.0.0.1:${mockServer.address().port}`;

    const port = await findFreePort();
    appBase = `http://127.0.0.1:${port}`;

    child = spawn(process.execPath, [path.join(ROOT_DIR, "src/server.js")], {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        DATA_DIR: tmpDir,
        DB_PATH: path.join(tmpDir, "gateway.db"),
        ADMIN_TOKEN,
        WORKERS: "3",
        LOG_FLUSH_INTERVAL_MS: "200",
        USAGE_CACHE_TTL_MS: "5000",
        MISTRAL_BASE_URL: `${mockBase}/v1`,
        MISTRAL_MODELS_DEV_URL: `${mockBase}/no-models-dev`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => {
      childLogs += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      childLogs += chunk.toString("utf8");
    });

    await waitForHealth(appBase);
  });

  after(async () => {
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 8_000))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    mockServer?.closeAllConnections?.();
    await new Promise((resolve) => mockServer?.close(resolve));
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  it("synchronizes snapshots, cooldowns, and batched analytics across 3 workers", async () => {
    assert.match(childLogs, /Cluster Mode\s*:\s*3 workers \+ 1 primary coordinator/);

    // 1. Admin login through Worker -> Primary internal admin server
    const loginRes = await fetch(`${appBase}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get("set-cookie").split(";")[0];
    const adminHeaders = { cookie, "content-type": "application/json", origin: appBase };

    // 2. Add two accounts (Account #1 returns 429, Account #2 succeeds) and create a gateway key
    const r1 = await fetch(`${appBase}/api/accounts`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Cluster-429", apiKey: "cluster-key-429", baseURL: `${mockBase}/v1`, priority: 10 }),
    });
    assert.equal(r1.status, 201);

    const r2 = await fetch(`${appBase}/api/accounts`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Cluster-OK", apiKey: "cluster-key-ok", baseURL: `${mockBase}/v1`, priority: 20 }),
    });
    assert.equal(r2.status, 201);

    const keyRes = await fetch(`${appBase}/api/api-keys`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Cluster Load Client" }),
    }).then((r) => r.json());
    const proxyKey = keyRes.plaintext;
    assert.ok(proxyKey.startsWith("mvg-"));

    // Allow microtask snapshot broadcast to reach all 3 workers
    await new Promise((r) => setTimeout(r, 150));

    // 3. First request hits Account #1 -> 429 -> failovers to Account #2 and broadcasts cooldown to all workers
    const firstRes = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${proxyKey}`,
        "content-type": "application/json",
        "x-session-id": "cluster-sess-1",
      },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [{ role: "user", content: "trigger failover" }],
      }),
    });
    assert.equal(firstRes.status, 200);
    assert.equal(firstRes.headers.get("x-mistral-vibe-failovers"), "1");
    assert.equal(firstRes.headers.get("x-mistral-vibe-account"), "Cluster-OK");

    // Allow cooldown delta to propagate across all workers
    await new Promise((r) => setTimeout(r, 100));

    // 4. Fire 20 concurrent SSE streaming requests across the 3 workers — none should hit cooled-down Cluster-429
    const streamResults = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        fetch(`${appBase}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${proxyKey}`,
            "content-type": "application/json",
            "x-session-id": `cluster-sess-${i % 5}`,
          },
          body: JSON.stringify({
            model: "deepseek-v4-1-flash-1017",
            messages: [{ role: "user", content: `stream #${i}` }],
            stream: true,
          }),
        }).then(async (res) => ({
          status: res.status,
          failovers: res.headers.get("x-mistral-vibe-failovers"),
          account: res.headers.get("x-mistral-vibe-account"),
          text: await res.text(),
        })),
      ),
    );

    for (const item of streamResults) {
      assert.equal(item.status, 200);
      assert.equal(item.failovers, "0");
      assert.equal(item.account, "Cluster-OK");
      assert.ok(item.text.includes("Hello "));
      assert.ok(item.text.includes("cluster!"));
      assert.ok(item.text.includes("data: [DONE]"));
    }

    // 5. Wait for 500ms worker metrics batch flush -> Primary SQLite flush -> verify exact usage totals
    let usage;
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      usage = await fetch(`${appBase}/api/usage?range=24h&refresh=1`, { headers: { cookie } }).then((r) => r.json());
      if (usage.totals.requests === 21) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(usage.totals.requests, 21);
    assert.equal(usage.totals.successRequests, 21);
    assert.equal(usage.totals.cacheReadTokens, 20 * 40);
    assert.equal(usage.byApiKey[0].requests, 21);

    // 6. Graceful SIGTERM exits cleanly with code 0
    const exitCode = await new Promise((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.kill("SIGTERM");
    });
    assert.equal(exitCode, 0);
  });
});
