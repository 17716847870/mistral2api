import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sha256Hex } from "./db.js";

const SESSION_COOKIE = "mvg_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function safeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseCookies(header) {
  const map = new Map();
  if (typeof header !== "string" || header.length === 0) return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) map.set(key, val);
  }
  return map;
}

export function extractBearerOrHeader(req, altHeader = "x-api-key") {
  const alt = req.headers?.[altHeader];
  if (typeof alt === "string" && alt.trim().length > 0) return alt.trim();
  const auth = req.headers?.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1].trim().length > 0) return match[1].trim();
  }
  return "";
}

export class AuthManager {
  constructor(config, store, options = {}) {
    this.config = config;
    this.store = store;
    this.generatedAdminToken = null;
    this.proxyOnly = options.proxyOnly === true;

    if (this.proxyOnly) {
      this.adminHash = "";
      this.signingKey = Buffer.alloc(0);
      return;
    }

    if (config.adminToken && config.adminToken.length > 0) {
      this.adminHash = sha256Hex(config.adminToken);
    } else {
      const existingHash = store.getRawSetting("admin_token_hash");
      if (existingHash && /^[0-9a-f]{64}$/.test(existingHash)) {
        this.adminHash = existingHash;
      } else {
        const token = randomBytes(24).toString("base64url");
        this.adminHash = sha256Hex(token);
        store.setRawSetting("admin_token_hash", this.adminHash);
        this.generatedAdminToken = token;
      }
    }

    this.signingKey = createHmac("sha256", store.masterKey)
      .update(this.adminHash)
      .digest();
  }

  verifyAdminToken(candidate) {
    if (typeof candidate !== "string" || candidate.trim().length === 0) return false;
    return safeEqual(sha256Hex(candidate.trim()), this.adminHash);
  }

  createSessionToken() {
    const exp = Date.now() + SESSION_TTL_MS;
    const nonce = randomBytes(16).toString("hex");
    const payload = `${exp}.${nonce}`;
    const sig = createHmac("sha256", this.signingKey).update(payload).digest("hex");
    return `${payload}.${sig}`;
  }

  verifySessionToken(token) {
    if (typeof token !== "string") return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const payload = `${expStr}.${nonce}`;
    const expected = createHmac("sha256", this.signingKey).update(payload).digest("hex");
    return safeEqual(sig, expected);
  }

  sessionCookieHeader(req, token, clear = false) {
    const isSecure =
      req.socket?.encrypted === true ||
      (this.config.trustProxy && String(req.headers?.["x-forwarded-proto"] ?? "").toLowerCase() === "https");
    const parts = [
      `${SESSION_COOKIE}=${clear ? "" : token}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Strict",
      clear ? "Max-Age=0" : `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    ];
    if (isSecure) parts.push("Secure");
    return parts.join("; ");
  }

  authenticateAdmin(req) {
    // 1. Direct token header (Bearer or X-Admin-Token)
    const token = extractBearerOrHeader(req, "x-admin-token");
    if (token && this.verifyAdminToken(token)) {
      return { ok: true, via: "token" };
    }
    // 2. Signed HttpOnly session cookie
    const cookies = parseCookies(req.headers?.cookie);
    const cookieToken = cookies.get(SESSION_COOKIE);
    if (cookieToken && this.verifySessionToken(cookieToken)) {
      // Enforce same-origin check on mutating requests when authenticated by cookie.
      const method = String(req.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        if (!this.#isSameOrigin(req)) {
          return { ok: false, status: 403, error: "Cross-origin state-changing request rejected." };
        }
      }
      return { ok: true, via: "cookie" };
    }
    return { ok: false, status: 401, error: "Admin authentication required." };
  }

  #isSameOrigin(req) {
    const fetchSite = String(req.headers?.["sec-fetch-site"] ?? "").toLowerCase();
    if (fetchSite === "cross-site" || fetchSite === "same-site") return false;
    const host = String(
      (this.config.trustProxy ? req.headers?.["x-forwarded-host"] : undefined) || req.headers?.host || "",
    )
      .split(",")[0]
      .trim()
      .toLowerCase();
    const originHeader = req.headers?.origin;
    if (typeof originHeader === "string" && originHeader.length > 0 && originHeader !== "null") {
      try {
        return new URL(originHeader).host.toLowerCase() === host;
      } catch {
        return false;
      }
    }
    return fetchSite === "same-origin" || fetchSite === "";
  }

  authenticateProxy(req) {
    const token = extractBearerOrHeader(req, "x-api-key");

    // Static keys from PROXY_API_KEYS env var
    if (token && this.config.proxyApiKeys.length > 0) {
      for (const staticKey of this.config.proxyApiKeys) {
        if (safeEqual(token, staticKey)) {
          return { ok: true, keyId: "env", keyName: "env" };
        }
      }
    }

    // Dynamic keys stored in SQLite
    if (token) {
      const found = this.store.verifyProxyKey(token);
      if (found) {
        return {
          ok: true,
          keyId: found.id,
          keyName: found.name,
          armorEnabled: found.armorEnabled === true,
          armorProfile: found.armorProfile,
        };
      }
    }

    if (this.config.allowUnauthenticatedProxy && !token) {
      return { ok: true, keyId: "", keyName: "open" };
    }

    return {
      ok: false,
      status: 401,
      error: token ? "Invalid gateway API key." : "Missing API key (use Authorization: Bearer <key>).",
    };
  }
}
