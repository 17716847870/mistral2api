import { isIP } from "node:net";
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

function hasProxyEnv(env = process.env) {
  return Boolean(
    String(env.HTTP_PROXY || env.http_proxy || "").trim() ||
      String(env.HTTPS_PROXY || env.https_proxy || "").trim(),
  );
}

function normalizeLocalAddress(localAddress) {
  const ip = String(localAddress ?? "").trim();
  return ip && isIP(ip) > 0 ? ip : "";
}

function createUpstreamDispatcher(localAddress = "") {
  const ip = normalizeLocalAddress(localAddress);
  const family = ip ? isIP(ip) : 0;
  const connect = {
    timeout: 15_000,
    ...(family > 0 ? { localAddress: ip, family } : {}),
  };
  const options = {
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 300_000,
    headersTimeout: 0,
    bodyTimeout: 0,
    pipelining: 1,
    connect,
  };
  return hasProxyEnv() ? new EnvHttpProxyAgent(options) : new Agent(options);
}

const dispatchersByIp = new Map();

export function getUpstreamDispatcher(localAddress = "") {
  const key = normalizeLocalAddress(localAddress);
  let dispatcher = dispatchersByIp.get(key);
  if (!dispatcher) {
    dispatcher = createUpstreamDispatcher(key);
    dispatchersByIp.set(key, dispatcher);
  }
  return dispatcher;
}

export function upstreamFetch(url, init = {}) {
  const { localAddress, dispatcher, ...fetchInit } = init;
  return undiciFetch(url, {
    dispatcher: dispatcher ?? getUpstreamDispatcher(localAddress),
    ...fetchInit,
  });
}

export async function closeHttpClient() {
  if (dispatchersByIp.size === 0) return;
  const current = [...dispatchersByIp.values()];
  dispatchersByIp.clear();
  await Promise.allSettled(
    current.map(async (dispatcher) => {
      try {
        await dispatcher.close();
      } catch {
        // Ignore already closed dispatcher
      }
    }),
  );
}
