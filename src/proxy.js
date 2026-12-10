import {
  buildMergedCatalogue,
  calculateUsageCost,
  resolveModelEntry,
} from "./catalogue.js";
import { ATTRIBUTION_UA, DEFAULT_BASE_URL, DEFAULT_GATEWAY_SETTINGS } from "./config.js";
import { upstreamFetch } from "./http-client.js";
import {
  affinityHeader,
  deriveSessionId,
  MistralSseTransformer,
  prepareMistralPayload,
  transformNonStreamingResponse,
} from "./mistral-wire.js";

function formatFetchError(err) {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err && typeof err === "object" ? err.cause : undefined;
  if (!cause) return base;
  const code = typeof cause.code === "string" ? cause.code : "";
  const detail = typeof cause.message === "string" ? cause.message : "";
  const extra = [code, detail].filter(Boolean).join(": ");
  return extra ? `${base} (${extra})` : base;
}

/**
 * Resolve the timeout for the current upstream attempt phase.
 * For streaming requests with remaining failover candidates, applies an adaptive
 * payload-aware fast-failover cap so silent upstream hangs switch accounts in 12-40s
 * instead of stalling a full 60s, while preserving the full configured timeout on the
 * final fallback attempt so legitimate large cold-prefill prompts never false-502.
 */
export function resolveAttemptTimeoutMs(
  settings = {},
  isStream = false,
  { hasMoreCandidates = false, payloadBytes = 0 } = {},
) {
  const fallback = isStream
    ? DEFAULT_GATEWAY_SETTINGS.firstTokenTimeoutSec
    : DEFAULT_GATEWAY_SETTINGS.nonStreamHeadersTimeoutSec;
  const raw = isStream ? settings.firstTokenTimeoutSec : settings.nonStreamHeadersTimeoutSec;
  const value = Number(raw);
  const seconds =
    raw === undefined || raw === null || raw === "" || !Number.isFinite(value)
      ? fallback
      : Math.max(0, Math.round(value));
  const baseMs = seconds > 0 ? seconds * 1_000 : 0;
  if (!isStream || !hasMoreCandidates || baseMs <= 12_000) {
    return baseMs;
  }
  const bytes = Number.isFinite(Number(payloadBytes)) ? Math.max(0, Number(payloadBytes)) : 0;
  let fastCapMs = 12_000;
  if (bytes > 2_000_000) fastCapMs = 40_000;
  else if (bytes > 1_000_000) fastCapMs = 30_000;
  else if (bytes > 320_000) fastCapMs = 20_000;
  return Math.min(baseMs, fastCapMs);
}

function sendOpenAiError(res, status, message, { type = "api_error", code = null, headers = {} } = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(
    JSON.stringify({
      error: {
        message,
        type,
        param: null,
        code,
      },
    }),
  );
}

/**
 * GET /v1/models — OpenAI-compatible model list merged from curated catalogue + live discovery.
 */
export async function handleOpenAiModels(req, res, { store, auth }) {
  const authResult = auth.authenticateProxy(req);
  if (!authResult.ok) {
    sendOpenAiError(res, authResult.status, authResult.error, {
      type: "invalid_request_error",
      code: "invalid_api_key",
    });
    return;
  }

  const accounts = store.listAccounts();
  const rows = buildMergedCatalogue(store, accounts).filter((row) => row.enabled);
  const nowSec = Math.floor(Date.now() / 1000);

  const data = rows.map((row) => ({
    id: row.id,
    object: "model",
    created: nowSec,
    owned_by: "mistral-vibe",
    display_name: row.name,
    context_window: row.contextWindow,
    max_tokens: row.maxTokens,
    vision: row.vision,
    reasoning: row.reasoning,
    ...(row.levels.length > 0 ? { reasoning_levels: row.levels, default_reasoning_effort: row.defaultEffort } : {}),
    ...(row.cost ? { pricing: row.cost } : {}),
    ...(row.knownDiscoveryCount > 0 ? { served_accounts: row.servedCount, tier_gated: row.tierGated } : {}),
  }));

  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ object: "list", data }));
}

/**
 * POST /v1/chat/completions — OpenAI-compatible chat completions proxy with
 * multi-account pooling, session-sticky affinity, automatic failover, and SQLite usage logging.
 */
export async function handleOpenAiChatCompletions(req, res, { store, pool, auth, body }) {
  const startedAt = Date.now();
  const authResult = auth.authenticateProxy(req);
  if (!authResult.ok) {
    sendOpenAiError(res, authResult.status, authResult.error, {
      type: "invalid_request_error",
      code: "invalid_api_key",
    });
    return;
  }

  if (!body || typeof body !== "object") {
    sendOpenAiError(res, 400, "Request body must be a JSON object.", {
      type: "invalid_request_error",
      code: "invalid_json",
    });
    return;
  }

  const modelId = typeof body.model === "string" ? body.model.trim() : "";
  if (modelId.length === 0) {
    sendOpenAiError(res, 400, "Field `model` is required.", {
      type: "invalid_request_error",
      code: "missing_model",
    });
    return;
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    sendOpenAiError(res, 400, "Field `messages` must be a non-empty array.", {
      type: "invalid_request_error",
      code: "missing_messages",
    });
    return;
  }

  const disabledIds = store.listDisabledModelIds();
  if (disabledIds.has(modelId)) {
    sendOpenAiError(res, 403, `Model "${modelId}" is disabled in gateway settings.`, {
      type: "invalid_request_error",
      code: "model_disabled",
    });
    return;
  }

  const settings = store.getSettings();
  const storedModels = store.listStoredModels();
  const modelEntry = resolveModelEntry(modelId, storedModels);
  const sessionId = deriveSessionId(req.headers, body);
  const isStream = body.stream === true;

  const { candidates, maxAttempts, soonestRetryAt, blockedReason, totalAccounts } = pool.selectCandidates({
    modelId,
    sessionId,
  });

  const payloadByBucket = new Map();
  const payloadFor = (bucket) => {
    let cached = payloadByBucket.get(bucket);
    if (!cached) {
      cached = prepareMistralPayload(body, { modelEntry, settings, bucket });
      payloadByBucket.set(bucket, cached);
    }
    return cached;
  };

  if (totalAccounts === 0) {
    sendOpenAiError(
      res,
      503,
      "No Mistral accounts are configured in the gateway pool. Open the Web dashboard to sign in or add an API key.",
      { type: "server_error", code: "no_accounts_configured" },
    );
    return;
  }

  if (candidates.length === 0) {
    const retryAfterSec = soonestRetryAt > Date.now() ? Math.max(1, Math.ceil((soonestRetryAt - Date.now()) / 1000)) : 30;
    const isQuota = blockedReason === "quota";
    const isRateLimit = blockedReason === "rate_limit" || !blockedReason;
    const status = isQuota ? 402 : isRateLimit ? 429 : 503;
    const errType = isQuota ? "insufficient_quota" : isRateLimit ? "rate_limit_error" : "server_error";
    const errMsg = isQuota
      ? `All Mistral Vibe accounts in the pool have exhausted their configured budget. Retry in ${retryAfterSec}s.`
      : isRateLimit
        ? `All Mistral Vibe accounts in the pool are currently rate-limited. Retry in ${retryAfterSec}s.`
        : `All Mistral Vibe accounts in the pool are temporarily unavailable. Retry in ${retryAfterSec}s.`;
    store.recordRequest({
      sessionId,
      model: modelId,
      proxyKeyId: authResult.keyId,
      stream: isStream,
      status,
      latencyMs: Date.now() - startedAt,
      error: errMsg,
    });
    sendOpenAiError(res, status, errMsg, {
      type: errType,
      code: "pool_unavailable",
      headers: { "retry-after": String(retryAfterSec) },
    });
    return;
  }

  // Tie upstream fetch lifetime to client disconnect + 10 min hard timeout
  const clientAbort = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  req.on("close", onClientClose);

  let failovers = 0;
  let attemptsExecuted = 0;
  const attemptLimit = Math.max(1, Number(maxAttempts) || settings.maxFailoverAttempts || 3);
  let lastAccount = null;
  let lastFailure = { status: 502, message: "Upstream request failed", type: "api_error", code: "upstream_error" };
  const skippedAccountIds = new Set();

  const hasMoreCandidatesAfter = (index) => {
    if (attemptsExecuted >= attemptLimit) return false;
    for (let i = index + 1; i < candidates.length; i += 1) {
      if (!skippedAccountIds.has(candidates[i].account.id)) return true;
    }
    return false;
  };

  try {
    for (let attempt = 0; attempt < candidates.length; attempt += 1) {
      if (attemptsExecuted >= attemptLimit) break;
      const { account, bucket } = candidates[attempt];
      if (skippedAccountIds.has(account.id)) continue;
      attemptsExecuted += 1;
      lastAccount = account;

      const { payloadJson, offloadedImages } = payloadFor(bucket);
      const bearerKey = bucket === "api" ? account.studioApiKey || account.apiKey : account.apiKey;
      const baseURL = (account.baseURL || settings.defaultBaseURL || DEFAULT_BASE_URL).replace(/\/+$/, "");
      const url = `${baseURL}/chat/completions`;
      const headers = {
        "user-agent": ATTRIBUTION_UA,
        "content-type": "application/json",
        accept: isStream ? "text/event-stream" : "application/json",
        authorization: `Bearer ${bearerKey}`,
        ...(settings.bypassRewrite ? { "x-bili-passthrough": "1" } : {}),
        ...affinityHeader(baseURL, sessionId, settings.sendAffinity),
      };

      const attemptTimeoutMs = resolveAttemptTimeoutMs(settings, isStream, {
        hasMoreCandidates: hasMoreCandidatesAfter(attempt),
        payloadBytes: Buffer.byteLength(payloadJson, "utf8"),
      });

      const attemptAbort = new AbortController();
      let timedOutMessage = "";
      let ftTimer = null;
      let hardTimer = null;
      const clearAttemptTimers = () => {
        if (ftTimer !== null) {
          clearTimeout(ftTimer);
          ftTimer = null;
        }
        if (hardTimer !== null) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
      };
      const clearFtTimer = () => {
        if (ftTimer !== null) {
          clearTimeout(ftTimer);
          ftTimer = null;
        }
      };

      hardTimer = setTimeout(() => {
        timedOutMessage = "Upstream request hard timeout after 600s";
        attemptAbort.abort(new Error(timedOutMessage));
      }, 600_000);

      if (attemptTimeoutMs > 0) {
        ftTimer = setTimeout(() => {
          const stage = isStream ? "first-token" : "headers";
          timedOutMessage = `Upstream ${stage} timeout after ${Math.round(attemptTimeoutMs / 1000)}s`;
          attemptAbort.abort(new Error(timedOutMessage));
        }, attemptTimeoutMs);
      }

      const signal = AbortSignal.any([clientAbort.signal, attemptAbort.signal]);

      pool.acquireAccount(account.id);
      try {
        let upstream;
        try {
          upstream = await upstreamFetch(url, {
            method: "POST",
            headers,
            body: payloadJson,
            signal,
            localAddress: account.outboundIp,
          });
        } catch (err) {
          clearFtTimer();
          if (clientAbort.signal.aborted) {
            store.recordRequest({
              sessionId,
              accountId: account.id,
              accountName: account.name,
              proxyKeyId: authResult.keyId,
              model: modelId,
              stream: isStream,
              status: 499,
              latencyMs: Date.now() - startedAt,
              error: "Client closed connection",
            });
            return;
          }
          const message = timedOutMessage || formatFetchError(err);
          pool.recordAccountFailure(account.id, { status: 0, transportError: message, bucket });
          skippedAccountIds.add(account.id);
          lastFailure = {
            status: 502,
            message: `Could not reach Mistral upstream (${account.name}): ${message}`,
            type: "server_error",
            code: timedOutMessage ? "upstream_first_token_timeout" : "upstream_transport_error",
          };
          if (hasMoreCandidatesAfter(attempt)) {
            failovers += 1;
            continue;
          }
          break;
        }

        pool.captureLimits(account.id, upstream.headers, upstream.status);

        if (!upstream.ok) {
          clearFtTimer();
          const errText = await upstream.text().catch(() => "");
          const outcome = pool.recordAccountFailure(account.id, {
            status: upstream.status,
            headers: upstream.headers,
            bodyText: errText,
            bucket,
            modelId,
          });

          let parsedMsg = errText.slice(0, 1200);
          try {
            const j = JSON.parse(errText);
            parsedMsg = j?.error?.message || j?.message || j?.detail || parsedMsg;
          } catch {
            const titleMatch = /<title>([^<]{1,200})<\/title>/i.exec(errText);
            if (titleMatch) parsedMsg = titleMatch[1].trim();
          }

          lastFailure = {
            status: upstream.status,
            message: String(parsedMsg || `Mistral answered HTTP ${upstream.status}`),
            type:
              upstream.status === 429
                ? "rate_limit_error"
                : upstream.status === 401 || upstream.status === 403
                  ? "authentication_error"
                  : upstream.status >= 500
                    ? "server_error"
                    : "invalid_request_error",
            code: outcome.reason.toLowerCase().replace(/\s+/g, "_"),
          };

          if (!outcome.sameAccountBucketFailover) {
            skippedAccountIds.add(account.id);
          }

          if (outcome.failover && hasMoreCandidatesAfter(attempt)) {
            failovers += 1;
            continue;
          }

          store.recordRequest({
            sessionId,
            accountId: account.id,
            accountName: account.name,
            proxyKeyId: authResult.keyId,
            model: modelId,
            stream: isStream,
            status: upstream.status,
            latencyMs: Date.now() - startedAt,
            error: lastFailure.message,
          });
          sendOpenAiError(res, lastFailure.status, lastFailure.message, {
            type: lastFailure.type,
            code: lastFailure.code,
          });
          return;
        }

        const asciiHeader = (value) => encodeURIComponent(String(value ?? "")).slice(0, 200);
        const commonResponseHeaders = {
          "x-mistral-vibe-account": asciiHeader(account.name),
          "x-mistral-vibe-account-id": account.id,
          "x-mistral-vibe-bucket": bucket,
          "x-mistral-vibe-failovers": String(failovers),
          ...(sessionId ? { "x-mistral-vibe-session": asciiHeader(sessionId) } : {}),
          ...(offloadedImages > 0 ? { "x-mistral-vibe-offloaded-images": String(offloadedImages) } : {}),
        };

        if (!isStream) {
          clearFtTimer();
          let rawJson;
          try {
            rawJson = await upstream.json();
          } catch (err) {
            if (clientAbort.signal.aborted) {
              store.recordRequest({
                sessionId,
                accountId: account.id,
                accountName: account.name,
                proxyKeyId: authResult.keyId,
                model: modelId,
                stream: false,
                status: 499,
                latencyMs: Date.now() - startedAt,
                error: "Client closed connection",
              });
              return;
            }
            const message = formatFetchError(err);
            pool.recordAccountFailure(account.id, { status: 0, transportError: message, bucket });
            skippedAccountIds.add(account.id);
            lastFailure = {
              status: 502,
              message: `Mistral upstream returned incomplete JSON (${account.name}): ${message}`,
              type: "server_error",
              code: "upstream_transport_error",
            };
            if (hasMoreCandidatesAfter(attempt)) {
              failovers += 1;
              continue;
            }
            break;
          }

          pool.recordAccountSuccess(account.id);
          pool.pinSession(sessionId, account.id);
          store.touchAccountUsed(account.id);

          const { response: transformed, usage } = transformNonStreamingResponse(rawJson, {
            reasoningOutputMode: settings.reasoningOutputMode,
          });
          const priced = calculateUsageCost(modelId, usage, storedModels);
          store.recordRequest({
            sessionId,
            accountId: account.id,
            accountName: account.name,
            proxyKeyId: authResult.keyId,
            model: modelId,
            stream: false,
            status: 200,
            latencyMs: Date.now() - startedAt,
            inputTokens: priced.inputTokens,
            cacheReadTokens: priced.cacheReadTokens,
            outputTokens: priced.outputTokens,
            totalTokens: priced.totalTokens,
            costUsd: priced.costUsd,
            unpricedTokens: priced.unpricedTokens,
          });
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            ...commonResponseHeaders,
          });
          res.end(JSON.stringify(transformed));
          return;
        }

        // Streaming SSE path: wait for the first transformed SSE chunk (or clean EOF)
        // BEFORE committing HTTP 200 headers to the client so silent upstream stalls
        // after 200 headers can still fail over cleanly to another account.
        const transformer = new MistralSseTransformer({
          reasoningOutputMode: settings.reasoningOutputMode,
        });

        const reader = upstream.body?.getReader();
        let firstChunkOut = "";
        let firstTokenMs = 0;
        let streamDone = !reader;
        let preCommitErr = null;

        try {
          if (reader) {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                streamDone = true;
                if (firstChunkOut.length > 0 && firstTokenMs === 0) {
                  firstTokenMs = Math.max(1, Date.now() - startedAt);
                }
                break;
              }
              const out = transformer.push(value);
              if (out.length > 0) {
                firstChunkOut += out;
              }
              if (transformer.sawMeaningfulOutput) {
                firstTokenMs = Math.max(1, Date.now() - startedAt);
                break;
              }
            }
          }
        } catch (err) {
          preCommitErr = err;
        } finally {
          clearFtTimer();
        }

        if (preCommitErr) {
          try {
            await reader?.cancel();
          } catch {
            // Ignore already closed stream
          }
          if (clientAbort.signal.aborted) {
            store.recordRequest({
              sessionId,
              accountId: account.id,
              accountName: account.name,
              proxyKeyId: authResult.keyId,
              model: modelId,
              stream: true,
              status: 499,
              latencyMs: Date.now() - startedAt,
              error: "Client closed connection",
            });
            return;
          }
          const message = timedOutMessage || formatFetchError(preCommitErr);
          pool.recordAccountFailure(account.id, { status: 0, transportError: message, bucket });
          skippedAccountIds.add(account.id);
          lastFailure = {
            status: 502,
            message: `Mistral stream failed before first token (${account.name}): ${message}`,
            type: "server_error",
            code: timedOutMessage ? "upstream_first_token_timeout" : "upstream_transport_error",
          };
          if (hasMoreCandidatesAfter(attempt)) {
            failovers += 1;
            continue;
          }
          break;
        }

        // First chunk (or clean EOF) received — mark success, pin session, and commit SSE stream.
        pool.recordAccountSuccess(account.id);
        pool.pinSession(sessionId, account.id);
        store.touchAccountUsed(account.id);

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          ...commonResponseHeaders,
        });
        if (firstChunkOut.length > 0 && !res.writableEnded) {
          res.write(firstChunkOut);
        }

        let streamError = "";
        try {
          if (reader && !streamDone) {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              const out = transformer.push(value);
              if (out.length > 0 && !res.writableEnded) {
                if (firstTokenMs === 0) firstTokenMs = Math.max(1, Date.now() - startedAt);
                res.write(out);
              }
            }
          }
          const tail = transformer.flush();
          if (tail.length > 0 && !res.writableEnded) {
            res.write(tail);
          }
        } catch (err) {
          if (!clientAbort.signal.aborted) {
            streamError = err instanceof Error ? err.message : String(err);
          }
        } finally {
          try {
            await reader?.cancel();
          } catch {
            // Ignore already closed stream
          }
          if (!res.writableEnded) res.end();
        }

        const priced = calculateUsageCost(modelId, transformer.usage, storedModels);
        store.recordRequest({
          sessionId,
          accountId: account.id,
          accountName: account.name,
          proxyKeyId: authResult.keyId,
          model: modelId,
          stream: true,
          status: streamError ? 502 : clientAbort.signal.aborted ? 499 : 200,
          latencyMs: Date.now() - startedAt,
          firstTokenMs,
          inputTokens: priced.inputTokens,
          cacheReadTokens: priced.cacheReadTokens,
          outputTokens: priced.outputTokens,
          totalTokens: priced.totalTokens,
          costUsd: priced.costUsd,
          unpricedTokens: priced.unpricedTokens,
          error: streamError,
        });
        return;
      } finally {
        clearAttemptTimers();
        pool.releaseAccount(account.id);
      }
    }

    // All failover candidates failed
    store.recordRequest({
      sessionId,
      accountId: lastAccount?.id ?? "",
      accountName: lastAccount?.name ?? "",
      model: modelId,
      proxyKeyId: authResult.keyId,
      stream: isStream,
      status: lastFailure.status,
      latencyMs: Date.now() - startedAt,
      error: lastFailure.message,
    });
    sendOpenAiError(res, lastFailure.status, lastFailure.message, {
      type: lastFailure.type,
      code: lastFailure.code,
    });
  } finally {
    req.off("close", onClientClose);
  }
}
