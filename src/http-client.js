import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

function hasProxyEnv(env = process.env) {
  return Boolean(
    String(env.HTTP_PROXY || env.http_proxy || "").trim() ||
      String(env.HTTPS_PROXY || env.https_proxy || "").trim(),
  );
}

function createUpstreamDispatcher() {
  const options = {
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 300_000,
    headersTimeout: 0,
    bodyTimeout: 0,
    pipelining: 1,
    connect: {
      timeout: 15_000,
    },
  };
  return hasProxyEnv() ? new EnvHttpProxyAgent(options) : new Agent(options);
}

let sharedDispatcher = null;

export function getUpstreamDispatcher() {
  if (!sharedDispatcher) {
    sharedDispatcher = createUpstreamDispatcher();
  }
  return sharedDispatcher;
}

export function upstreamFetch(url, init = {}) {
  return undiciFetch(url, {
    dispatcher: getUpstreamDispatcher(),
    ...init,
  });
}

export async function closeHttpClient() {
  if (!sharedDispatcher) return;
  const current = sharedDispatcher;
  sharedDispatcher = null;
  try {
    await current.close();
  } catch {
    // Ignore already closed dispatcher
  }
}
