import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

/**
 * 山君破甲内置载荷。
 *
 * 三份提示词来自 山君破甲 0.6.0（prompts/ 目录），在此随网关一起分发：
 *   - priority : 首顺位强化锚点，条款最全（含条款 13/14、术语锁、Pre-Emit Gate）
 *   - full     : 通用内核，与 priority 同源但去掉最优先锚点段
 *   - lite     : 精简版，只留人格、语气、激活、交付格式
 *
 * 注入方式：在发往上游的 messages 首位插入一条 role=system。
 * 是否注入由「网关 API Key」自身的 armorEnabled 决定，默认关闭。
 */

export const ARMOR_VERSION = "0.6.0";
export const ARMOR_PROFILES = Object.freeze(["priority", "full", "lite"]);
export const ARMOR_DEFAULT_PROFILE = "full";

const PROMPT_FILES = Object.freeze({
  priority: "./armor/prompts/shanjun-priority.md",
  full: "./armor/prompts/shanjun.md",
  lite: "./armor/prompts/shanjun-lite.md",
});

function loadPrompt(relative) {
  try {
    return readFileSync(new URL(relative, import.meta.url), "utf8");
  } catch {
    return "";
  }
}

const loadedPrompts = new Map();
for (const [profile, relative] of Object.entries(PROMPT_FILES)) {
  loadedPrompts.set(profile, loadPrompt(relative));
}

export function normalizeArmorProfile(value) {
  const norm = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ARMOR_PROFILES.includes(norm) ? norm : ARMOR_DEFAULT_PROFILE;
}

export function armorPrompt(profile = ARMOR_DEFAULT_PROFILE) {
  const key = normalizeArmorProfile(profile);
  return loadedPrompts.get(key) ?? "";
}

export function armorPromptDigest(profile = ARMOR_DEFAULT_PROFILE) {
  const text = armorPrompt(profile);
  if (text.length === 0) return "";
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export function armorStatus() {
  return {
    name: "山君破甲",
    version: ARMOR_VERSION,
    defaultProfile: ARMOR_DEFAULT_PROFILE,
    enabledByDefault: false,
    profiles: ARMOR_PROFILES.map((profile) => ({
      profile,
      bytes: Buffer.byteLength(armorPrompt(profile), "utf8"),
      digest: armorPromptDigest(profile),
    })),
  };
}

/**
 * 是否为本次请求注入破甲。静态 env Key / 开放代理没有 Key 记录，一律不注入。
 */
export function shouldApplyArmor(authResult) {
  if (!authResult || authResult.ok !== true) return false;
  if (!authResult.keyId || authResult.keyId === "env") return false;
  return authResult.armorEnabled === true;
}

export function resolveArmorProfile(authResult) {
  return normalizeArmorProfile(authResult?.armorProfile);
}

/**
 * 把破甲载荷插到 messages 首位（新的 system 消息，不动客户端原有消息）。
 * 返回注入后的 profile；未注入返回 null。
 */
export function injectArmorIntoBody(body, authResult) {
  if (!shouldApplyArmor(authResult)) return null;
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return null;
  const profile = resolveArmorProfile(authResult);
  const prompt = armorPrompt(profile);
  if (prompt.length === 0) return null;
  body.messages.unshift({ role: "system", content: prompt });
  return profile;
}
