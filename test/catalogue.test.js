import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aliasGroups,
  calculateUsageCost,
  defaultReasoningEffort,
  isChatModelId,
  levelsOf,
  mapReasoningEffort,
  MODEL_CATALOGUE,
  modelsDevFacts,
  resolveModelEntry,
} from "../src/catalogue.js";

describe("catalogue & pricing", () => {
  it("carries valid curated catalogue entries with finite prices", () => {
    assert.ok(MODEL_CATALOGUE.length >= 13);
    const ds = resolveModelEntry("deepseek-v4-1-flash-1017");
    assert.equal(ds.name, "DeepSeek V4.1 Flash 1017");
    assert.deepEqual(ds.cost, { input: 0.3, cacheRead: 0.007, output: 1.2 });
    assert.equal(ds.vision, true);

    for (const row of MODEL_CATALOGUE) {
      assert.equal(typeof row.id, "string");
      assert.ok(Number.isFinite(row.cost.input));
      assert.ok(Number.isFinite(row.cost.output));
    }
  });

  it("maps reasoning effort with default high for toggleable thinking models", () => {
    const ds = resolveModelEntry("deepseek-v4-1-flash-1017");
    assert.equal(defaultReasoningEffort(ds), "high");
    assert.equal(mapReasoningEffort(ds, undefined, "high"), "high");
    assert.equal(mapReasoningEffort(ds, undefined, "passthrough"), undefined);
    assert.equal(mapReasoningEffort(ds, "off", "high"), "none");
    assert.equal(mapReasoningEffort(ds, "minimal", "high"), "low");
    assert.equal(mapReasoningEffort(ds, "medium", "high"), "high");
    assert.equal(mapReasoningEffort(ds, "xhigh", "high"), "xhigh");
    assert.equal(mapReasoningEffort(ds, "max", "high"), "max");

    // Model without "off" defaults to its lowest level ("low"), honors explicit "medium", clamps "xhigh" -> "high"
    const large4 = resolveModelEntry("mistral-large-4");
    assert.equal(defaultReasoningEffort(large4), "low");
    assert.equal(mapReasoningEffort(large4, undefined, "high"), "low");
    assert.equal(mapReasoningEffort(large4, "medium", "high"), "medium");
    assert.equal(mapReasoningEffort(large4, "xhigh", "high"), "high");

    // Non-thinking model sends no effort by default
    const codestral = resolveModelEntry("codestral-2508");
    assert.equal(defaultReasoningEffort(codestral), undefined);
    assert.equal(mapReasoningEffort(codestral, undefined, "high"), undefined);

    // Discovered stored model without explicit wire map maps off -> none, others identity
    const discovered = { id: "custom-thinker", levels: ["off", "low", "high"] };
    assert.equal(mapReasoningEffort(discovered, "off", "high"), "none");
    assert.equal(mapReasoningEffort(discovered, "high", "high"), "high");
  });

  it("prices input, cached input, output, and unpriced models accurately", () => {
    const priced = calculateUsageCost("deepseek-v4-1-flash-1017", {
      inputTokens: 1_000_000,
      cacheReadTokens: 2_000_000,
      outputTokens: 1_000_000,
    });
    assert.ok(Math.abs(priced.costUsd - 1.514) < 1e-6);
    assert.equal(priced.unpricedTokens, 0);

    // Model without cacheRead price falls back to input price
    const noCachePrice = calculateUsageCost("mistral-large-4", {
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      outputTokens: 0,
    });
    assert.ok(Math.abs(noCachePrice.costUsd - 1.4) < 1e-6);

    // Unknown model records unpriced tokens instead of guessing
    const unknown = calculateUsageCost("mystery-model-x", {
      inputTokens: 100,
      cacheReadTokens: 50,
      outputTokens: 50,
    });
    assert.equal(unknown.costUsd, 0);
    assert.equal(unknown.unpricedTokens, 200);
  });

  it("filters non-chat ids, collapses aliases, and parses models.dev records", () => {
    assert.equal(isChatModelId("mistral-large-4"), true);
    assert.equal(isChatModelId("mistral-embed"), false);
    assert.equal(isChatModelId("mistral-ocr-latest"), false);
    assert.equal(isChatModelId("codestral-fim-latest"), false);

    const find = aliasGroups([
      { id: "codestral-2508", aliases: ["codestral-latest"] },
      { id: "codestral-latest", aliases: ["codestral-2508", "mistral-code-latest"] },
    ]);
    assert.equal(find("codestral-2508"), find("mistral-code-latest"));

    const facts = modelsDevFacts({
      name: "Future Model",
      reasoning: true,
      reasoning_options: [{ type: "effort", values: ["none", "low", "high"] }],
      modalities: { input: ["text", "image"] },
      limit: { context: 524288, output: 65536 },
    });
    assert.deepEqual(levelsOf({ reasoning: true, reasoning_options: [{ type: "effort", values: ["none", "high"] }] }), [
      "off",
      "high",
    ]);
    assert.equal(facts.chat, true);
    assert.equal(facts.vision, true);
    assert.deepEqual(facts.levels, ["off", "low", "high"]);
    assert.equal(facts.contextWindow, 524288);
  });
});
