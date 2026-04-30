(() => {
  const HOOK_SOURCE = "GPT_COPIER_PAGE_HOOK";
  const SUMMARY_MAX_CHARS = 180;
  const MAX_TRAVERSAL_DEPTH = 10000;
  const CHATGPT_HOST_RE = /^(chatgpt\.com|chat\.openai\.com)$/i;
  const QWEN_HOST_RE = /^chat\.qwen\.ai$/i;
  const CONVERSATION_ID_RE = /\/(?:conversation|c)\/([0-9a-f-]{36})(?:$|[/?#])/i;
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const LONG_TOKEN_RE = /\/[A-Za-z0-9_-]{24,}(?=\/|$)/g;

  const state = {
    conversations: new Map(),
    capturedKeys: new Set(),
    unsupportedShapeKeys: new Set(),
    endpointSeenByRequestId: new Set(),
    ui: {
      statusEl: null,
      copyAllBtn: null,
      copyUserBtn: null,
      copyGptBtn: null,
    },
  };

  function emitLog(level, event, data) {
    try {
      chrome.runtime.sendMessage(
        {
          type: "LOG_EVENT",
          level,
          event,
          data,
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch (_) {
      // no-op
    }
  }

  function getProviderFromHostname(hostname) {
    const host = String(hostname || "");
    if (CHATGPT_HOST_RE.test(host)) return "chatgpt";
    if (QWEN_HOST_RE.test(host)) return "qwen";
    return null;
  }

  function nowMs() {
    if (typeof performance !== "undefined" && performance.now) {
      return performance.now();
    }
    return Date.now();
  }

  function elapsedMs(startedAt) {
    return Math.max(0, Math.round(nowMs() - startedAt));
  }

  function sanitizePathForLog(pathLike) {
    if (typeof pathLike !== "string" || !pathLike) return null;
    return pathLike.replace(UUID_RE, ":id").replace(LONG_TOKEN_RE, "/:token");
  }

  function endpointFromUrl(urlLike) {
    if (typeof urlLike !== "string" || !urlLike) return null;
    try {
      const abs = new URL(urlLike, window.location.origin);
      return sanitizePathForLog(abs.pathname);
    } catch (_) {
      return null;
    }
  }

  function makeTraceId(prefix) {
    const p = prefix || "op";
    const rand = Math.random().toString(36).slice(2, 8);
    return `${p}_${Date.now().toString(36)}_${rand}`;
  }

  function normalizeCopyMode(mode) {
    if (mode === "user") return "user";
    if (mode === "gpt") return "assistant";
    return "all";
  }

  function countTurnsForMode(turns, mode) {
    const list = Array.isArray(turns) ? turns : [];
    if (mode === "user") {
      return list.filter((turn) => turn && turn.role === "user").length;
    }
    if (mode === "gpt") {
      return list.filter((turn) => turn && turn.role === "assistant").length;
    }
    return list.length;
  }

  function shortErrorMessage(errorLike) {
    if (!errorLike) return "unknown";
    const message = errorLike.message ? String(errorLike.message) : String(errorLike);
    return message.length > 220 ? `${message.slice(0, 220)}...` : message;
  }

  function getProviderFromUrl(urlLike) {
    try {
      const abs = new URL(String(urlLike || ""), window.location.origin);
      return getProviderFromHostname(abs.hostname);
    } catch (_) {
      return null;
    }
  }

  function getConversationIdFromPath(pathname) {
    const match = String(pathname || "").match(CONVERSATION_ID_RE);
    return match ? match[1] : null;
  }

  function makeConversationKey(provider, conversationId) {
    if (!provider || !conversationId) return null;
    return `${provider}:${conversationId}`;
  }

  function getCurrentRouteContext() {
    const provider = getProviderFromHostname(window.location.hostname);
    if (!provider) {
      return {
        supported: false,
        provider: null,
        conversationId: null,
        key: null,
      };
    }

    const conversationId = getConversationIdFromPath(window.location.pathname);
    return {
      supported: true,
      provider,
      conversationId,
      key: makeConversationKey(provider, conversationId),
    };
  }

  function normalizeUnixTimestampMs(rawTs) {
    if (typeof rawTs !== "number" || !Number.isFinite(rawTs) || rawTs <= 0) return null;
    return rawTs < 100000000000 ? rawTs * 1000 : rawTs;
  }

  function splitTextForSummary(text) {
    if (text.length <= SUMMARY_MAX_CHARS) {
      return { summary: text.replace(/\s+/g, " ").trim(), rest: "" };
    }

    let cut = text.lastIndexOf(" ", SUMMARY_MAX_CHARS);
    if (cut < SUMMARY_MAX_CHARS * 0.6) cut = SUMMARY_MAX_CHARS;

    return {
      summary: text.slice(0, cut).replace(/\s+/g, " ").trim(),
      rest: text.slice(cut).trim(),
    };
  }

  function formatTimestamp(rawTs) {
    const tsMs = normalizeUnixTimestampMs(rawTs);
    if (!tsMs) return "";
    const d = new Date(tsMs);
    if (Number.isNaN(d.getTime())) return "";

    const pad = (n) => String(n).padStart(2, "0");
    const day = pad(d.getDate());
    const month = pad(d.getMonth() + 1);
    const year = d.getFullYear();
    const hours = pad(d.getHours());
    const minutes = pad(d.getMinutes());
    return `${day}.${month}.${year} ${hours}:${minutes}`;
  }

  function buildRoleHeader(title, rawTs) {
    const ts = formatTimestamp(rawTs);
    if (!ts) return `## ${title}\n\n`;
    return `## ${title}\n(${ts})\n\n`;
  }

  function buildConversationPreamble(meta) {
    if (!meta || typeof meta !== "object") return "";
    const title = typeof meta.title === "string" ? meta.title.trim() : "";
    const created = formatTimestamp(meta.createTime);
    const model = typeof meta.model === "string" ? meta.model.trim() : "";
    const createdWithModel = created && model ? `${created} · ${model}` : created;

    if (title && createdWithModel) {
      return `# ${title}\n${createdWithModel}\n\n`;
    }

    if (title) {
      return `# ${title}\n\n`;
    }

    return createdWithModel ? `${createdWithModel}\n\n` : "";
  }

  function getReferenceReplacement(ref) {
    if (!ref || typeof ref !== "object") return "";

    const type = typeof ref.type === "string" ? ref.type : "";

    if (type === "entity") {
      if (typeof ref.alt === "string" && ref.alt.trim()) return ref.alt.trim();
      if (typeof ref.name === "string" && ref.name.trim()) return ref.name.trim();
      if (typeof ref.prompt_text === "string" && ref.prompt_text.trim()) {
        return ref.prompt_text.trim();
      }
      return "";
    }

    if (type === "image_group") {
      const imageCount = Array.isArray(ref.images)
        ? ref.images.length
        : Array.isArray(ref.safe_urls)
          ? ref.safe_urls.length
          : 0;
      return imageCount > 0 ? `[Image group: ${imageCount}]` : "[Image group]";
    }

    if (typeof ref.alt === "string" && ref.alt.trim()) {
      const markerCount = (ref.alt.match(/!\[Image\]\(/g) || []).length;
      if (markerCount > 0) return `[Image group: ${markerCount}]`;
      return ref.alt.trim();
    }

    return "";
  }

  function isCitationReferenceMarker(marker) {
    return (
      /[\uE000-\uF8FF]/.test(marker) ||
      marker.includes("cite") ||
      /turn\d+\w*search\d+/i.test(marker)
    );
  }

  function shouldReplaceContentReference(ref, marker, replacement) {
    if (!ref || typeof ref !== "object") return false;

    const type = typeof ref.type === "string" ? ref.type : "";
    if (type === "sources_footnote") return false;
    if (!marker || !marker.trim()) return false;

    if (isCitationReferenceMarker(marker)) return true;
    if (!replacement) return false;

    return type === "entity" || type === "image_group";
  }

  function sanitizeMessageText(rawText, refs) {
    let text = String(rawText || "");
    const references = Array.isArray(refs) ? refs : [];

    if (references.length > 0) {
      const sorted = references
        .slice()
        .sort(
          (a, b) =>
            String(b && b.matched_text ? b.matched_text : "").length -
            String(a && a.matched_text ? a.matched_text : "").length
        );

      for (const ref of sorted) {
        const marker = typeof ref.matched_text === "string" ? ref.matched_text : "";
        const replacement = getReferenceReplacement(ref);
        if (!shouldReplaceContentReference(ref, marker, replacement)) continue;
        text = text.split(marker).join(replacement);
      }
    }

    text = text.replace(/îˆ€[\s\S]*?îˆ/g, "");
    text = text.replace(/[ \t]+\n/g, "\n");
    text = text.replace(/\n{3,}/g, "\n\n");
    return text.trim();
  }

  function buildEmptyConversationMeta(provider, conversationId, sourceUrl) {
    return {
      provider,
      conversationId: conversationId || null,
      title: "",
      createTime: null,
      updateTime: null,
      model: "",
      sourceUrl: sourceUrl || null,
      fallbackTraversal: false,
      skippedRoles: 0,
      hiddenSkipped: 0,
      nonTextSkipped: 0,
      capturedAt: null,
    };
  }

  function firstNonEmptyString(...values) {
    for (const value of values) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
    return "";
  }

  function normalizeChatGptConversation(payload, context) {
    const meta = buildEmptyConversationMeta("chatgpt", context.conversationId, context.sourceUrl);

    if (!payload || !payload.mapping || !payload.current_node) {
      return {
        meta,
        turns: [],
      };
    }

    meta.title = typeof payload.title === "string" ? payload.title.trim() : "";
    meta.createTime = typeof payload.create_time === "number" ? payload.create_time : null;
    meta.updateTime = typeof payload.update_time === "number" ? payload.update_time : null;
    meta.model = firstNonEmptyString(payload.default_model_slug);

    const map = new Map(Object.entries(payload.mapping));
    const chain = [];
    const visited = new Set();
    let nodeId = payload.current_node;
    let guard = 0;
    let fallbackTraversal = false;

    while (
      nodeId &&
      map.has(nodeId) &&
      guard < MAX_TRAVERSAL_DEPTH &&
      !visited.has(nodeId)
    ) {
      visited.add(nodeId);
      const node = map.get(nodeId);
      chain.push(node);
      nodeId = node && node.parent ? node.parent : null;
      guard += 1;
    }

    if (
      guard >= MAX_TRAVERSAL_DEPTH ||
      (nodeId && visited.has(nodeId)) ||
      (nodeId && !map.has(nodeId))
    ) {
      fallbackTraversal = true;
    }

    let orderedNodes = chain.length > 0 ? chain.reverse() : [];

    if (orderedNodes.length === 0) {
      fallbackTraversal = true;
      orderedNodes = Array.from(map.values()).sort((a, b) => {
        const at =
          a && a.message && typeof a.message.create_time === "number" ? a.message.create_time : 0;
        const bt =
          b && b.message && typeof b.message.create_time === "number" ? b.message.create_time : 0;
        return at - bt;
      });
    }

    const turns = [];
    let skippedRoles = 0;
    let hiddenSkipped = 0;
    let nonTextSkipped = 0;
    let assistantModelCaptured = false;

    for (const node of orderedNodes) {
      const msg = node && node.message ? node.message : null;
      if (!msg) continue;

      const role = msg.author && msg.author.role ? msg.author.role : "";
      if (role !== "user" && role !== "assistant") {
        skippedRoles += 1;
        continue;
      }

      if (role === "assistant" && !assistantModelCaptured) {
        const metadata = msg.metadata && typeof msg.metadata === "object" ? msg.metadata : {};
        const messageModel = firstNonEmptyString(
          metadata.resolved_model_slug,
          metadata.model_slug,
          metadata.default_model_slug,
          payload.default_model_slug
        );
        if (messageModel) {
          meta.model = messageModel;
          assistantModelCaptured = true;
        }
      }

      const isHidden =
        msg.metadata && msg.metadata.is_visually_hidden_from_conversation === true;
      if (isHidden) {
        hiddenSkipped += 1;
        continue;
      }

      const contentType = msg.content && msg.content.content_type;
      if (contentType !== "text") {
        nonTextSkipped += 1;
        continue;
      }

      const parts = Array.isArray(msg.content.parts) ? msg.content.parts : [];
      const rawText = parts.join("\n").trim();
      const refs =
        msg.metadata && Array.isArray(msg.metadata.content_references)
          ? msg.metadata.content_references
          : [];
      const text = sanitizeMessageText(rawText, refs);
      if (!text) {
        nonTextSkipped += 1;
        continue;
      }

      turns.push({
        id: msg.id,
        role,
        text,
        createTime: typeof msg.create_time === "number" ? msg.create_time : null,
        status: msg.status || null,
      });
    }

    meta.fallbackTraversal = fallbackTraversal;
    meta.skippedRoles = skippedRoles;
    meta.hiddenSkipped = hiddenSkipped;
    meta.nonTextSkipped = nonTextSkipped;

    return { meta, turns };
  }

  function getQwenMessageSortTs(msg) {
    if (!msg || typeof msg !== "object") return 0;
    if (typeof msg.timestamp === "number") return normalizeUnixTimestampMs(msg.timestamp) || 0;
    if (typeof msg.created_at === "number") return normalizeUnixTimestampMs(msg.created_at) || 0;
    return 0;
  }

  function buildQwenChain(messagesMap, currentId) {
    const visited = new Set();
    const chain = [];
    let nodeId = typeof currentId === "string" ? currentId : null;
    let guard = 0;
    let fallbackTraversal = false;

    if (nodeId && messagesMap[nodeId]) {
      while (
        nodeId &&
        messagesMap[nodeId] &&
        guard < MAX_TRAVERSAL_DEPTH &&
        !visited.has(nodeId)
      ) {
        visited.add(nodeId);
        const node = messagesMap[nodeId];
        chain.push(node);
        nodeId =
          node && typeof node.parentId === "string" && node.parentId ? node.parentId : null;
        guard += 1;
      }

      if (
        guard >= MAX_TRAVERSAL_DEPTH ||
        (nodeId && visited.has(nodeId)) ||
        (nodeId && !messagesMap[nodeId])
      ) {
        fallbackTraversal = true;
      }
    }

    if (chain.length > 0) {
      return {
        chain: chain.reverse(),
        fallbackTraversal,
      };
    }

    const all = Object.values(messagesMap).filter((item) => item && typeof item === "object");
    all.sort((a, b) => {
      const dt = getQwenMessageSortTs(a) - getQwenMessageSortTs(b);
      if (dt !== 0) return dt;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });

    return {
      chain: all,
      fallbackTraversal: true,
    };
  }

  function extractQwenAssistantText(message) {
    const parts = (Array.isArray(message.content_list) ? message.content_list : [])
      .filter(
        (part) =>
          part &&
          part.phase === "answer" &&
          (part.status === "finished" || part.status == null)
      )
      .map((part) => (typeof part.content === "string" ? part.content.trim() : ""))
      .filter(Boolean);

    if (parts.length > 0) {
      return parts.join("\n\n");
    }

    if (typeof message.content === "string" && message.content.trim()) {
      return message.content.trim();
    }

    if (Array.isArray(message.files) && message.files.length > 0) {
      return "[Attachment omitted]";
    }

    return "";
  }

  function extractQwenUserText(message) {
    if (typeof message.content === "string" && message.content.trim()) {
      return message.content.trim();
    }

    if (Array.isArray(message.files) && message.files.length > 0) {
      return "[Attachment omitted]";
    }

    return "";
  }

  function normalizeQwenConversation(payload, context) {
    const meta = buildEmptyConversationMeta("qwen", context.conversationId, context.sourceUrl);

    const data = payload && payload.data && typeof payload.data === "object" ? payload.data : null;
    const history =
      data &&
      data.chat &&
      data.chat.history &&
      typeof data.chat.history === "object" &&
      data.chat.history.messages &&
      typeof data.chat.history.messages === "object"
        ? data.chat.history
        : null;

    if (!data || !history) {
      return {
        meta,
        turns: [],
      };
    }

    const conversationId =
      typeof data.id === "string" && data.id ? data.id : context.conversationId || null;
    meta.conversationId = conversationId;
    meta.title = typeof data.title === "string" ? data.title.trim() : "";
    meta.createTime = typeof data.created_at === "number" ? data.created_at : null;
    meta.updateTime = typeof data.updated_at === "number" ? data.updated_at : null;
    meta.model = firstNonEmptyString(
      Array.isArray(data.models) ? data.models[0] : "",
      Array.isArray(data.chat && data.chat.models) ? data.chat.models[0] : ""
    );

    const messagesMap = history.messages;
    const currentId =
      (typeof history.currentId === "string" && history.currentId) ||
      (typeof data.currentId === "string" && data.currentId) ||
      null;
    const traversal = buildQwenChain(messagesMap, currentId);

    const turns = [];
    let skippedRoles = 0;
    let nonTextSkipped = 0;
    let assistantModelCaptured = false;

    for (const message of traversal.chain) {
      const role = typeof message.role === "string" ? message.role : "";
      if (role !== "user" && role !== "assistant") {
        skippedRoles += 1;
        continue;
      }

      if (role === "assistant" && !assistantModelCaptured) {
        const messageModel = firstNonEmptyString(message.modelName, message.model);
        if (messageModel) {
          meta.model = messageModel;
          assistantModelCaptured = true;
        }
      }

      const text = role === "assistant" ? extractQwenAssistantText(message) : extractQwenUserText(message);
      if (!text) {
        nonTextSkipped += 1;
        continue;
      }

      turns.push({
        id: message.id || null,
        role,
        text,
        createTime: typeof message.timestamp === "number" ? message.timestamp : null,
        status:
          typeof message.done === "boolean"
            ? message.done
              ? "done"
              : "in_progress"
            : message.status || null,
      });
    }

    meta.fallbackTraversal = traversal.fallbackTraversal;
    meta.skippedRoles = skippedRoles;
    meta.hiddenSkipped = 0;
    meta.nonTextSkipped = nonTextSkipped;

    return { meta, turns };
  }

  function normalizeConversation(provider, payload, context) {
    if (provider === "qwen") {
      return normalizeQwenConversation(payload, context);
    }
    return normalizeChatGptConversation(payload, context);
  }

  function buildAll(conversation) {
    const turns = conversation && Array.isArray(conversation.turns) ? conversation.turns : [];
    let out = buildConversationPreamble(conversation ? conversation.meta : null);

    for (const turn of turns) {
      const title = turn.role === "user" ? "My request" : "Assistant";
      const field = turn.role === "user" ? "user" : "gpt";
      const parts = splitTextForSummary(turn.text);

      out += buildRoleHeader(title, turn.createTime);
      out += `${field}:: ${parts.summary}\n`;

      if (parts.rest) {
        out += `${parts.rest}\n\n`;
      } else {
        out += "\n";
      }
    }

    return out.trim();
  }

  function buildUserOnly(conversation) {
    const turns = conversation && Array.isArray(conversation.turns) ? conversation.turns : [];
    let out = buildConversationPreamble(conversation ? conversation.meta : null);

    for (const turn of turns) {
      if (turn.role !== "user") continue;

      const parts = splitTextForSummary(turn.text);
      out += buildRoleHeader("My request", turn.createTime);
      out += `user:: ${parts.summary}\n`;

      if (parts.rest) {
        out += `${parts.rest}\n\n`;
      } else {
        out += "\n";
      }
      out += "---\n\n";
    }

    return out.trim() + "\n";
  }

  function buildGptOnly(conversation) {
    const turns = conversation && Array.isArray(conversation.turns) ? conversation.turns : [];
    let out = buildConversationPreamble(conversation ? conversation.meta : null);

    for (const turn of turns) {
      if (turn.role !== "assistant") continue;

      const parts = splitTextForSummary(turn.text);
      out += buildRoleHeader("Assistant", turn.createTime);
      out += `gpt:: ${parts.summary}\n`;

      if (parts.rest) {
        out += `${parts.rest}\n\n`;
      } else {
        out += "\n";
      }
      out += "---\n\n";
    }

    return out.trim() + "\n";
  }

  async function writeClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }

    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (!ok) {
      throw new Error("Clipboard copy failed.");
    }
  }

  function setStatus(message, isError) {
    if (!state.ui.statusEl) return;
    state.ui.statusEl.textContent = message;
    state.ui.statusEl.style.color = isError ? "#ffd4d4" : "#def2d0";
  }

  function refreshStatusForCurrentPage() {
    const route = getCurrentRouteContext();
    if (!route.supported) {
      setStatus("Open a ChatGPT or Qwen conversation tab.", true);
      return;
    }

    if (!route.conversationId || !route.key) {
      setStatus("Open a chat page containing /c/<id>.", true);
      return;
    }

    const conversation = state.conversations.get(route.key);
    const turns = conversation && Array.isArray(conversation.turns) ? conversation.turns : [];
    if (turns.length > 0) {
      setStatus(`Loaded ${turns.length} turns`, false);
      return;
    }

    if (state.unsupportedShapeKeys.has(route.key)) {
      setStatus(`Unsupported ${route.provider === "qwen" ? "Qwen" : "ChatGPT"} response format`, true);
      return;
    }

    if (state.capturedKeys.has(route.key)) {
      setStatus("No user/assistant turns found yet", true);
      return;
    }

    setStatus("Conversation data not loaded yet. Refresh or open the chat.", true);
  }

  async function copyMode(mode, incomingTraceId) {
    const traceId = typeof incomingTraceId === "string" && incomingTraceId ? incomingTraceId : makeTraceId("copy");
    const startedAt = nowMs();
    const route = getCurrentRouteContext();
    const conversation = route.key ? state.conversations.get(route.key) : null;
    const turns = conversation && Array.isArray(conversation.turns) ? conversation.turns : [];
    const lastCaptureAt =
      conversation &&
      conversation.meta &&
      typeof conversation.meta.capturedAt === "number" &&
      Number.isFinite(conversation.meta.capturedAt)
        ? Math.round(conversation.meta.capturedAt)
        : null;
    const snapshotAgeMs = lastCaptureAt == null ? null : Math.max(0, Date.now() - lastCaptureAt);
    const clipboardApiAvailable = Boolean(navigator.clipboard && navigator.clipboard.writeText);
    emitLog("info", "copy.requested", {
      traceId,
      mode: normalizeCopyMode(mode),
      provider: route.provider || null,
      hasConversationId: Boolean(route.conversationId),
      snapshotExists: Boolean(conversation),
      snapshotAgeMs,
      turnsAvailable: turns.length,
      lastCaptureAt,
      clipboardApiAvailable,
    });

    if (!route.supported) {
      setStatus("Open a ChatGPT or Qwen conversation tab.", true);
      emitLog("warn", "copy.failed", {
        traceId,
        durationMs: elapsedMs(startedAt),
        reason: "unsupported_site",
      });
      return { ok: false, reason: "unsupported_site", traceId };
    }

    if (!route.conversationId || !route.key) {
      setStatus("Open a chat page containing /c/<id>.", true);
      emitLog("warn", "copy.failed", {
        traceId,
        durationMs: elapsedMs(startedAt),
        provider: route.provider || null,
        reason: "no_conversation_id",
      });
      return { ok: false, reason: "no_conversation_id", traceId };
    }

    if (turns.length > 0) {
      const modeBuilders = {
        all: buildAll,
        user: buildUserOnly,
        gpt: buildGptOnly,
      };
      const modeSuccessText = {
        all: "Copied all turns",
        user: "Copied user turns",
        gpt: "Copied assistant turns",
      };
      const buildText = modeBuilders[mode] || buildAll;
      const text = buildText(conversation);

      try {
        await writeClipboard(text);
        setStatus(modeSuccessText[mode] || "Copied", false);
        emitLog("info", "copy.success", {
          traceId,
          durationMs: elapsedMs(startedAt),
          mode: normalizeCopyMode(mode),
          provider: route.provider,
          turnsCopied: countTurnsForMode(turns, mode),
          snapshotTurnsTotal: turns.length,
          charsCopied: text.length,
          snapshotAgeMs,
        });
        return { ok: true, mode, turns: turns.length, traceId };
      } catch (error) {
        setStatus(`Copy failed: ${error.message}`, true);
        emitLog("error", "copy.failed", {
          traceId,
          durationMs: elapsedMs(startedAt),
          mode: normalizeCopyMode(mode),
          provider: route.provider,
          snapshotAgeMs,
          reason: "clipboard_error",
          errorName: error && typeof error.name === "string" ? error.name : null,
          errorMessageShort: shortErrorMessage(error),
        });
        return { ok: false, reason: "copy_failed", message: error.message, traceId };
      }
    }

    if (state.unsupportedShapeKeys.has(route.key)) {
      setStatus(`Unsupported ${route.provider === "qwen" ? "Qwen" : "ChatGPT"} response format`, true);
      emitLog("warn", "copy.failed", {
        traceId,
        durationMs: elapsedMs(startedAt),
        mode: normalizeCopyMode(mode),
        provider: route.provider,
        snapshotAgeMs,
        reason: "unsupported_shape",
      });
      return { ok: false, reason: "unsupported_shape", traceId };
    }

    if (!turns.length) {
      setStatus("Conversation data not loaded yet. Refresh or open the chat.", true);
      emitLog("warn", "copy.failed", {
        traceId,
        durationMs: elapsedMs(startedAt),
        mode: normalizeCopyMode(mode),
        provider: route.provider,
        snapshotAgeMs,
        reason: "no_turns",
        pathname: sanitizePathForLog(window.location.pathname),
      });
      return { ok: false, reason: "no_turns", traceId };
    }

    return { ok: false, reason: "no_turns", traceId };
  }

  function createUi() {
    if (document.getElementById("gpt-copier-root")) return;

    const PANEL_WIDTH = 180;
    const LAUNCHER_SIZE = 42;
    const PANEL_GAP = 8;
    const PANEL_BOTTOM = LAUNCHER_SIZE + PANEL_GAP;
    const CLOSE_DELAY_MS = 200;
    let closeTimerId = null;

    const root = document.createElement("div");
    root.id = "gpt-copier-root";
    root.style.position = "fixed";
    root.style.right = "18px";
    root.style.bottom = "18px";
    root.style.zIndex = "2147483647";
    root.style.width = `${PANEL_WIDTH}px`;
    root.style.height = `${PANEL_BOTTOM}px`;
    root.style.fontFamily = "Segoe UI, Tahoma, sans-serif";

    const launcher = document.createElement("button");
    launcher.type = "button";
    launcher.setAttribute("aria-label", "Open GPT Copier panel");
    launcher.style.position = "absolute";
    launcher.style.right = "0";
    launcher.style.bottom = "0";
    launcher.style.width = `${LAUNCHER_SIZE}px`;
    launcher.style.height = `${LAUNCHER_SIZE}px`;
    launcher.style.borderRadius = "999px";
    launcher.style.border = "1px solid rgba(255, 255, 255, 0.28)";
    launcher.style.background = "rgba(17, 24, 39, 0.92)";
    launcher.style.backdropFilter = "blur(6px)";
    launcher.style.cursor = "pointer";
    launcher.style.display = "flex";
    launcher.style.alignItems = "center";
    launcher.style.justifyContent = "center";
    launcher.style.padding = "0";
    launcher.style.boxShadow = "0 4px 10px rgba(0, 0, 0, 0.25)";
    launcher.style.zIndex = "3";

    const icon = document.createElement("img");
    icon.src = chrome.runtime.getURL("icons/icon32.png");
    icon.alt = "GPT Copier";
    icon.width = 24;
    icon.height = 24;
    icon.style.display = "block";
    icon.style.borderRadius = "6px";
    launcher.appendChild(icon);

    const panel = document.createElement("div");
    panel.style.position = "absolute";
    panel.style.right = "0";
    panel.style.bottom = `${PANEL_BOTTOM}px`;
    panel.style.display = "flex";
    panel.style.flexDirection = "column";
    panel.style.gap = "8px";
    panel.style.padding = "10px";
    panel.style.borderRadius = "12px";
    panel.style.background = "rgba(17, 24, 39, 0.92)";
    panel.style.border = "1px solid rgba(255, 255, 255, 0.18)";
    panel.style.backdropFilter = "blur(6px)";
    panel.style.width = `${PANEL_WIDTH}px`;
    panel.style.opacity = "0";
    panel.style.visibility = "hidden";
    panel.style.pointerEvents = "none";
    panel.style.transform = "translateY(6px)";
    panel.style.transition = "opacity 120ms ease, transform 120ms ease, visibility 120ms ease";
    panel.style.zIndex = "2";

    const bridge = document.createElement("div");
    bridge.setAttribute("aria-hidden", "true");
    bridge.style.position = "absolute";
    bridge.style.right = "0";
    bridge.style.bottom = "0";
    bridge.style.width = `${PANEL_WIDTH}px`;
    bridge.style.height = `${PANEL_BOTTOM}px`;
    bridge.style.background = "transparent";
    bridge.style.visibility = "hidden";
    bridge.style.pointerEvents = "none";
    bridge.style.zIndex = "1";

    const title = document.createElement("div");
    title.textContent = "GPT Copier";
    title.style.color = "#ffffff";
    title.style.fontSize = "12px";
    title.style.fontWeight = "700";
    title.style.letterSpacing = "0.2px";

    const btnAll = document.createElement("button");
    btnAll.type = "button";
    btnAll.textContent = "Copy all";
    btnAll.style.padding = "8px 10px";
    btnAll.style.borderRadius = "8px";
    btnAll.style.border = "none";
    btnAll.style.cursor = "pointer";
    btnAll.style.background = "#3b82f6";
    btnAll.style.color = "#ffffff";
    btnAll.style.fontWeight = "600";

    const btnUser = document.createElement("button");
    btnUser.type = "button";
    btnUser.textContent = "Copy user";
    btnUser.style.padding = "8px 10px";
    btnUser.style.borderRadius = "8px";
    btnUser.style.border = "none";
    btnUser.style.cursor = "pointer";
    btnUser.style.background = "#06b6d4";
    btnUser.style.color = "#ffffff";
    btnUser.style.fontWeight = "600";

    const btnGpt = document.createElement("button");
    btnGpt.type = "button";
    btnGpt.textContent = "Copy gpt";
    btnGpt.style.padding = "8px 10px";
    btnGpt.style.borderRadius = "8px";
    btnGpt.style.border = "none";
    btnGpt.style.cursor = "pointer";
    btnGpt.style.background = "#10b981";
    btnGpt.style.color = "#ffffff";
    btnGpt.style.fontWeight = "600";

    const status = document.createElement("div");
    status.style.fontSize = "11px";
    status.style.lineHeight = "1.3";
    status.style.minHeight = "26px";
    status.style.color = "#def2d0";
    status.textContent = "Booting...";

    btnAll.addEventListener("click", () => {
      copyMode("all");
    });
    btnUser.addEventListener("click", () => {
      copyMode("user");
    });
    btnGpt.addEventListener("click", () => {
      copyMode("gpt");
    });

    function cancelCloseTimer() {
      if (closeTimerId == null) return;
      window.clearTimeout(closeTimerId);
      closeTimerId = null;
    }

    function closePanelNow() {
      cancelCloseTimer();
      panel.style.opacity = "0";
      panel.style.visibility = "hidden";
      panel.style.pointerEvents = "none";
      panel.style.transform = "translateY(6px)";
      bridge.style.visibility = "hidden";
      bridge.style.pointerEvents = "none";
    }

    function openPanelNow() {
      cancelCloseTimer();
      panel.style.opacity = "1";
      panel.style.visibility = "visible";
      panel.style.pointerEvents = "auto";
      panel.style.transform = "translateY(0)";
      bridge.style.visibility = "visible";
      bridge.style.pointerEvents = "auto";
    }

    function isInSafeZone() {
      return launcher.matches(":hover") || panel.matches(":hover") || bridge.matches(":hover");
    }

    function scheduleCloseIfOutside() {
      cancelCloseTimer();
      closeTimerId = window.setTimeout(() => {
        closeTimerId = null;
        if (!isInSafeZone()) {
          closePanelNow();
        }
      }, CLOSE_DELAY_MS);
    }

    launcher.addEventListener("mouseenter", () => {
      openPanelNow();
    });
    launcher.addEventListener("mouseleave", () => {
      scheduleCloseIfOutside();
    });

    panel.addEventListener("mouseenter", () => {
      cancelCloseTimer();
    });
    panel.addEventListener("mouseleave", () => {
      scheduleCloseIfOutside();
    });
    bridge.addEventListener("mouseenter", () => {
      cancelCloseTimer();
    });
    bridge.addEventListener("mouseleave", () => {
      scheduleCloseIfOutside();
    });

    panel.appendChild(title);
    panel.appendChild(btnAll);
    panel.appendChild(btnUser);
    panel.appendChild(btnGpt);
    panel.appendChild(status);
    root.appendChild(bridge);
    root.appendChild(panel);
    root.appendChild(launcher);
    document.body.appendChild(root);

    state.ui.statusEl = status;
    state.ui.copyAllBtn = btnAll;
    state.ui.copyUserBtn = btnUser;
    state.ui.copyGptBtn = btnGpt;
  }

  function injectPageHook() {
    if (document.getElementById("gpt-copier-page-hook")) return;

    const script = document.createElement("script");
    script.id = "gpt-copier-page-hook";
    script.src = chrome.runtime.getURL("page-hook.js");
    script.async = false;
    script.onload = function onLoad() {
      script.remove();
    };

    const target = document.documentElement || document.head;
    if (target) {
      target.appendChild(script);
      emitLog("info", "hook.injected", {
        provider: getProviderFromHostname(window.location.hostname),
        pathname: sanitizePathForLog(window.location.pathname),
      });
    } else {
      emitLog("error", "hook.install.failed", { reason: "no_target" });
    }
  }

  function resolveEventRoute(data) {
    const provider =
      (data && typeof data.provider === "string" && (data.provider === "chatgpt" || data.provider === "qwen")
        ? data.provider
        : null) ||
      getProviderFromUrl(data && data.url ? data.url : null) ||
      getProviderFromHostname(window.location.hostname);
    if (!provider) return { provider: null, conversationId: null, key: null };

    const conversationId =
      (data && typeof data.conversationId === "string" && data.conversationId) ||
      getConversationIdFromPath(window.location.pathname) ||
      null;
    return {
      provider,
      conversationId,
      key: makeConversationKey(provider, conversationId),
    };
  }

  function ensureEndpointSeenCapacity() {
    if (state.endpointSeenByRequestId.size <= 800) return;
    state.endpointSeenByRequestId.clear();
  }

  function emitConversationEndpointSeen(data, route, traceId, endpoint, responseSize, parseDurationMs) {
    const requestId = typeof data.requestId === "string" ? data.requestId : null;
    if (requestId && state.endpointSeenByRequestId.has(requestId)) return;
    if (requestId) {
      state.endpointSeenByRequestId.add(requestId);
      ensureEndpointSeenCapacity();
    }

    emitLog("info", "conversation.endpoint.seen", {
      traceId,
      provider: route.provider || null,
      method: typeof data.method === "string" ? data.method : null,
      endpoint,
      status: typeof data.status === "number" ? data.status : null,
      contentType: typeof data.contentType === "string" ? data.contentType : null,
      responseSize,
      parseDurationMs,
      hasConversationId: Boolean(route.conversationId),
    });
  }

  function summarizeTurns(turns) {
    let userTurns = 0;
    let assistantTurns = 0;
    for (const turn of Array.isArray(turns) ? turns : []) {
      if (!turn || typeof turn !== "object") continue;
      if (turn.role === "user") userTurns += 1;
      if (turn.role === "assistant") assistantTurns += 1;
    }
    return { userTurns, assistantTurns };
  }

  function handleHookMessage(event) {
    if (event.source !== window) return;

    const data = event.data;
    if (!data || data.source !== HOOK_SOURCE) return;

    if (data.type === "HOOK_FETCH_PATCH_INSTALLED") {
      emitLog("info", "hook.fetch_patch.installed", {
        provider: getProviderFromHostname(window.location.hostname),
      });
      return;
    }

    if (data.type === "HOOK_XHR_PATCH_INSTALLED") {
      emitLog("info", "hook.xhr_patch.installed", {
        provider: getProviderFromHostname(window.location.hostname),
      });
      return;
    }

    if (data.type === "BACKEND_IGNORED_SUMMARY") {
      emitLog("info", "backend.ignored_summary", {
        provider:
          data && (data.provider === "chatgpt" || data.provider === "qwen") ? data.provider : null,
        ignoredCount:
          typeof data.ignoredCount === "number" && Number.isFinite(data.ignoredCount)
            ? Math.max(0, Math.round(data.ignoredCount))
            : 0,
        jsonCount:
          typeof data.jsonCount === "number" && Number.isFinite(data.jsonCount)
            ? Math.max(0, Math.round(data.jsonCount))
            : 0,
        nonJsonCount:
          typeof data.nonJsonCount === "number" && Number.isFinite(data.nonJsonCount)
            ? Math.max(0, Math.round(data.nonJsonCount))
            : 0,
        largestEndpoint: typeof data.largestEndpoint === "string" ? data.largestEndpoint : null,
        largestResponseSize:
          typeof data.largestResponseSize === "number" && Number.isFinite(data.largestResponseSize)
            ? Math.max(0, Math.round(data.largestResponseSize))
            : null,
        topEndpoints: Array.isArray(data.topEndpoints) ? data.topEndpoints : [],
      });
      return;
    }

    const route = resolveEventRoute(data);
    const traceId =
      typeof data.requestId === "string" && data.requestId ? data.requestId : makeTraceId("net");
    const endpoint =
      typeof data.endpoint === "string" && data.endpoint
        ? data.endpoint
        : endpointFromUrl(typeof data.url === "string" ? data.url : "");
    const responseSize =
      typeof data.responseSize === "number" && Number.isFinite(data.responseSize)
        ? Math.max(0, Math.round(data.responseSize))
        : null;
    const parseDurationMs =
      typeof data.parseDurationMs === "number" && Number.isFinite(data.parseDurationMs)
        ? Math.max(0, Math.round(data.parseDurationMs))
        : null;

    if (
      data.type === "CONVERSATION_JSON" ||
      data.type === "CONVERSATION_HTTP_ERROR" ||
      data.type === "CONVERSATION_BAD_JSON" ||
      data.type === "CONVERSATION_UNEXPECTED_SHAPE"
    ) {
      emitConversationEndpointSeen(data, route, traceId, endpoint, responseSize, parseDurationMs);
    }

    if (data.type === "CONVERSATION_JSON" && route.provider && route.conversationId && route.key) {
      let conversation = null;
      try {
        conversation = normalizeConversation(route.provider, data.payload, {
          conversationId: route.conversationId,
          sourceUrl: typeof data.url === "string" ? data.url : window.location.href,
        });
      } catch (error) {
        emitLog("error", "conversation.normalize.failed", {
          traceId,
          provider: route.provider,
          method: typeof data.method === "string" ? data.method : null,
          endpoint,
          status: typeof data.status === "number" ? data.status : null,
          contentType: typeof data.contentType === "string" ? data.contentType : null,
          responseSize,
          parseDurationMs,
          errorName: error && typeof error.name === "string" ? error.name : null,
          errorMessageShort: shortErrorMessage(error),
        });
        return;
      }

      conversation.meta.capturedAt = Date.now();
      state.conversations.set(route.key, conversation);
      state.unsupportedShapeKeys.delete(route.key);
      state.capturedKeys.add(route.key);
      const turnSummary = summarizeTurns(conversation.turns);

      emitLog("info", "conversation.captured", {
        traceId,
        provider: route.provider,
        method: typeof data.method === "string" ? data.method : null,
        endpoint,
        status: typeof data.status === "number" ? data.status : null,
        contentType: typeof data.contentType === "string" ? data.contentType : null,
        responseSize,
        parseDurationMs,
        turnsTotal: conversation.turns.length,
        userTurns: turnSummary.userTurns,
        assistantTurns: turnSummary.assistantTurns,
        hiddenSkipped:
          conversation.meta && typeof conversation.meta.hiddenSkipped === "number"
            ? conversation.meta.hiddenSkipped
            : 0,
        nonTextSkipped:
          conversation.meta && typeof conversation.meta.nonTextSkipped === "number"
            ? conversation.meta.nonTextSkipped
            : 0,
        fallbackTraversal: Boolean(conversation.meta && conversation.meta.fallbackTraversal),
        skippedRoles: Number(conversation.meta && conversation.meta.skippedRoles ? conversation.meta.skippedRoles : 0),
        hasTitle: Boolean(conversation.meta && conversation.meta.title),
        hasCreateTime: Boolean(conversation.meta && conversation.meta.createTime),
      });

      if (conversation.turns.length <= 0) {
        emitLog("warn", "conversation.empty", {
          traceId,
          provider: route.provider,
          method: typeof data.method === "string" ? data.method : null,
          endpoint,
          status: typeof data.status === "number" ? data.status : null,
        });
      }
      refreshStatusForCurrentPage();
      return;
    }

    if (data.type === "CONVERSATION_HTTP_ERROR") {
      emitLog("warn", "conversation.http_error", {
        traceId,
        provider: route.provider || null,
        method: typeof data.method === "string" ? data.method : null,
        endpoint,
        status: typeof data.status === "number" ? data.status : null,
        contentType: typeof data.contentType === "string" ? data.contentType : null,
        responseSize,
        parseDurationMs,
      });
      return;
    }

    if (data.type === "CONVERSATION_BAD_JSON") {
      emitLog("error", "conversation.bad_json", {
        traceId,
        provider: route.provider || null,
        method: typeof data.method === "string" ? data.method : null,
        endpoint,
        status: typeof data.status === "number" ? data.status : null,
        contentType: typeof data.contentType === "string" ? data.contentType : null,
        responseSize,
      });
      return;
    }

    if (data.type === "CONVERSATION_UNEXPECTED_SHAPE") {
      let blocked = false;
      if (route.key) {
        const snapshot = state.conversations.get(route.key);
        const hasTurns =
          snapshot && Array.isArray(snapshot.turns) ? snapshot.turns.length > 0 : false;
        if (!hasTurns) {
          state.unsupportedShapeKeys.add(route.key);
          blocked = true;
        }
      }
      const level = blocked ? "warn" : "info";
      const eventName = blocked
        ? "conversation.unexpected_shape"
        : "conversation.unexpected_shape.ignored";
      emitLog(level, eventName, {
        traceId,
        provider: route.provider || null,
        method: typeof data.method === "string" ? data.method : null,
        endpoint,
        status: typeof data.status === "number" ? data.status : null,
        contentType: typeof data.contentType === "string" ? data.contentType : null,
        responseSize,
        parseDurationMs,
        blocked,
      });
      if (blocked) {
        refreshStatusForCurrentPage();
      }
    }
  }

  function setupRuntimeCommands() {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!message || typeof message.type !== "string") return;
      const traceId =
        typeof message.traceId === "string" && message.traceId ? message.traceId : makeTraceId("copy");

      if (message.type === "COPY_ALL") {
        copyMode("all", traceId).then(sendResponse);
        return true;
      }

      if (message.type === "COPY_USER") {
        copyMode("user", traceId).then(sendResponse);
        return true;
      }

      if (message.type === "COPY_GPT") {
        copyMode("gpt", traceId).then(sendResponse);
        return true;
      }
    });
  }

  function watchRoute() {
    let lastPath = window.location.pathname;
    window.setInterval(() => {
      if (window.location.pathname === lastPath) return;
      const prevPath = lastPath;
      lastPath = window.location.pathname;
      emitLog("info", "route.changed", {
        provider: getProviderFromHostname(window.location.hostname),
        from: sanitizePathForLog(prevPath),
        to: sanitizePathForLog(lastPath),
      });
      refreshStatusForCurrentPage();
    }, 500);
  }

  function bootUi() {
    createUi();
    refreshStatusForCurrentPage();
  }

  emitLog("info", "content.loaded", {
    provider: getProviderFromHostname(window.location.hostname),
    pathname: sanitizePathForLog(window.location.pathname),
    readyState: document.readyState,
  });
  injectPageHook();
  window.addEventListener("message", handleHookMessage, false);
  setupRuntimeCommands();
  watchRoute();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootUi, { once: true });
  } else {
    bootUi();
  }
})();
