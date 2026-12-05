import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_GATEWAY_SETTINGS, normalizeGatewaySettings } from "../src/config.js";
import { resolveAttemptTimeoutMs } from "../src/proxy.js";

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
});
