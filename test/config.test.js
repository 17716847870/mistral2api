import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_GATEWAY_SETTINGS, loadConfig, normalizeGatewaySettings, parseOutboundIps, parseWorkers } from "../src/config.js";
import { resolveAttemptTimeoutMs } from "../src/proxy.js";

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
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: true, payloadBytes: 100_000 }), 12_000);
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: true, payloadBytes: 600_000 }), 20_000);
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: true, payloadBytes: 1_500_000 }), 30_000);
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: true, payloadBytes: 3_000_000 }), 40_000);
    // Final attempt always preserves full configured timeout so large cold prefills do not false-502
    assert.equal(resolveAttemptTimeoutMs(settings, true, { hasMoreCandidates: false, payloadBytes: 100_000 }), 60_000);
    // Respects tighter user-configured timeouts
    assert.equal(
      resolveAttemptTimeoutMs({ firstTokenTimeoutSec: 8 }, true, { hasMoreCandidates: true, payloadBytes: 100_000 }),
      8_000,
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
