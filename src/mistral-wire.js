import { createHash } from "node:crypto";
import { mapReasoningEffort } from "./catalogue.js";

/** Fields Mistral's strict message schema rejects outright (422 extra_forbidden). */
export const STRIPPED_WIRE_FIELDS = [
  "reasoning_content",
  "reasoning",
  "cache_control",
  "provider_metadata",
];

const VALID_MISTRAL_TOOL_ID = /^[A-Za-z0-9]{9}$/;

/**
 * Deterministic 9-character alphanumeric tool-call id matching Mistral's schema.
 * Hashing the full id avoids collisions on shared prefixes (`call_...`, `chatcmpltool...`).
 */
export function shortToolId(original, attempt = 0, serial = undefined) {
  const seed = `${String(original)}#${attempt}${serial === undefined ? "" : `#${serial}`}`;
  let first = 2166136261;
  let second = 0x811c9dc5 ^ 0x5bf03635;
  for (let index = 0; index < seed.length; index += 1) {
    const code = seed.charCodeAt(index);
    first ^= code;
    first = Math.imul(first, 16777619) >>> 0;
    second = Math.imul(second ^ code, 2654435761) >>> 0;
  }
  const body = `${first.toString(36).padStart(7, "0")}${second.toString(36).padStart(5, "0")}`;
  return `c${body}`.slice(0, 9);
}

const HASH_SEGMENT_HALF_LIMIT = 32_768;
const HASH_SEGMENT_FULL_LIMIT = HASH_SEGMENT_HALF_LIMIT * 2;

function updateBoundedHash(hash, text) {
  if (typeof text !== "string" || text.length === 0) return false;
  if (text.length <= HASH_SEGMENT_FULL_LIMIT) {
    hash.update(text);
  } else {
    hash.update(text.slice(0, HASH_SEGMENT_HALF_LIMIT));
    hash.update(`:len=${text.length}:`);
    hash.update(text.slice(-HASH_SEGMENT_HALF_LIMIT));
  }
  return true;
}

function updateContentSeed(hash, content, depth = 0) {
  if (depth > 8 || content === null || content === undefined) return false;
  if (typeof content === "string") {
    return updateBoundedHash(hash, content);
  }
  if (typeof content === "number" || typeof content === "boolean") {
    return updateBoundedHash(hash, String(content));
  }
  if (Array.isArray(content)) {
    let seeded = false;
    for (const part of content) {
      if (updateContentSeed(hash, part, depth + 1)) {
        hash.update("\n");
        seeded = true;
      }
    }
    return seeded;
  }
  if (typeof content !== "object") return false;

  if (typeof content.text === "string" && content.text.length > 0) {
    return updateBoundedHash(hash, content.text);
  }
  if (content.type === "image_url") {
    const url = typeof content.image_url === "string" ? content.image_url : content.image_url?.url;
    if (typeof url === "string" && url.length > 0) {
      hash.update("img:");
      return updateBoundedHash(hash, url);
    }
  }
  if (content.type === "image") {
    const src = typeof content.url === "string" ? content.url : content.source?.data;
    if (typeof src === "string" && src.length > 0) {
      hash.update("img:");
      return updateBoundedHash(hash, src);
    }
  }
  if (content.content !== undefined && updateContentSeed(hash, content.content, depth + 1)) {
    return true;
  }
  if (content.output !== undefined && updateContentSeed(hash, content.output, depth + 1)) {
    return true;
  }
  if (content.json !== undefined) {
    try {
      return updateBoundedHash(hash, JSON.stringify(content.json));
    } catch {
      return false;
    }
  }
  return false;
}

function updateMessageSeed(hash, msg) {
  if (!msg || typeof msg !== "object") return false;
  const role = String(msg.role ?? "");
  let msgSeeded = false;
  hash.update(`role:${role}\n`);

  if (updateContentSeed(hash, msg.content)) {
    hash.update("\n");
    msgSeeded = true;
  }
  return msgSeeded;
}

/**
 * Derive a stable session id for sticky routing (`x-affinity`) and account affinity.
 * Uses explicit client headers / metadata first; falls back to hashing all leading
 * system/developer prompts plus the full first `user` message (head+tail bounded for
 * large payloads) so long `<system-reminder>` wrappers never collide across unrelated
 * users while Turn 1..N stay 100% consistent without drifting on assistant/thinking history.
 */
export function deriveSessionId(headers = {}, body = {}) {
  const candidates = [
    headers["x-session-id"],
    headers["x-conversation-id"],
    headers["x-affinity"],
    headers["x-session-affinity"],
    headers["x-claude-code-session-id"],
    headers["session-id"],
    headers["session_id"],
    headers["conversation-id"],
    headers["conversation_id"],
    headers["thread-id"],
    headers["thread_id"],
    body?.prompt_cache_key,
    body?.metadata?.session_id,
    body?.metadata?.conversation_id,
    body?.session_id,
    body?.user,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim().slice(0, 128);
    }
  }
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (messages.length === 0) return "";
  const hash = createHash("sha256");
  let seeded = false;

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role ?? "");
    if (updateMessageSeed(hash, msg)) {
      seeded = true;
    }
    if (role === "user") break;
  }
  return seeded ? `auto-${hash.digest("hex").slice(0, 16)}` : "";
}

/**
 * Sticky-routing header for Mistral's own hosts (`*.mistral.ai`), matching Vibe CLI.
 */
export function affinityHeader(baseURL, sessionId, enabled = true) {
  if (enabled === false) return {};
  if (typeof sessionId !== "string" || sessionId.length === 0) return {};
  let host = "";
  try {
    host = new URL(baseURL).hostname.toLowerCase();
  } catch {
    return {};
  }
  if (host !== "mistral.ai" && !host.endsWith(".mistral.ai")) return {};
  const safeId = /^[\x21-\x7E]{1,128}$/.test(sessionId)
    ? sessionId
    : createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 32);
  return { "x-affinity": safeId };
}

function extractPlainText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (typeof block === "string") {
      text += block;
      continue;
    }
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    }
  }
  return text;
}

function normalizeImagePart(part) {
  if (!part || typeof part !== "object") return null;
  if (part.type === "image_url") {
    if (typeof part.image_url === "string" && part.image_url.length > 0) {
      return { type: "image_url", image_url: part.image_url };
    }
    if (part.image_url && typeof part.image_url.url === "string" && part.image_url.url.length > 0) {
      return { type: "image_url", image_url: part.image_url.url };
    }
  }
  if (part.type === "image") {
    if (typeof part.url === "string" && part.url.length > 0) {
      return { type: "image_url", image_url: part.url };
    }
    if (part.source?.type === "base64" && typeof part.source.data === "string") {
      const mime = part.source.media_type || "image/png";
      return { type: "image_url", image_url: `data:${mime};base64,${part.source.data}` };
    }
  }
  return null;
}

const TEXT_BLOCK_TYPES = new Set([
  "text",
  "input_text",
  "output_text",
  "summary_text",
]);

/**
 * Convert a structured content block to text without dropping history.
 *
 * Some OpenAI-compatible clients wrap tool output in `input_text`,
 * `output_text`, or nested `tool_result` blocks. Mistral only accepts tool
 * content as a string, so preserve every textual/JSON payload deterministically
 * instead of silently turning unknown block types into an empty result.
 */
function extractStructuredText(content, depth = 0) {
  if (depth > 12) return "";
  if (typeof content === "string") return content;
  if (typeof content === "number" || typeof content === "boolean") return String(content);
  if (content === null || content === undefined) return "";

  if (Array.isArray(content)) {
    return content
      .map((part) => extractStructuredText(part, depth + 1))
      .filter((part) => part.length > 0)
      .join("\n");
  }

  if (typeof content !== "object") return "";
  if (normalizeImagePart(content)) return "";

  const type = typeof content.type === "string" ? content.type : "";
  if (TEXT_BLOCK_TYPES.has(type) && typeof content.text === "string") return content.text;
  if (typeof content.text === "string") return content.text;
  if (typeof content.content === "string") return content.content;
  if (content.content !== undefined) {
    const nested = extractStructuredText(content.content, depth + 1);
    if (nested.length > 0) return nested;
  }
  if (typeof content.output === "string") return content.output;
  if (content.output !== undefined) {
    const nested = extractStructuredText(content.output, depth + 1);
    if (nested.length > 0) return nested;
  }
  if (content.json !== undefined) {
    const nested = extractStructuredText(content.json, depth + 1);
    if (nested.length > 0) return nested;
  }

  try {
    return JSON.stringify(content);
  } catch {
    return "";
  }
}

function isImageBlock(part) {
  if (!part || typeof part !== "object") return false;
  if (part.type === "image_url") {
    if (typeof part.image_url === "string") return part.image_url.length > 0;
    return Boolean(part.image_url && typeof part.image_url.url === "string" && part.image_url.url.length > 0);
  }
  if (part.type === "image") {
    if (typeof part.url === "string" && part.url.length > 0) return true;
    return part.source?.type === "base64" && typeof part.source.data === "string";
  }
  return false;
}

/**
 * Enforce Mistral's 20-image cap while preserving prefix-cache stability.
 *
 * When a transcript exceeds `maxImages`, oldest images are replaced in fixed
 * `countQuantum` batches (default 4) so turns 21-24 share a byte-identical prefix.
 * The "not a failed read" wording prevents models from assuming a read error and looping.
 */
export function offloadExcessImages(messages, { maxImages = 20, countQuantum = 4, policy = "offload" } = {}) {
  if (policy !== "offload" || !Array.isArray(messages) || messages.length === 0) {
    return { messages, offloadedCount: 0 };
  }

  let totalImages = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (isImageBlock(part)) totalImages += 1;
    }
  }

  if (totalImages <= maxImages) {
    return { messages, offloadedCount: 0 };
  }

  const quantum = Math.max(1, Math.floor(countQuantum));
  const excess = totalImages - maxImages;
  const removeCount = Math.min(totalImages, Math.ceil(excess / quantum) * quantum);

  let seenIndex = 0;
  const out = messages.map((msg) => {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) return msg;
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (!isImageBlock(part)) return part;
      seenIndex += 1;
      if (seenIndex <= removeCount) {
        changed = true;
        return {
          type: "text",
          text: `[image omitted from this request to stay inside the image limit (not a failed read); image #${seenIndex}]`,
        };
      }
      return part;
    });
    if (!changed) return msg;
    if (nextContent.every((p) => p && p.type === "text")) {
      return { ...msg, content: nextContent.map((p) => p.text).join("\n") };
    }
    return { ...msg, content: nextContent };
  });

  return { messages: out, offloadedCount: removeCount };
}

function stringifyArguments(args) {
  if (typeof args === "string") return args;
  if (args === undefined || args === null) return "{}";
  try {
    return JSON.stringify(args);
  } catch {
    return "{}";
  }
}

/**
 * Convert OpenAI-format messages into strict Mistral-schema messages:
 * - Normalizes tool call IDs to 9 alphanumeric chars (preserving valid 9-char IDs)
 * - Moves tool-result images into an adjacent follow-up `user` message
 * - Converts inbound `reasoning_content` to Mistral `thinking` content chunks (if replayReasoning)
 * - Strips all undeclared fields to prevent Mistral 422 errors
 */
function toMistralMessagesWithStats(messages, { replayReasoning = true } = {}) {
  const out = [];
  const idMap = new Map();
  const usedIds = new Set();
  let imageCount = 0;

  const normalizeId = (original) => {
    const key = typeof original === "string" && original.length > 0 ? original : "call";
    const known = idMap.get(key);
    if (known !== undefined) return known;
    if (VALID_MISTRAL_TOOL_ID.test(key) && !usedIds.has(key)) {
      usedIds.add(key);
      idMap.set(key, key);
      return key;
    }
    let attempt = 0;
    let candidate = shortToolId(key, attempt);
    while (usedIds.has(candidate)) {
      attempt += 1;
      candidate = shortToolId(key, attempt);
    }
    usedIds.add(candidate);
    idMap.set(key, candidate);
    return candidate;
  };

  let system = "";
  let sawConversation = false;
  const pendingToolImages = [];

  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    imageCount += pendingToolImages.length;
    out.push({
      role: "user",
      content: [
        { type: "text", text: "[image(s) returned by the preceding tool call(s)]" },
        ...pendingToolImages.splice(0),
      ],
    });
  };

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role;
    if (role !== "tool") flushToolImages();

    if (!sawConversation && (role === "system" || role === "developer")) {
      const text = extractPlainText(msg.content).trim();
      if (text.length > 0) system = system.length > 0 ? `${system}\n\n${text}` : text;
      continue;
    }

    sawConversation = true;

    if (role === "system" || role === "developer") {
      const text = extractPlainText(msg.content).trim();
      if (text.length > 0) {
        out.push({ role: "user", content: `<system-reminder>\n${text}\n</system-reminder>` });
      }
      continue;
    }

    if (role === "user") {
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content });
        continue;
      }
      if (!Array.isArray(msg.content)) {
        const text = extractStructuredText(msg.content);
        out.push({ role: "user", content: text });
        continue;
      }
      const parts = [];
      let hasNonText = false;
      for (let i = 0; i < msg.content.length; i += 1) {
        const block = msg.content[i];
        if (typeof block === "string") {
          if (block.length > 0) parts.push({ type: "text", text: block });
          continue;
        }
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          parts.push({ type: "text", text: block.text });
          continue;
        }
        const img = normalizeImagePart(block);
        if (img) {
          parts.push(img);
          imageCount += 1;
          hasNonText = true;
          continue;
        }
        const text = extractStructuredText(block);
        if (text.length > 0) parts.push({ type: "text", text });
      }
      let content;
      if (hasNonText) {
        content = parts;
      } else if (parts.length === 0) {
        content = "";
      } else if (parts.length === 1) {
        content = parts[0].text;
      } else {
        let joined = "";
        for (let i = 0; i < parts.length; i += 1) joined += parts[i].text;
        content = joined;
      }
      out.push({ role: "user", content });
      continue;
    }

    if (role === "assistant") {
      let text = typeof msg.content === "string" ? msg.content : "";
      const thinking = [];

      if (replayReasoning) {
        const inlineReasoning =
          typeof msg.reasoning_content === "string"
            ? msg.reasoning_content
            : typeof msg.reasoning === "string"
              ? msg.reasoning
              : "";
        if (inlineReasoning.length > 0) {
          thinking.push({ type: "thinking", thinking: [{ type: "text", text: inlineReasoning }] });
        }
      }

      if (Array.isArray(msg.content)) {
        for (let i = 0; i < msg.content.length; i += 1) {
          const block = msg.content[i];
          if (!block || typeof block !== "object") continue;
          if (block.type === "text" && typeof block.text === "string") {
            text += block.text;
          } else if (block.type === "thinking" && replayReasoning) {
            const items = Array.isArray(block.thinking) ? block.thinking : [];
            const texts = [];
            for (let j = 0; j < items.length; j += 1) {
              const item = items[j];
              if (item && typeof item === "object" && typeof item.text === "string" && item.text.length > 0) {
                texts.push({ type: "text", text: item.text });
              }
            }
            if (texts.length > 0) thinking.push({ type: "thinking", thinking: texts });
          } else if (block.type === "reasoning" && replayReasoning && typeof block.text === "string" && block.text.length > 0) {
            thinking.push({ type: "thinking", thinking: [{ type: "text", text: block.text }] });
          }
        }
      }

      const toolCalls = [];
      if (Array.isArray(msg.tool_calls)) {
        for (let i = 0; i < msg.tool_calls.length; i += 1) {
          const call = msg.tool_calls[i];
          if (!call || typeof call !== "object") continue;
          toolCalls.push({
            id: normalizeId(call.id),
            type: "function",
            function: {
              name: String(call.function?.name ?? call.name ?? "tool"),
              arguments: stringifyArguments(call.function?.arguments ?? call.arguments),
            },
          });
        }
      }

      if (thinking.length === 0 && text.length === 0 && toolCalls.length === 0) continue;

      const content =
        thinking.length > 0
          ? [...thinking, ...(text.length > 0 ? [{ type: "text", text }] : [])]
          : text;
      const clean = { role: "assistant", content };
      if (toolCalls.length > 0) clean.tool_calls = toolCalls;
      out.push(clean);
      continue;
    }

    if (role === "tool") {
      const toolId = normalizeId(msg.tool_call_id);
      if (Array.isArray(msg.content)) {
        for (let i = 0; i < msg.content.length; i += 1) {
          const img = normalizeImagePart(msg.content[i]);
          if (img) pendingToolImages.push(img);
        }
      }
      const text = extractStructuredText(msg.content);
      out.push({
        role: "tool",
        tool_call_id: toolId,
        content: text,
      });
    }
  }

  flushToolImages();
  if (system.length > 0) out.unshift({ role: "system", content: system });
  return { messages: out, imageCount };
}

export function toMistralMessages(messages, options = {}) {
  return toMistralMessagesWithStats(messages, options).messages;
}

/**
 * In-place removal of fields Mistral's API rejects with 422.
 */
export function stripWireFieldsInPlace(body) {
  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      if (!msg || typeof msg !== "object") continue;
      // Check property existence before delete so V8 fast-property hidden classes stay intact.
      for (const field of STRIPPED_WIRE_FIELDS) {
        if (Object.hasOwn(msg, field)) delete msg[field];
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          if (call && typeof call === "object") {
            for (const field of STRIPPED_WIRE_FIELDS) {
              if (Object.hasOwn(call, field)) delete call[field];
            }
          }
        }
      }
    }
  }
  return body;
}

/**
 * Belt-and-suspenders removal of fields Mistral's API rejects with 422.
 */
export function stripWireFields(json) {
  let body;
  try {
    body = JSON.parse(json);
  } catch {
    return json;
  }
  stripWireFieldsInPlace(body);
  return JSON.stringify(body);
}

function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const fn = tool.type === "function" && tool.function ? tool.function : tool;
    const name = fn?.name;
    if (typeof name !== "string" || name.length === 0) continue;
    const params = fn.parameters ?? fn.inputSchema ?? fn.schema;
    out.push({
      type: "function",
      function: {
        name,
        description: typeof fn.description === "string" ? fn.description : "",
        parameters: params && typeof params === "object" ? params : { type: "object", properties: {} },
      },
    });
  }
  return out;
}

const VALID_MISTRAL_TOOL_CHOICES = new Set(["auto", "none", "any", "required"]);

function normalizeToolChoice(rawChoice, tools) {
  if (rawChoice === undefined || rawChoice === null) return "auto";
  if (typeof rawChoice === "string") {
    const lower = rawChoice.trim().toLowerCase();
    return VALID_MISTRAL_TOOL_CHOICES.has(lower) ? lower : "auto";
  }
  if (typeof rawChoice === "object") {
    const rawType = typeof rawChoice.type === "string" ? rawChoice.type.trim().toLowerCase() : "";
    if (VALID_MISTRAL_TOOL_CHOICES.has(rawType)) {
      return rawType;
    }
    if (rawType === "allowed_tools") {
      const mode = typeof rawChoice.mode === "string" ? rawChoice.mode.trim().toLowerCase() : "";
      return mode === "required" ? "required" : "auto";
    }
    const fnName =
      typeof rawChoice.function?.name === "string" && rawChoice.function.name.trim().length > 0
        ? rawChoice.function.name.trim()
        : typeof rawChoice.name === "string" && rawChoice.name.trim().length > 0
          ? rawChoice.name.trim()
          : "";
    if (fnName.length > 0 && tools.some((t) => t?.function?.name === fnName)) {
      return { type: "function", function: { name: fnName } };
    }
  }
  return "auto";
}

function normalizeResponseFormat(rawFormat) {
  if (!rawFormat || typeof rawFormat !== "object") return undefined;
  const type = typeof rawFormat.type === "string" ? rawFormat.type.trim() : "";
  if (type === "text" || type === "json_object") {
    return { type };
  }
  if (type === "json_schema") {
    if (rawFormat.json_schema && typeof rawFormat.json_schema === "object") {
      return rawFormat;
    }
    if (rawFormat.schema && typeof rawFormat.schema === "object") {
      return {
        type: "json_schema",
        json_schema: {
          name: typeof rawFormat.name === "string" && rawFormat.name.trim().length > 0 ? rawFormat.name.trim() : "response",
          schema: rawFormat.schema,
          ...(typeof rawFormat.strict === "boolean" ? { strict: rawFormat.strict } : {}),
        },
      };
    }
  }
  return rawFormat;
}

/**
 * Prepare a full Mistral `/v1/chat/completions` JSON request body from an OpenAI client body.
 * `bucket` controls billing attribution: `"vibe"` attaches `metadata.call_source`
 * (default `"vibe_code"`), while `"api"` omits it so Mistral bills the Studio/API budget.
 */
export function prepareMistralPayload(openaiBody, { modelEntry, settings, bucket = "vibe" }) {
  const canThink =
    modelEntry?.reasoning === true ||
    (Array.isArray(modelEntry?.levels) && modelEntry.levels.length > 0);

  const { messages: rawMessages, imageCount } = toMistralMessagesWithStats(openaiBody.messages, {
    replayReasoning: settings.replayReasoning !== false && canThink,
  });

  const maxImages = settings.imageMaxImages ?? 20;
  const imagePolicy = settings.imageCapPolicy ?? "offload";
  const { messages, offloadedCount } =
    imagePolicy === "offload" && imageCount > maxImages
      ? offloadExcessImages(rawMessages, {
          maxImages,
          countQuantum: settings.imageCountQuantum ?? 4,
          policy: imagePolicy,
        })
      : { messages: rawMessages, offloadedCount: 0 };

  const body = {
    model: openaiBody.model,
    stream: openaiBody.stream === true,
    messages,
  };

  if (typeof openaiBody.temperature === "number" && Number.isFinite(openaiBody.temperature)) {
    body.temperature = Math.min(1.5, Math.max(0, openaiBody.temperature));
  }
  if (typeof openaiBody.top_p === "number" && Number.isFinite(openaiBody.top_p)) {
    body.top_p = Math.min(1, Math.max(0, openaiBody.top_p));
  }
  if (typeof openaiBody.presence_penalty === "number" && Number.isFinite(openaiBody.presence_penalty)) {
    body.presence_penalty = Math.min(2, Math.max(-2, openaiBody.presence_penalty));
  }
  if (typeof openaiBody.frequency_penalty === "number" && Number.isFinite(openaiBody.frequency_penalty)) {
    body.frequency_penalty = Math.min(2, Math.max(-2, openaiBody.frequency_penalty));
  }
  if (Number.isSafeInteger(openaiBody.seed)) {
    body.random_seed = openaiBody.seed;
  } else if (Number.isSafeInteger(openaiBody.random_seed)) {
    body.random_seed = openaiBody.random_seed;
  }
  const responseFormat = normalizeResponseFormat(openaiBody.response_format);
  if (responseFormat) {
    body.response_format = responseFormat;
  }

  const requestedMaxTokens = openaiBody.max_tokens ?? openaiBody.max_completion_tokens;
  if (Number.isSafeInteger(requestedMaxTokens) && requestedMaxTokens > 0) {
    const cap = Number.isSafeInteger(modelEntry?.maxTokens) && modelEntry.maxTokens > 0 ? modelEntry.maxTokens : requestedMaxTokens;
    body.max_tokens = Math.min(requestedMaxTokens, cap);
  }

  const tools = normalizeTools(openaiBody.tools);
  if (tools.length > 0) {
    body.tools = tools;
    body.tool_choice = normalizeToolChoice(openaiBody.tool_choice, tools);
    body.parallel_tool_calls = openaiBody.parallel_tool_calls !== false;
  }

  if (openaiBody.stop !== undefined) {
    const rawStops = typeof openaiBody.stop === "string" ? [openaiBody.stop] : Array.isArray(openaiBody.stop) ? openaiBody.stop : [];
    const stops = rawStops.filter((s) => typeof s === "string" && s.length > 0).slice(0, 16);
    if (stops.length > 0) body.stop = stops;
  }

  const effort = mapReasoningEffort(
    modelEntry,
    openaiBody.reasoning_effort,
    settings.defaultReasoningStrategy ?? "high",
  );
  if (typeof effort === "string" && effort.length > 0) {
    body.reasoning_effort = effort;
  }

  if (bucket !== "api") {
    const explicitCallSource =
      typeof openaiBody.metadata?.call_source === "string" ? openaiBody.metadata.call_source.trim() : "";
    const callSource =
      explicitCallSource ||
      (typeof settings.callSource === "string" ? settings.callSource.trim() : "");
    if (callSource.length > 0) {
      body.metadata = { call_source: callSource };
    }
  }

  // `toMistralMessagesWithStats` constructs every message and tool_call with a strict
  // field whitelist (never copying reasoning_content / reasoning / cache_control / provider_metadata),
  // so an extra full-tree `stripWireFieldsInPlace(body)` pass over large 60K+ token requests is unnecessary.
  const payloadJson = JSON.stringify(body);
  return { payloadJson, body, offloadedImages: offloadedCount };
}

/**
 * Split Mistral's `delta.content` or `message.content` into normalized thinking/text parts.
 */
export function extractContentParts(content) {
  if (typeof content === "string") return content.length > 0 ? [{ kind: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item.length > 0) parts.push({ kind: "text", text: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    if (item.type === "thinking") {
      const thinking = Array.isArray(item.thinking) ? item.thinking : [];
      let text = "";
      for (const piece of thinking) {
        if (piece && typeof piece === "object" && typeof piece.text === "string") text += piece.text;
      }
      if (text.length > 0) parts.push({ kind: "thinking", text });
      continue;
    }
    if (typeof item.text === "string" && item.text.length > 0) {
      parts.push({ kind: "text", text: item.text });
    }
  }
  return parts;
}

/**
 * Extract normalized token usage from Mistral's response usage object.
 */
export function extractUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const promptTokens = Number(rawUsage.prompt_tokens ?? 0);
  const completionTokens = Number(rawUsage.completion_tokens ?? 0);
  const cached = Number(
    rawUsage.prompt_tokens_details?.cached_tokens ??
      rawUsage.promptTokensDetails?.cachedTokens ??
      0,
  );
  const safeCached = Number.isFinite(cached) && cached > 0 ? cached : 0;
  const total = Number(rawUsage.total_tokens ?? promptTokens + completionTokens);
  return {
    inputTokens: Math.max(0, (Number.isFinite(promptTokens) ? promptTokens : 0) - safeCached),
    cacheReadTokens: safeCached,
    outputTokens: Number.isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0,
    totalTokens: Number.isFinite(total) && total > 0 ? total : Math.max(0, promptTokens + completionTokens),
  };
}

/**
 * Transform a non-streaming Mistral response into clean OpenAI-compatible JSON.
 */
export function transformNonStreamingResponse(mistralJson, { reasoningOutputMode = "reasoning_content" } = {}) {
  const usage = extractUsage(mistralJson?.usage);
  if (reasoningOutputMode === "mistral_native" || !Array.isArray(mistralJson?.choices)) {
    return { response: mistralJson, usage };
  }

  const choices = mistralJson.choices.map((choice) => {
    const msg = choice?.message;
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) return choice;
    const parts = extractContentParts(msg.content);
    const thinkingText = parts.filter((p) => p.kind === "thinking").map((p) => p.text).join("");
    const answerText = parts.filter((p) => p.kind === "text").map((p) => p.text).join("");

    const nextMsg = { ...msg };
    if (reasoningOutputMode === "think_tags") {
      nextMsg.content = thinkingText.length > 0 ? `<think>\n${thinkingText}\n</think>\n${answerText}` : answerText;
    } else {
      nextMsg.content = answerText.length > 0 ? answerText : msg.tool_calls?.length ? null : "";
      if (thinkingText.length > 0) nextMsg.reasoning_content = thinkingText;
    }
    return { ...choice, message: nextMsg };
  });

  return { response: { ...mistralJson, choices }, usage };
}

const FAST_THINKING_PREFIX = '"content":[{"type":"thinking","thinking":[{"type":"text","text":"';
const FAST_THINKING_SUFFIX = "}]}]";
const FAST_TEXT_ARRAY_PREFIX = '"content":[{"type":"text","text":"';
const FAST_TEXT_ARRAY_SUFFIX = "}]";

/**
 * Scan from the first char after an opening JSON quote `"` to the index of its
 * matching unescaped closing quote `"`. Returns -1 if unterminated.
 */
function scanJsonStringEnd(str, startIdx) {
  let i = startIdx;
  const len = str.length;
  while (i < len) {
    const ch = str.charCodeAt(i);
    if (ch === 92) {
      i += 2;
      continue;
    }
    if (ch === 34) return i;
    i += 1;
  }
  return -1;
}

function isValidKeyBoundaryBefore(str, idx) {
  let j = idx - 1;
  while (j >= 0 && str.charCodeAt(j) <= 32) j -= 1;
  if (j < 0) return false;
  const prev = str.charCodeAt(j);
  return prev === 123 || prev === 44; // '{' or ','
}

function isValidValueBoundaryAfter(str, idx) {
  let j = idx;
  const len = str.length;
  while (j < len && str.charCodeAt(j) <= 32) j += 1;
  if (j >= len) return false;
  const next = str.charCodeAt(j);
  return next === 125 || next === 44; // '}' or ','
}

/**
 * Zero-parse fast rewrite for Mistral's standard compact single-block SSE array chunks:
 * 1. Thinking chunks (`"content":[{"type":"thinking","thinking":[{"type":"text","text":"..."}]}]`):
 *    rewritten directly to `"reasoning_content":"..."` (or `"content":"..."` in `think_tags` once open).
 * 2. Single text-block array chunks (`"content":[{"type":"text","text":"..."}]`):
 *    rewritten directly to `"content":"..."`.
 *
 * Returns the rewritten JSON payload string on exact match, or `null` to fall back
 * cleanly to JSON.parse for any non-standard shape (empty text, multi-part arrays,
 * usage, tool_calls, whitespace formatting, etc.).
 */
function tryFastRewriteArrayContentChunk(payload, contentIdx, mode, inThinkTag) {
  if (mode !== "reasoning_content" && mode !== "think_tags") return null;

  // 1. Standard thinking chunk (~70-85% of streaming tokens under reasoning_effort=high)
  if (payload.startsWith(FAST_THINKING_PREFIX, contentIdx)) {
    if (mode === "think_tags") {
      if (!inThinkTag || payload.indexOf('"finish_reason":null', contentIdx) === -1) return null;
    } else if (payload.indexOf('"reasoning_content"') !== -1) {
      return null;
    }
    if (!isValidKeyBoundaryBefore(payload, contentIdx)) return null;
    const strStart = contentIdx + FAST_THINKING_PREFIX.length;
    const strEnd = scanJsonStringEnd(payload, strStart);
    if (strEnd <= strStart) return null; // empty thinking text -> let JSON path drop field without marking meaningful

    const suffixStart = strEnd + 1;
    if (!payload.startsWith(FAST_THINKING_SUFFIX, suffixStart)) return null;
    const afterIdx = suffixStart + FAST_THINKING_SUFFIX.length;
    if (!isValidValueBoundaryAfter(payload, afterIdx)) return null;
    if (payload.indexOf('"content"', afterIdx) !== -1) return null;

    const key = mode === "think_tags" ? '"content":' : '"reasoning_content":';
    return `data: ${payload.slice(0, contentIdx)}${key}${payload.slice(strStart - 1, suffixStart)}${payload.slice(afterIdx)}\n\n`;
  }

  // 2. Standard single text-block array chunk
  if (payload.startsWith(FAST_TEXT_ARRAY_PREFIX, contentIdx)) {
    if (mode === "think_tags" && inThinkTag) return null;
    if (!isValidKeyBoundaryBefore(payload, contentIdx)) return null;
    const strStart = contentIdx + FAST_TEXT_ARRAY_PREFIX.length;
    const strEnd = scanJsonStringEnd(payload, strStart);
    if (strEnd <= strStart) return null;

    const suffixStart = strEnd + 1;
    if (!payload.startsWith(FAST_TEXT_ARRAY_SUFFIX, suffixStart)) return null;
    const afterIdx = suffixStart + FAST_TEXT_ARRAY_SUFFIX.length;
    if (!isValidValueBoundaryAfter(payload, afterIdx)) return null;
    if (payload.indexOf('"content"', afterIdx) !== -1) return null;

    return `data: ${payload.slice(0, contentIdx)}"content":${payload.slice(strStart - 1, suffixStart)}${payload.slice(afterIdx)}\n\n`;
  }

  return null;
}

function hasArrayContent(payload) {
  let idx = payload.indexOf('"content"');
  while (idx !== -1) {
    let i = idx + 9;
    const len = payload.length;
    while (i < len && payload.charCodeAt(i) <= 32) i += 1;
    if (i < len && payload.charCodeAt(i) === 58) {
      i += 1;
      while (i < len && payload.charCodeAt(i) <= 32) i += 1;
      if (i < len && payload.charCodeAt(i) === 91) return true;
    }
    idx = payload.indexOf('"content"', idx + 9);
  }
  return false;
}

/**
 * Stateful SSE transformer: parses Mistral SSE chunks, normalizes thinking blocks
 * and tool-call indices, emits OpenAI-compatible SSE lines, and records final usage.
 */
export class MistralSseTransformer {
  constructor({ reasoningOutputMode = "reasoning_content" } = {}) {
    this.mode = reasoningOutputMode;
    this.decoder = new TextDecoder();
    this.usage = null;
    this.inThinkTag = false;
    this.sentDone = false;
    this.sawMeaningfulOutput = false;
    this.toolIndexMap = new Map();
    this.nextToolIndex = 0;
    this._buf = "";
    this._dataLines = [];
  }

  push(uint8Chunk) {
    const decoded = this.decoder.decode(uint8Chunk, { stream: true });
    if (decoded.length === 0) return "";
    return this.#feedText(decoded, false);
  }

  flush() {
    const tail = this.decoder.decode();
    // Append event terminator so any final event without trailing blank line flushes cleanly
    let out = this.#feedText(`${tail}\n\n`, true);
    if (!this.sentDone) {
      this.sentDone = true;
      out += "data: [DONE]\n\n";
    }
    return out;
  }

  #dispatchDataLines() {
    const count = this._dataLines.length;
    if (count === 0) return "";
    const payload = count === 1 ? this._dataLines[0] : this._dataLines.join("\n");
    this._dataLines.length = 0;
    return this.#processPayload(payload);
  }

  #feedText(chunk, isFlush) {
    let out = "";
    let pos = 0;
    const len = chunk.length;

    // Ultra-fast framing path when no partial line/event is buffered and chunk has no CR:
    // handles single and coalesced `data: ...\n\n` frames with zero intermediate allocations.
    if (this._buf.length === 0 && this._dataLines.length === 0 && chunk.indexOf("\r") === -1) {
      while (pos < len) {
        if (
          chunk.charCodeAt(pos) === 100 && // 'd'
          chunk.startsWith("data:", pos)
        ) {
          const nl = chunk.indexOf("\n", pos + 5);
          if (nl === -1) break;
          if (nl + 1 < len && chunk.charCodeAt(nl + 1) === 10) {
            const dataStart = chunk.charCodeAt(pos + 5) === 32 ? pos + 6 : pos + 5;
            const piece = this.#processPayload(chunk.slice(dataStart, nl));
            if (piece.length > 0) out += piece;
            pos = nl + 2;
            continue;
          }
        }
        break;
      }
      if (pos === len) return out;
    }

    // Standard WHATWG SSE line parser fallback for partial TCP packets, CRLF,
    // comments (`: ...`), `event:` / `id:` lines, and multi-line `data:` events.
    const text = this._buf.length > 0 ? this._buf + (pos > 0 ? chunk.slice(pos) : chunk) : pos > 0 ? chunk.slice(pos) : chunk;
    this._buf = "";
    let lineStart = 0;
    const tlen = text.length;

    for (let i = 0; i < tlen; i += 1) {
      const ch = text.charCodeAt(i);
      if (ch !== 10 && ch !== 13) continue;
      // Hold a trailing '\r' until the next chunk arrives (may be a split '\r\n') unless flushing.
      if (ch === 13 && i + 1 === tlen && !isFlush) {
        this._buf = text.slice(lineStart);
        return out;
      }

      const line = text.slice(lineStart, i);
      if (ch === 13 && i + 1 < tlen && text.charCodeAt(i + 1) === 10) {
        i += 1;
      }
      lineStart = i + 1;

      if (line.length === 0) {
        const piece = this.#dispatchDataLines();
        if (piece.length > 0) out += piece;
        continue;
      }
      if (line.charCodeAt(0) === 58) continue; // SSE comment line (':...')
      if (line.startsWith("data:")) {
        const valStart = line.charCodeAt(5) === 32 ? 6 : 5;
        this._dataLines.push(line.slice(valStart));
      } else if (line === "data") {
        this._dataLines.push("");
      }
    }

    if (lineStart < tlen) {
      this._buf = text.slice(lineStart);
    }
    return out;
  }

  #processPayload(rawPayload) {
    if (typeof rawPayload !== "string" || rawPayload.length === 0) return "";
    const firstCh = rawPayload.charCodeAt(0);
    const lastCh = rawPayload.charCodeAt(rawPayload.length - 1);
    const payload = firstCh <= 32 || lastCh <= 32 ? rawPayload.trim() : rawPayload;
    if (payload.length === 0) return "";
    if (payload === "[DONE]") {
      this.sentDone = true;
      this.sawMeaningfulOutput = true;
      return "data: [DONE]\n\n";
    }

    // Zero-parse fast paths for streaming SSE chunks (plain-text tokens AND compact
    // single-block thinking / text array chunks) to avoid JSON.parse + JSON.stringify
    // + V8 object allocations on tens of thousands of chunks per second.
    if (payload.indexOf('"usage"') === -1) {
      if (this.mode === "mistral_native") {
        if (this.sawMeaningfulOutput) return `data: ${payload}\n\n`;
      } else if (payload.indexOf('"tool_calls"') === -1) {
        const compactArrayIdx = payload.indexOf('"content":[');
        if (compactArrayIdx !== -1) {
          const fastLine = tryFastRewriteArrayContentChunk(payload, compactArrayIdx, this.mode, this.inThinkTag);
          if (fastLine !== null) {
            this.sawMeaningfulOutput = true;
            return fastLine;
          }
        } else if (
          this.sawMeaningfulOutput &&
          (this.mode === "reasoning_content" || !this.inThinkTag) &&
          !hasArrayContent(payload)
        ) {
          return `data: ${payload}\n\n`;
        }
      }
    }

    let event;
    try {
      event = JSON.parse(payload);
    } catch {
      this.sawMeaningfulOutput = true;
      return `data: ${payload}\n\n`;
    }

    if (event?.usage) {
      this.usage = extractUsage(event.usage);
    }

    const choice = Array.isArray(event?.choices) && event.choices.length > 0 ? event.choices[0] : null;
    const delta = choice?.delta;

    if (!this.sawMeaningfulOutput && choice) {
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        this.sawMeaningfulOutput = true;
      } else if (delta && typeof delta === "object") {
        const hasStrContent = typeof delta.content === "string" && delta.content.length > 0;
        const hasArrContent = Array.isArray(delta.content) && extractContentParts(delta.content).length > 0;
        const hasReasoning =
          (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) ||
          (typeof delta.reasoning === "string" && delta.reasoning.length > 0);
        const hasTools = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
        if (hasStrContent || hasArrContent || hasReasoning || hasTools) {
          this.sawMeaningfulOutput = true;
        }
      }
    }

    if (this.mode === "mistral_native") {
      return `data: ${JSON.stringify(event)}\n\n`;
    }

    if (!choice) {
      return `data: ${JSON.stringify(event)}\n\n`;
    }

    if (!delta || typeof delta !== "object") {
      return `data: ${JSON.stringify(event)}\n\n`;
    }

    // Mutate freshly parsed event/delta in place to avoid allocating intermediate
    // spread objects and .filter/.map arrays on every SSE thinking chunk.
    if (Array.isArray(delta.content)) {
      let thinkingText = "";
      let answerText = "";
      for (let i = 0; i < delta.content.length; i += 1) {
        const item = delta.content[i];
        if (typeof item === "string") {
          if (item.length > 0) answerText += item;
          continue;
        }
        if (!item || typeof item !== "object") continue;
        if (item.type === "thinking") {
          const thinking = item.thinking;
          if (Array.isArray(thinking)) {
            for (let j = 0; j < thinking.length; j += 1) {
              const piece = thinking[j];
              if (piece && typeof piece === "object" && typeof piece.text === "string") {
                thinkingText += piece.text;
              }
            }
          }
          continue;
        }
        if (typeof item.text === "string" && item.text.length > 0) {
          answerText += item.text;
        }
      }
      // Assign undefined instead of `delete delta.content` so V8 keeps Fast Properties
      // while JSON.stringify still omits `content` identically.
      delta.content = undefined;

      if (this.mode === "think_tags") {
        let combined = "";
        if (thinkingText.length > 0) {
          if (!this.inThinkTag) {
            combined += "<think>\n";
            this.inThinkTag = true;
          }
          combined += thinkingText;
        }
        if (answerText.length > 0) {
          if (this.inThinkTag) {
            combined += "\n</think>\n";
            this.inThinkTag = false;
          }
          combined += answerText;
        }
        if (combined.length > 0) delta.content = combined;
      } else {
        if (thinkingText.length > 0) delta.reasoning_content = thinkingText;
        if (answerText.length > 0) delta.content = answerText;
      }
    } else if (typeof delta.content === "string" && delta.content.length > 0 && this.mode === "think_tags" && this.inThinkTag) {
      delta.content = `\n</think>\n${delta.content}`;
      this.inThinkTag = false;
    }

    // Close unclosed <think> tag before tool calls or finish
    if (this.mode === "think_tags" && this.inThinkTag && (Array.isArray(delta.tool_calls) || choice.finish_reason)) {
      delta.content = `${typeof delta.content === "string" ? delta.content : ""}\n</think>\n`;
      this.inThinkTag = false;
    }

    // Ensure tool_calls carry stable integer indices
    if (Array.isArray(delta.tool_calls)) {
      for (let i = 0; i < delta.tool_calls.length; i += 1) {
        const tc = delta.tool_calls[i];
        if (!tc || typeof tc !== "object") continue;
        if (Number.isInteger(tc.index)) {
          this.nextToolIndex = Math.max(this.nextToolIndex, tc.index + 1);
          continue;
        }
        const key = typeof tc.id === "string" && tc.id.length > 0 ? tc.id : "__last";
        let idx = this.toolIndexMap.get(key);
        if (idx === undefined) {
          idx = this.nextToolIndex++;
          this.toolIndexMap.set(key, idx);
        }
        tc.index = idx;
      }
    }

    return `data: ${JSON.stringify(event)}\n\n`;
  }
}
