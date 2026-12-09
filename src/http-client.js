import net, { isIP } from "node:net";
import tls from "node:tls";
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

const CONNECT_TIMEOUT_MS = 15_000;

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

/**
 * Build a custom undici connector that strictly binds every outbound TCP/TLS socket
 * to `localAddress` (undici's built-in buildConnector does not forward localAddress).
 */
function createLocalAddressConnector(localAddress, family, timeoutMs = CONNECT_TIMEOUT_MS) {
  return (opts, cb) => {
    const targetHost = opts.hostname || opts.host;
    const protocol = opts.protocol || "https:";
    const port = Number(opts.port) || (protocol === "https:" ? 443 : 80);
    let settled = false;
    let timer = null;

    const done = (err, socket) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      cb(err, socket);
    };

    const rawSocket =
      opts.httpSocket ||
      net.connect({
        host: targetHost,
        port,
        localAddress,
        family,
        autoSelectFamily: false,
        noDelay: true,
        keepAlive: true,
      });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = new Error(`Connect timeout after ${timeoutMs}ms (localAddress=${localAddress})`);
        err.code = "UND_ERR_CONNECT_TIMEOUT";
        rawSocket.destroy(err);
        done(err, null);
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    if (protocol === "https:") {
      const servername = opts.servername || (isIP(targetHost) === 0 ? targetHost : undefined);
      const tlsSocket = tls.connect({
        socket: rawSocket,
        ...(servername ? { servername } : {}),
        ALPNProtocols: ["http/1.1"],
      });
      tlsSocket.once("secureConnect", () => done(null, tlsSocket));
      tlsSocket.once("error", (err) => {
        rawSocket.destroy();
        done(err, null);
      });
      rawSocket.once("error", (err) => {
        tlsSocket.destroy(err);
        done(err, null);
      });
      return;
    }

    rawSocket.once("connect", () => done(null, rawSocket));
    rawSocket.once("error", (err) => done(err, null));
  };
}

function createUpstreamDispatcher(localAddress = "") {
  const ip = normalizeLocalAddress(localAddress);
  const family = ip ? isIP(ip) : 0;
  const options = {
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 300_000,
    headersTimeout: 0,
    bodyTimeout: 0,
    pipelining: 1,
    connect: family > 0 ? createLocalAddressConnector(ip, family, CONNECT_TIMEOUT_MS) : { timeout: CONNECT_TIMEOUT_MS },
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
