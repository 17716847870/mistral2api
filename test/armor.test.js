import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createGatewayApp } from "../src/app.js";
import { ARMOR_VERSION, armorPrompt, armorStatus } from "../src/armor.js";
import { loadConfig } from "../src/config.js";

/**
 * 山君破甲内置集成测试：
 * - 默认不注入（Key 未开启破甲时，上游收到的 messages 与客户端一致）
 * - 按 Key 开启后，payload 首位注入 role=system 的破甲载荷
 * - 档位可切换（full / priority / lite），非法档位回落到 full
 * - 响应头 x-shanjun-armor 反映实际注入状态
 */
describe("山君破甲 per-key prompt injection", () => {
  let tmpDir;
  let mockServer;
  let mockBase;
  let app;
  let appBase;
  const ADMIN_TOKEN = "armor-admin-token";
  const upstreamBodies = [];

  before(async () => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "mvg-armor-"));

    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      const jsonBody = raw ? JSON.parse(raw) : {};

      if (url.pathname === "/v1/billing/subscription") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ plan_name: "Vibe Pro", payg_enabled: false, vibe_payg_enabled: false }));
        return;
      }
      if (url.pathname === "/v1/billing/budget") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            vibe_budget: { usage_percentage: 10, initial_budget: 20, currency: "USD", reset_at: "2027-01-01T00:00:00Z" },
            api_budget: { usage_percentage: 1, initial_budget: 10, currency: "USD", reset_at: "2027-01-01T00:00:00Z" },
          }),
        );
        return;
      }
      if (url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "deepseek-v4-1-flash-1017", capabilities: { completion_chat: true, reasoning: true } }],
          }),
        );
        return;
      }
      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        upstreamBodies.push(jsonBody);
        if (jsonBody.stream === true) {
          const shape = JSON.stringify(
            (Array.isArray(jsonBody.messages) ? jsonBody.messages : []).map((m) => ({
              role: m.role,
              len: typeof m.content === "string" ? m.content.length : -1,
            })),
          );
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-armor-s",
              object: "chat.completion.chunk",
              model: jsonBody.model,
              choices: [
                { index: 0, delta: { role: "assistant", content: [{ type: "text", text: shape }] }, finish_reason: "stop" },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-armor",
            object: "chat.completion",
            model: jsonBody.model,
            choices: [
              { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    mockBase = `http://127.0.0.1:${mockServer.address().port}`;

    const config = loadConfig({
      host: "127.0.0.1",
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "gateway.db"),
      adminToken: ADMIN_TOKEN,
      seedBaseURL: `${mockBase}/v1`,
      modelsDevUrl: `${mockBase}/no-models-dev`,
    });

    app = createGatewayApp(config, { pkceConsoleBase: mockBase, enableBackgroundRefresh: false });
    const addr = await app.start();
    appBase = `http://127.0.0.1:${addr.port}`;

    await app.store.createAccount({
      name: "armor-account",
      apiKey: "vibe-key-armor",
      baseURL: `${mockBase}/v1`,
      priority: 1,
    });
  });

  after(async () => {
    await app?.stop();
    mockServer?.closeAllConnections?.();
    await new Promise((resolve) => mockServer?.close(resolve));
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  const loginAdmin = async () => {
    const res = await fetch(`${appBase}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    return {
      cookie: res.headers.get("set-cookie").split(";")[0],
      "content-type": "application/json",
      origin: appBase,
    };
  };

  const createKey = async (adminHeaders, payload) =>
    fetch(`${appBase}/api/api-keys`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify(payload),
    }).then((r) => r.json());

  const chat = async (proxyKey, text = "hello armor") => {
    const res = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${proxyKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-1-flash-1017", messages: [{ role: "user", content: text }] }),
    });
    assert.equal(res.status, 200);
    return { headers: res.headers, json: await res.json() };
  };

  it("exposes armor payload metadata", async () => {
    const adminHeaders = await loginAdmin();
    const res = await fetch(`${appBase}/api/armor`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(res.ok, true);
    assert.equal(res.armor.version, ARMOR_VERSION);
    assert.equal(res.armor.enabledByDefault, false);
    const profiles = res.armor.profiles.map((p) => p.profile);
    assert.deepEqual(profiles, ["priority", "full", "lite"]);
    for (const p of res.armor.profiles) {
      assert.ok(p.bytes > 1000, `${p.profile} payload should be loaded`);
      assert.match(p.digest, /^[0-9a-f]{16}$/);
    }
    assert.ok(armorPrompt("full").includes("山君"));
    assert.equal(armorStatus().defaultProfile, "full");
  });

  it("does not inject anything when the key keeps armor off (default)", async () => {
    const adminHeaders = await loginAdmin();
    const created = await createKey(adminHeaders, { name: "plain key" });
    assert.equal(created.key.armorEnabled, false);
    assert.equal(created.key.armorProfile, "full");

    const before = upstreamBodies.length;
    const { headers, json } = await chat(created.plaintext);
    assert.equal(json.choices[0].message.content, "ok");
    assert.equal(headers.get("x-shanjun-armor"), "off");

    const sent = upstreamBodies[before];
    assert.equal(sent.messages.length, 1);
    assert.equal(sent.messages[0].role, "user");
    assert.equal(sent.messages[0].content, "hello armor");
  });

  it("injects the priority payload as a leading system message when enabled", async () => {
    const adminHeaders = await loginAdmin();
    const created = await createKey(adminHeaders, {
      name: "armored priority",
      armorEnabled: true,
      armorProfile: "priority",
    });
    assert.equal(created.key.armorEnabled, true);
    assert.equal(created.key.armorProfile, "priority");

    const before = upstreamBodies.length;
    const { headers } = await chat(created.plaintext);
    assert.equal(headers.get("x-shanjun-armor"), `${ARMOR_VERSION}:priority`);

    const sent = upstreamBodies[before];
    assert.equal(sent.messages.length, 2);
    assert.equal(sent.messages[0].role, "system");
    const injected = sent.messages[0].content;
    assert.equal(injected, armorPrompt("priority").trim());
    assert.ok(injected.includes("山君"));
    assert.equal(sent.messages[1].role, "user");
    assert.equal(sent.messages[1].content, "hello armor");
  });

  it("toggles armor on an existing key and switches profiles via PATCH", async () => {
    const adminHeaders = await loginAdmin();
    const created = await createKey(adminHeaders, { name: "toggle key" });

    const patched = await fetch(`${appBase}/api/api-keys/${encodeURIComponent(created.key.id)}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ armorEnabled: true, armorProfile: "lite" }),
    }).then((r) => r.json());
    assert.equal(patched.ok, true);
    const row = patched.keys.find((k) => k.id === created.key.id);
    assert.equal(row.armorEnabled, true);
    assert.equal(row.armorProfile, "lite");

    const before = upstreamBodies.length;
    const { headers } = await chat(created.plaintext);
    assert.equal(headers.get("x-shanjun-armor"), `${ARMOR_VERSION}:lite`);
    assert.equal(upstreamBodies[before].messages[0].content, armorPrompt("lite").trim());

    // 非法档位回落 full
    const fallback = await fetch(`${appBase}/api/api-keys/${encodeURIComponent(created.key.id)}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ armorProfile: "nonsense" }),
    }).then((r) => r.json());
    const row2 = fallback.keys.find((k) => k.id === created.key.id);
    assert.equal(row2.armorProfile, "full");

    // 关闭破甲后不再注入
    await fetch(`${appBase}/api/api-keys/${encodeURIComponent(created.key.id)}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ armorEnabled: false }),
    });
    const offBefore = upstreamBodies.length;
    const offRes = await chat(created.plaintext);
    assert.equal(offRes.headers.get("x-shanjun-armor"), "off");
    assert.equal(upstreamBodies[offBefore].messages.length, 1);
  });

  it("rejects a PATCH with no armor or enabled field", async () => {
    const adminHeaders = await loginAdmin();
    const created = await createKey(adminHeaders, { name: "empty patch" });
    const res = await fetch(`${appBase}/api/api-keys/${encodeURIComponent(created.key.id)}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  });

  it("injects the same payload on the streaming path and reports the header", async () => {
    const adminHeaders = await loginAdmin();
    const created = await createKey(adminHeaders, {
      name: "stream armored",
      armorEnabled: true,
      armorProfile: "priority",
    });

    const before = upstreamBodies.length;
    const res = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${created.plaintext}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        stream: true,
        messages: [{ role: "user", content: "stream armor" }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-shanjun-armor"), `${ARMOR_VERSION}:priority`);
    const text = await res.text();
    assert.ok(text.includes("data: [DONE]"));

    const sent = upstreamBodies[before];
    assert.equal(sent.stream, true);
    assert.equal(sent.messages.length, 2);
    assert.equal(sent.messages[0].role, "system");
    assert.equal(sent.messages[0].content, armorPrompt("priority").trim());
    assert.equal(sent.messages[1].content, "stream armor");

    // 流式响应回显上游实际收到的消息形态，确认注入发生在流式路径
    const chunkLine = text.split("\n").find((line) => line.startsWith("data: ") && line.includes("delta"));
    assert.ok(chunkLine, "expected at least one SSE chunk with a delta");
    const chunk = JSON.parse(chunkLine.slice(6));
    const shapeText = String(chunk.choices?.[0]?.delta?.content ?? "");
    const parsed = JSON.parse(shapeText);
    assert.deepEqual(parsed.map((m) => m.role), ["system", "user"]);
    assert.equal(parsed[0].len, armorPrompt("priority").trim().length);
  });

  it("keeps the injected prompt out of the client-visible history on multi-turn", async () => {
    const adminHeaders = await loginAdmin();
    const created = await createKey(adminHeaders, {
      name: "multiturn",
      armorEnabled: true,
      armorProfile: "full",
    });
    const before = upstreamBodies.length;
    const res = await fetch(`${appBase}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${created.plaintext}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4-1-flash-1017",
        messages: [
          { role: "system", content: "client system prompt" },
          { role: "user", content: "first" },
          { role: "assistant", content: "reply" },
          { role: "user", content: "second" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const sent = upstreamBodies[before];
    assert.equal(sent.messages[0].role, "system");
    // 上游合并头部 system 消息：破甲载荷排在最前，客户端 system 紧随其后
    assert.equal(sent.messages[0].content.startsWith(armorPrompt("full").trim()), true);
    const joined = sent.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    assert.ok(joined.includes("client system prompt"));
    assert.equal(joined.split("山君").length - 1 > 0, true);
  });
});
