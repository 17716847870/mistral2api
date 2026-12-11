import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_GATEWAY_SETTINGS, loadConfig, normalizeGatewaySettings, parseOutboundIps, parseWorkers } from "../src/config.js";
import {
  isStatelessShortProbe,
  parseUpstreamErrorMessage,
  resolveAttemptTimeoutMs,
  resolveStreamHedgePolicy,
} from "../src/proxy.js";

describe("cluster worker count parsing", () => {
  it("resolves auto, single, and explicit worker counts safely", () => {
    assert.equal(parseWorkers("auto", 40), 16);
    assert.equal(parseWorkers("auto", 4), 4);
    assert.equal(parseWorkers("1", 40), 1);
    assert.equal(parseWorkers("single", 40), 1);
    assert.equal(parseWorkers("12", 40), 12);
    assert.equal(parseWorkers("128", 40), 64);
  });
});

describe("gateway concurrency settings", () => {
  it("uses an 8-request default soft cap per account", () => {
    assert.equal(DEFAULT_GATEWAY_SETTINGS.maxConcurrentPerAccount, 8);
    assert.equal(normalizeGatewaySettings({}).maxConcurrentPerAccount, 8);
  });
});

describe("gateway timeout settings", () => {
  it("uses independent 30s stream and 120s non-stream defaults", () => {
    assert.equal(DEFAULT_GATEWAY_SETTINGS.firstTokenTimeoutSec, 30);
    assert.equal(DEFAULT_GATEWAY_SETTINGS.nonStreamHeadersTimeoutSec, 120);

    const settings = normalizeGatewaySettings({});
    assert.equal(settings.firstTokenTimeoutSec, 30);
    assert.equal(settings.nonStreamHeadersTimeoutSec, 120);
    assert.equal(resolveAttemptTimeoutMs(settings, true), 30_000);
    assert.equal(resolveAttemptTimeoutMs(settings, false), 120_000);
  });

  it("normalizes the two timeout settings independently", () => {
    const settings = normalizeGatewaySettings({
      firstTokenTimeoutSec: 8,
      nonStreamHeadersTimeoutSec: 75,
    });
    assert.equal(settings.firstTokenTimeoutSec, 8);
    assert.equal(settings.nonStreamHeadersTimeoutSec, 75);
    assert.equal(resolveAttemptTimeoutMs(settings, true), 8_000);
    assert.equal(resolveAttemptTimeoutMs(settings, false), 75_000);
  });

  it("disables each phase timer with zero without changing the other one", () => {
    const settings = normalizeGatewaySettings({
      firstTokenTimeoutSec: 0,
      nonStreamHeadersTimeoutSec: 90,
    });
    assert.equal(resolveAttemptTimeoutMs(settings, true), 0);
    assert.equal(resolveAttemptTimeoutMs(settings, false), 90_000);
  });

  it("applies payload-aware fast-failover caps on non-final stream attempts while keeping full final timeout", () => {
    const settings = normalizeGatewaySettings({ firstTokenTimeoutSec: 60 });
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: true, payloadBytes: 100_000 }), 10_000);
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: true, payloadBytes: 600_000 }), 15_000);
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: true, payloadBytes: 1_500_000 }), 20_000);
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: true, payloadBytes: 3_000_000 }), 25_000);
    // Final attempt always preserves full configured timeout so large cold prefills do not false-502
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: false, payloadBytes: 100_000 }), 60_000);
    // Respects tighter user-configured timeouts
    assert.equal(
      resolveAttemptTimeoutMs({ firstTokenTimeoutSec: 8 }, true, { hasMoreCandidates: true, payloadBytes: 100_000 }),
      8_000,
    );
  });

  it("scales streaming hedge delay and max legs by payload size to save quota on large contexts", () => {
    assert.deepEqual(resolveStreamHedgePolicy(50_000), { delayMs: 6_000, maxLegs: 3 });
    assert.deepEqual(resolveStreamHedgePolicy(320_000), { delayMs: 6_000, maxLegs: 3 });
    assert.deepEqual(resolveStreamHedgePolicy(320_001), { delayMs: 10_000, maxLegs: 2 });
    assert.deepEqual(resolveStreamHedgePolicy(900_000), { delayMs: 10_000, maxLegs: 2 });
    assert.deepEqual(resolveStreamHedgePolicy(1_000_001), { delayMs: 15_000, maxLegs: 2 });
    assert.deepEqual(resolveStreamHedgePolicy(5_000_000), { delayMs: 15_000, maxLegs: 2 });
    assert.deepEqual(resolveStreamHedgePolicy(50_000, { baseDelayMs: 0 }), { delayMs: 0, maxLegs: 1 });
  });

  it("formats Mistral structured 422 Pydantic validation details instead of [object Object]", () => {
    const raw422 = JSON.stringify({
      object: "error",
      message: {
        detail: [
          {
            type: "less_than_equal",
            loc: ["body", "temperature"],
            msg: "Input should be less than or equal to 1.5",
            input: 2.0,
          },
          {
            type: "enum",
            loc: ["body", "tool_choice"],
            msg: "Input should be 'auto', 'none', 'any' or 'required'",
          },
        ],
      },
      type: "invalid_request_error",
    });
    const parsed = parseUpstreamErrorMessage(422, raw422);
    assert.equal(parsed.includes("[object Object]"), false);
    assert.match(parsed, /body\.temperature: Input should be less than or equal to 1\.5/);
    assert.match(parsed, /body\.tool_choice: Input should be 'auto'/);

    const genericObj = parseUpstreamErrorMessage(422, JSON.stringify({ message: { code: "bad_schema", field: "tools" } }));
    assert.equal(genericObj.includes("[object Object]"), false);
    assert.match(genericObj, /bad_schema/);

    const plainStr = parseUpstreamErrorMessage(400, JSON.stringify({ error: { message: "Invalid model" } }));
    assert.equal(plainStr, "Invalid model");
  });

  it("identifies stateless short single-turn probes without skipping real sessions", () => {
    assert.equal(isStatelessShortProbe({}, { messages: [{ role: "user", content: "hi" }] }), true);
    assert.equal(
      isStatelessShortProbe({}, { messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }] }),
      true,
    );
    // Explicit session header or prompt_cache_key is never treated as stateless
    assert.equal(
      isStatelessShortProbe({ "x-session-id": "sess-1" }, { messages: [{ role: "user", content: "hi" }] }),
      false,
    );
    assert.equal(
      isStatelessShortProbe({}, { prompt_cache_key: "cache-1", messages: [{ role: "user", content: "hi" }] }),
      false,
    );
    // System + user or multi-turn or long prompt or image message keeps sticky routing
    assert.equal(
      isStatelessShortProbe(
        {},
        {
          messages: [
            { role: "system", content: "You are a coding assistant." },
            { role: "user", content: "hi" },
          ],
        },
      ),
      false,
    );
    assert.equal(
      isStatelessShortProbe({}, { messages: [{ role: "user", content: "x".repeat(300) }] }),
      false,
    );
    assert.equal(
      isStatelessShortProbe(
        {},
        { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] }] },
      ),
      false,
    );
  });
});

describe("request body size limit", () => {
  it("defaults to 128 MB even when MAX_BODY_BYTES is blank and honors explicit overrides", () => {
    assert.equal(loadConfig({}, {}).maxBodyBytes, 128 * 1024 * 1024);
    assert.equal(loadConfig({}, { MAX_BODY_BYTES: "" }).maxBodyBytes, 128 * 1024 * 1024);
    assert.equal(loadConfig({}, { MAX_BODY_BYTES: "67108864" }).maxBodyBytes, 64 * 1024 * 1024);
    assert.equal(loadConfig({ maxBodyBytes: 1024 }, {}).maxBodyBytes, 64 * 1024);
  });
});

describe("outbound egress IP pool parsing", () => {
  it("parses, validates, and deduplicates OUTBOUND_IPS", () => {
    assert.deepEqual(
      parseOutboundIps("198.2.222.214, 198.2.210.178 , invalid-ip, 198.2.210.188, 198.2.210.178"),
      ["198.2.222.214", "198.2.210.178", "198.2.210.188"],
    );
    assert.deepEqual(loadConfig({}, { OUTBOUND_IPS: "" }).outboundIps, []);
    assert.deepEqual(
      loadConfig({}, { OUTBOUND_IPS: "198.2.222.214,198.2.210.178" }).outboundIps,
      ["198.2.222.214", "198.2.210.178"],
    );
  });
});
