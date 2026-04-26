(function () {
  if (window.__GPT_COPIER_PAGE_HOOK_INSTALLED__) {
    return;
  }
  window.__GPT_COPIER_PAGE_HOOK_INSTALLED__ = true;

  const SOURCE = "GPT_COPIER_PAGE_HOOK";
  const CHATGPT_HOST_RE = /^(chatgpt\.com|chat\.openai\.com)$/i;
  const QWEN_HOST_RE = /^chat\.qwen\.ai$/i;
  const CHATGPT_BACKEND_API_RE = /\/backend-api\//i;
  const CHATGPT_CONVERSATION_API_RE = /\/backend-api\/conversation(?:\/([0-9a-f-]{36}))?(?:$|[/?#])/i;
  const QWEN_CHAT_API_RE = /\/api\/v2\/chats\/([0-9a-f-]{36})(?:$|[/?#])/i;
  const QWEN_API_V2_RE = /\/api\/v2\//i;
  const ROUTE_CONVERSATION_ID_RE = /\/(?:conversation|c)\/([0-9a-f-]{36})(?:$|[/?#])/i;
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const LONG_TOKEN_RE = /\/[A-Za-z0-9_-]{24,}(?=\/|$)/g;
  const IGNORED_SUMMARY_DELAY_MS = 4000;
  let requestSeq = 0;
  const ignoredSummary = {
    provider: null,
    ignoredCount: 0,
    jsonCount: 0,
    nonJsonCount: 0,
    largestEndpoint: null,
    largestResponseSize: 0,
    endpointCounts: new Map(),
    timerId: null,
  };

  function nextRequestId() {
    requestSeq += 1;
    return `req_${Date.now().toString(36)}_${requestSeq.toString(36)}`;
  }

  function postMessage(type, payload) {
    window.postMessage(
      {
        source: SOURCE,
        type,
        ...payload,
      },
      "*"
    );
  }

  function parseUrl(urlLike) {
    try {
      return new URL(String(urlLike), window.location.origin);
    } catch (_) {
      return null;
    }
  }

  function getProviderFromHostname(hostname) {
    const host = String(hostname || "");
    if (CHATGPT_HOST_RE.test(host)) return "chatgpt";
    if (QWEN_HOST_RE.test(host)) return "qwen";
    return null;
  }

  function getConversationIdFromRoute(urlLike) {
    const abs = parseUrl(urlLike);
    if (!abs) return null;
    const match = abs.pathname.match(ROUTE_CONVERSATION_ID_RE);
    return match ? match[1] : null;
  }

  function getQwenConversationIdFromApi(urlLike) {
    const abs = parseUrl(urlLike);
    if (!abs) return null;
    const match = abs.pathname.match(QWEN_CHAT_API_RE);
    return match ? match[1] : null;
  }

  function normalizeEndpoint(pathname) {
    const path = String(pathname || "");
    if (CHATGPT_CONVERSATION_API_RE.test(path)) return "/backend-api/conversation/:id";
    if (QWEN_CHAT_API_RE.test(path)) return "/api/v2/chats/:id";
    return path.replace(UUID_RE, ":id").replace(LONG_TOKEN_RE, "/:token");
  }

  function parseContentLength(value) {
    if (typeof value !== "string") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(n);
  }

  function scheduleIgnoredSummaryFlush() {
    if (ignoredSummary.timerId != null) return;
    ignoredSummary.timerId = window.setTimeout(() => {
      ignoredSummary.timerId = null;
      flushIgnoredSummary();
    }, IGNORED_SUMMARY_DELAY_MS);
  }

  function flushIgnoredSummary() {
    if (ignoredSummary.ignoredCount <= 0) return;
    const topEndpoints = Array.from(ignoredSummary.endpointCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([endpoint, count]) => ({ endpoint, count }));

    postMessage("BACKEND_IGNORED_SUMMARY", {
      provider: ignoredSummary.provider,
      ignoredCount: ignoredSummary.ignoredCount,
      jsonCount: ignoredSummary.jsonCount,
      nonJsonCount: ignoredSummary.nonJsonCount,
      largestEndpoint: ignoredSummary.largestEndpoint,
      largestResponseSize: ignoredSummary.largestResponseSize,
      topEndpoints,
    });

    ignoredSummary.provider = null;
    ignoredSummary.ignoredCount = 0;
    ignoredSummary.jsonCount = 0;
    ignoredSummary.nonJsonCount = 0;
    ignoredSummary.largestEndpoint = null;
    ignoredSummary.largestResponseSize = 0;
    ignoredSummary.endpointCounts.clear();
  }

  function recordIgnoredBackend(provider, endpoint, isJson, responseSize) {
    ignoredSummary.provider = provider || ignoredSummary.provider;
    ignoredSummary.ignoredCount += 1;
    if (isJson) {
      ignoredSummary.jsonCount += 1;
    } else {
      ignoredSummary.nonJsonCount += 1;
    }
    const key = endpoint || "other";
    ignoredSummary.endpointCounts.set(key, (ignoredSummary.endpointCounts.get(key) || 0) + 1);

    if (
      typeof responseSize === "number" &&
      Number.isFinite(responseSize) &&
      responseSize > ignoredSummary.largestResponseSize
    ) {
      ignoredSummary.largestResponseSize = Math.round(responseSize);
      ignoredSummary.largestEndpoint = key;
    }
    scheduleIgnoredSummaryFlush();
  }

  function classifyTrackedRequest(urlLike) {
    const abs = parseUrl(urlLike);
    if (!abs) return null;

    const provider = getProviderFromHostname(abs.hostname);
    if (provider === "chatgpt") {
      if (!CHATGPT_BACKEND_API_RE.test(abs.pathname)) return null;
      const conversationMatch = abs.pathname.match(CHATGPT_CONVERSATION_API_RE);
      if (conversationMatch) {
        return {
          kind: "conversation",
          provider,
          conversationId: conversationMatch[1] || getConversationIdFromRoute(abs.href),
          endpoint: "/backend-api/conversation/:id",
          url: abs.href,
        };
      }
      return {
        kind: "ignored_backend",
        provider,
        conversationId: null,
        endpoint: normalizeEndpoint(abs.pathname),
        url: abs.href,
      };
    }

    if (provider === "qwen") {
      if (!QWEN_API_V2_RE.test(abs.pathname)) return null;
      const qwenId = getQwenConversationIdFromApi(abs.href);
      if (qwenId) {
        return {
          kind: "conversation",
          provider,
          conversationId: qwenId,
          endpoint: "/api/v2/chats/:id",
          url: abs.href,
        };
      }
      return {
        kind: "ignored_backend",
        provider,
        conversationId: null,
        endpoint: normalizeEndpoint(abs.pathname),
        url: abs.href,
      };
    }

    return null;
  }

  function isChatGptConversationPayload(payload) {
    return Boolean(
      payload &&
        typeof payload === "object" &&
        payload.mapping &&
        typeof payload.mapping === "object" &&
        payload.current_node
    );
  }

  function isQwenConversationPayload(payload) {
    return Boolean(
      payload &&
        typeof payload === "object" &&
        payload.data &&
        typeof payload.data === "object" &&
        payload.data.chat &&
        typeof payload.data.chat === "object" &&
        payload.data.chat.history &&
        typeof payload.data.chat.history === "object" &&
        payload.data.chat.history.messages &&
        typeof payload.data.chat.history.messages === "object"
    );
  }

  function normalizeConversationId(provider, payload, requestUrl, fallbackId) {
    if (provider === "chatgpt") {
      if (payload && typeof payload.conversation_id === "string" && payload.conversation_id) {
        return payload.conversation_id;
      }
      return (
        fallbackId ||
        getConversationIdFromRoute(requestUrl) ||
        getConversationIdFromRoute(window.location.href) ||
        null
      );
    }

    if (provider === "qwen") {
      const fromPayload =
        payload && payload.data && typeof payload.data.id === "string" ? payload.data.id : null;
      return (
        fromPayload ||
        fallbackId ||
        getQwenConversationIdFromApi(requestUrl) ||
        getConversationIdFromRoute(window.location.href) ||
        null
      );
    }

    return null;
  }

  function hasExpectedShape(provider, payload) {
    if (provider === "chatgpt") return isChatGptConversationPayload(payload);
    if (provider === "qwen") return isQwenConversationPayload(payload);
    return false;
  }

  function handleConversationResponse(context, status, bodyText, contentType) {
    if (context.provider === "qwen" && String(context.method || "GET").toUpperCase() !== "GET") {
      return;
    }
    const method = String(context.method || "GET").toUpperCase();
    const shouldValidateShape = method === "GET";

    let payload = null;
    const responseSize = typeof bodyText === "string" ? bodyText.length : 0;
    let parseDurationMs = null;
    try {
      const parseStart = performance.now();
      payload = JSON.parse(bodyText);
      parseDurationMs = Math.max(0, Math.round(performance.now() - parseStart));
    } catch (_) {
      postMessage("CONVERSATION_BAD_JSON", {
        requestId: context.requestId || null,
        provider: context.provider,
        url: context.url,
        endpoint: context.endpoint || null,
        method: context.method,
        conversationId: context.conversationId || null,
        status,
        contentType: contentType || null,
        responseSize,
      });
      return;
    }

    const conversationId = normalizeConversationId(
      context.provider,
      payload,
      context.url,
      context.conversationId
    );

    if (status !== 200) {
      postMessage("CONVERSATION_HTTP_ERROR", {
        requestId: context.requestId || null,
        provider: context.provider,
        url: context.url,
        endpoint: context.endpoint || null,
        method: context.method,
        conversationId: conversationId || null,
        status,
        contentType: contentType || null,
        responseSize,
        parseDurationMs,
      });
      return;
    }

    // ChatGPT POST /backend-api/conversation responses are not stable conversation snapshots.
    // Skip shape validation/capture for non-GET requests to avoid false warnings.
    if (!shouldValidateShape) {
      return;
    }

    if (!hasExpectedShape(context.provider, payload)) {
      postMessage("CONVERSATION_UNEXPECTED_SHAPE", {
        requestId: context.requestId || null,
        provider: context.provider,
        url: context.url,
        endpoint: context.endpoint || null,
        method: context.method,
        conversationId: conversationId || null,
        status,
        contentType: contentType || null,
        responseSize,
        parseDurationMs,
      });
      return;
    }

    if (!conversationId) return;

    postMessage("CONVERSATION_JSON", {
      requestId: context.requestId || null,
      provider: context.provider,
      url: context.url,
      endpoint: context.endpoint || null,
      method: context.method,
      conversationId,
      status,
      contentType: contentType || null,
      responseSize,
      parseDurationMs,
      payload,
    });
  }

  function getFetchMethod(args) {
    const req = args[0];
    if (req && typeof req.method === "string" && req.method) {
      return req.method.toUpperCase();
    }
    if (args[1] && typeof args[1].method === "string" && args[1].method) {
      return args[1].method.toUpperCase();
    }
    return "GET";
  }

  const originalFetch = window.fetch;
  window.fetch = async function patchedFetch(...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const reqUrl = String(args[0] && args[0].url ? args[0].url : args[0] || "");
      const tracked = classifyTrackedRequest(reqUrl);
      if (!tracked) return response;
      const requestId = nextRequestId();
      const contentLength = parseContentLength(response.headers.get("content-length"));

      const contentType = String(response.headers.get("content-type") || "");
      const isJson = /json/i.test(contentType);
      if (tracked.kind !== "conversation") {
        recordIgnoredBackend(tracked.provider, tracked.endpoint, isJson, contentLength);
        return response;
      }

      if (!isJson) {
        postMessage("CONVERSATION_BAD_JSON", {
          requestId,
          provider: tracked.provider,
          url: tracked.url,
          endpoint: tracked.endpoint || null,
          method: getFetchMethod(args),
          conversationId: tracked.conversationId || null,
          status: response.status,
          contentType: contentType || null,
          responseSize: contentLength,
        });
        return response;
      }

      const text = await response.clone().text();
      handleConversationResponse(
        {
          provider: tracked.provider,
          url: tracked.url,
          endpoint: tracked.endpoint || null,
          method: getFetchMethod(args),
          requestId,
          conversationId: tracked.conversationId || null,
        },
        response.status,
        text,
        contentType
      );
    } catch (_) {
      // best effort interception only
    }
    return response;
  };
  postMessage("HOOK_FETCH_PATCH_INSTALLED", {});

  const OriginalXHR = window.XMLHttpRequest;
  function PatchedXHR() {
    const xhr = new OriginalXHR();
    let url = "";
    let method = "GET";
    let requestId = "";

    const originalOpen = xhr.open;
    xhr.open = function patchedOpen(reqMethod, reqUrl, ...rest) {
      url = String(reqUrl || "");
      method = String(reqMethod || "GET").toUpperCase();
      requestId = nextRequestId();
      return originalOpen.call(this, reqMethod, reqUrl, ...rest);
    };

    xhr.addEventListener("load", function onLoad() {
      try {
        const tracked = classifyTrackedRequest(url);
        if (!tracked) return;
        const contentType = String(xhr.getResponseHeader("content-type") || "");
        const isJson = /json/i.test(contentType);
        const contentLength = parseContentLength(xhr.getResponseHeader("content-length"));
        if (tracked.kind !== "conversation") {
          recordIgnoredBackend(tracked.provider, tracked.endpoint, isJson, contentLength);
          return;
        }

        if (!isJson) {
          postMessage("CONVERSATION_BAD_JSON", {
            requestId,
            provider: tracked.provider,
            url: tracked.url,
            endpoint: tracked.endpoint || null,
            method,
            conversationId: tracked.conversationId || null,
            status: xhr.status,
            contentType: contentType || null,
            responseSize: contentLength,
          });
          return;
        }

        handleConversationResponse(
          {
            provider: tracked.provider,
            url: tracked.url,
            endpoint: tracked.endpoint || null,
            method,
            requestId,
            conversationId: tracked.conversationId || null,
          },
          xhr.status,
          xhr.responseText || "",
          contentType
        );
      } catch (_) {
        // best effort interception only
      }
    });

    return xhr;
  }
  PatchedXHR.prototype = OriginalXHR.prototype;
  window.XMLHttpRequest = PatchedXHR;
  postMessage("HOOK_XHR_PATCH_INSTALLED", {});

  window.addEventListener("beforeunload", () => {
    if (ignoredSummary.timerId != null) {
      window.clearTimeout(ignoredSummary.timerId);
      ignoredSummary.timerId = null;
    }
    flushIgnoredSummary();
  });
})();
