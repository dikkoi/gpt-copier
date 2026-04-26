const SUPPORTED_URL_RE = /^https:\/\/(chatgpt\.com|chat\.openai\.com|chat\.qwen\.ai)\//i;
const ICON_SPRITE_PATH = "icons/ChatGPT Image Apr 23, 2026, 03_32_19 PM.png";
const ICON_SIZES = [16, 32, 48];
const LOG_STORAGE_KEY = "gpt_copier_logs_v1";
const LOG_STATS_STORAGE_KEY = "gpt_copier_log_stats_v1";
const LOG_MAX_ITEMS = 500;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_TOKEN_RE = /\/[A-Za-z0-9_-]{24,}(?=\/|$)/g;

// Left icon in sprite (active), right icon in sprite (inactive).
const SPRITE_RECT_ACTIVE = { x: 104, y: 232, size: 560 };
const SPRITE_RECT_INACTIVE = { x: 872, y: 232, size: 560 };

let spriteBitmapPromise = null;
const iconCache = {
  active: null,
  inactive: null,
};
const lastActionStateByTab = new Map();
let logs = [];
let logsReadyPromise = null;
let logStats = {
  dropped: 0,
  persistFailures: 0,
};

function isSupportedUrl(url) {
  return typeof url === "string" && SUPPORTED_URL_RE.test(url);
}

function truncateString(text, maxLen) {
  if (typeof text !== "string") return text;
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}...(truncated ${text.length - maxLen} chars)`;
}

function getBrowserMajorVersion() {
  const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "";
  const m = ua.match(/Chrome\/(\d+)/i);
  return m ? Number(m[1]) : null;
}

function sanitizeUrlForLog(urlLike, maxLen = 300) {
  if (typeof urlLike !== "string" || !urlLike) return null;
  try {
    const abs = new URL(urlLike);
    const maskedPath = abs.pathname.replace(UUID_RE, ":id").replace(LONG_TOKEN_RE, "/:token");
    return truncateString(`${abs.origin}${maskedPath}`, maxLen);
  } catch (_) {
    const masked = urlLike.replace(UUID_RE, ":id").replace(LONG_TOKEN_RE, "/:token");
    return truncateString(masked, maxLen);
  }
}

function sanitizePathForLog(pathLike, maxLen = 300) {
  if (typeof pathLike !== "string" || !pathLike) return null;
  return truncateString(pathLike.replace(UUID_RE, ":id").replace(LONG_TOKEN_RE, "/:token"), maxLen);
}

function sanitizeLogData(value, depth = 0) {
  if (value == null) return value;
  if (depth > 3) return "[max-depth]";

  const t = typeof value;
  if (t === "string") return truncateString(value, 700);
  if (t === "number" || t === "boolean") return value;

  if (Array.isArray(value)) {
    const limited = value.slice(0, 25).map((item) => sanitizeLogData(item, depth + 1));
    if (value.length > 25) {
      limited.push(`[${value.length - 25} more items]`);
    }
    return limited;
  }

  if (t === "object") {
    const out = {};
    const keys = Object.keys(value).slice(0, 30);
    for (const key of keys) {
      out[key] = sanitizeLogData(value[key], depth + 1);
    }
    if (Object.keys(value).length > 30) {
      out.__rest__ = `[${Object.keys(value).length - 30} more keys]`;
    }
    return out;
  }

  return String(value);
}

function senderSummary(sender) {
  if (!sender) return null;
  return {
    id: sender.id || null,
    tabId: sender.tab ? sender.tab.id : null,
    frameId: typeof sender.frameId === "number" ? sender.frameId : null,
    url: sanitizeUrlForLog(sender.url || (sender.tab && sender.tab.url) || null),
  };
}

function getErrorMessage(errorLike) {
  if (!errorLike) return "";
  if (typeof errorLike === "string") return errorLike;
  if (typeof errorLike.message === "string") return errorLike.message;
  return String(errorLike);
}

function isTabGoneError(errorLike) {
  const message = getErrorMessage(errorLike);
  return /No tab with id|Tab not found|Invalid tab ID/i.test(message);
}

function setActionIcon(tabId, imageData) {
  return new Promise((resolve, reject) => {
    chrome.action.setIcon({ tabId, imageData }, () => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      resolve();
    });
  });
}

function setActionTitle(tabId, title) {
  return new Promise((resolve, reject) => {
    chrome.action.setTitle({ tabId, title }, () => {
      const err = chrome.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      resolve();
    });
  });
}

async function ensureLogsReady() {
  if (!logsReadyPromise) {
    logsReadyPromise = (async () => {
      try {
        const data = await chrome.storage.local.get(LOG_STORAGE_KEY);
        const statsData = await chrome.storage.local.get(LOG_STATS_STORAGE_KEY);
        const stored = data && Array.isArray(data[LOG_STORAGE_KEY]) ? data[LOG_STORAGE_KEY] : [];
        logs = stored.slice(-LOG_MAX_ITEMS);
        const savedStats =
          statsData && statsData[LOG_STATS_STORAGE_KEY] && typeof statsData[LOG_STATS_STORAGE_KEY] === "object"
            ? statsData[LOG_STATS_STORAGE_KEY]
            : null;
        logStats = {
          dropped:
            savedStats && typeof savedStats.dropped === "number" && Number.isFinite(savedStats.dropped)
              ? Math.max(0, Math.floor(savedStats.dropped))
              : 0,
          persistFailures:
            savedStats &&
            typeof savedStats.persistFailures === "number" &&
            Number.isFinite(savedStats.persistFailures)
              ? Math.max(0, Math.floor(savedStats.persistFailures))
              : 0,
        };
      } catch (_) {
        logs = [];
        logStats = {
          dropped: 0,
          persistFailures: 0,
        };
      }
    })();
  }
  await logsReadyPromise;
}

async function persistLogs() {
  try {
    await chrome.storage.local.set({
      [LOG_STORAGE_KEY]: logs,
      [LOG_STATS_STORAGE_KEY]: logStats,
    });
  } catch (_) {
    logStats.persistFailures += 1;
  }
}

async function clearLogs() {
  await ensureLogsReady();
  const cleared = logs.length;
  logs = [];
  logStats = {
    dropped: 0,
    persistFailures: 0,
  };
  await persistLogs();
  return cleared;
}

async function logEvent(level, event, data, sender) {
  await ensureLogsReady();

  const source = data && typeof data === "object" ? data : {};
  const traceId = typeof source.traceId === "string" && source.traceId ? source.traceId : null;
  const durationMsRaw = typeof source.durationMs === "number" && Number.isFinite(source.durationMs)
    ? source.durationMs
    : null;
  const durationMs = durationMsRaw == null ? null : Math.max(0, Math.round(durationMsRaw));
  const context = {
    tabId:
      typeof source.tabId === "number"
        ? source.tabId
        : sender && sender.tab && typeof sender.tab.id === "number"
          ? sender.tab.id
          : null,
    provider: typeof source.provider === "string" ? source.provider : null,
    conversationIdHash:
      typeof source.conversationIdHash === "string" ? source.conversationIdHash : null,
    endpoint:
      typeof source.endpoint === "string" ? sanitizePathForLog(source.endpoint) : null,
  };

  const entry = {
    ts: new Date().toISOString(),
    level: level || "info",
    event: event || "event",
    data: sanitizeLogData(data),
    traceId,
    durationMs,
    context,
    sender: senderSummary(sender),
  };

  logs.push(entry);
  if (logs.length > LOG_MAX_ITEMS) {
    logStats.dropped += logs.length - LOG_MAX_ITEMS;
    logs = logs.slice(-LOG_MAX_ITEMS);
  }

  await persistLogs();
}

function logsAsText(items, stats) {
  const header = `# log_stats dropped=${stats.dropped} persist_failures=${stats.persistFailures} entries=${items.length}`;
  const body = items
    .map((item, idx) => {
      const dataText = item.data == null ? "" : ` data=${JSON.stringify(item.data)}`;
      const traceText = item.traceId ? ` traceId=${item.traceId}` : "";
      const durationText = typeof item.durationMs === "number" ? ` durationMs=${item.durationMs}` : "";
      const contextText = item.context ? ` context=${JSON.stringify(item.context)}` : "";
      const senderText = item.sender ? ` sender=${JSON.stringify(item.sender)}` : "";
      return `${idx + 1}. [${item.ts}] ${item.level.toUpperCase()} ${item.event}${traceText}${durationText}${contextText}${dataText}${senderText}`;
    })
    .join("\n");
  return body ? `${header}\n${body}` : header;
}

async function getSpriteBitmap() {
  if (!spriteBitmapPromise) {
    spriteBitmapPromise = (async () => {
      const url = chrome.runtime.getURL(ICON_SPRITE_PATH);
      const response = await fetch(url);
      const blob = await response.blob();
      return createImageBitmap(blob);
    })();
  }
  return spriteBitmapPromise;
}

function renderIconImageData(spriteBitmap, rect, size) {
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext("2d", { alpha: true });

  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(
    spriteBitmap,
    rect.x,
    rect.y,
    rect.size,
    rect.size,
    0,
    0,
    size,
    size
  );
  return ctx.getImageData(0, 0, size, size);
}

async function getIconImageDataMap(kind) {
  if (iconCache[kind]) return iconCache[kind];

  const bitmap = await getSpriteBitmap();
  const rect = kind === "active" ? SPRITE_RECT_ACTIVE : SPRITE_RECT_INACTIVE;
  const imageDataMap = {};

  for (const size of ICON_SIZES) {
    imageDataMap[size] = renderIconImageData(bitmap, rect, size);
  }

  iconCache[kind] = imageDataMap;
  return imageDataMap;
}

async function updateActionForTab(tabId, url) {
  if (typeof tabId !== "number") return;

  const normalizedUrl = typeof url === "string" ? url : "";
  const supported = isSupportedUrl(url);
  const nextStateKey = `${supported ? "1" : "0"}|${normalizedUrl}`;
  if (lastActionStateByTab.get(tabId) === nextStateKey) {
    return;
  }

  try {
    const iconKind = supported ? "active" : "inactive";
    const imageData = await getIconImageDataMap(iconKind);
    await setActionIcon(tabId, imageData);

    if (supported) {
      await setActionTitle(tabId, "GPT Copier");
    } else {
      await setActionTitle(tabId, "GPT Copier: open a ChatGPT or Qwen tab to enable");
    }

    lastActionStateByTab.set(tabId, nextStateKey);
  } catch (error) {
    if (isTabGoneError(error)) {
      lastActionStateByTab.delete(tabId);
      return;
    }
    await logEvent("warn", "action.update_failed", {
      tabId,
      url: sanitizeUrlForLog(String(url || "")),
      error: {
        message: getErrorMessage(error),
        name: error && typeof error.name === "string" ? error.name : null,
      },
    });
  }
}

async function refreshAllTabs() {
  const tabs = await chrome.tabs.query({});
  await logEvent("info", "tabs.refresh_all", { count: tabs.length });
  await Promise.all(tabs.map((tab) => updateActionForTab(tab.id, tab.url)));
}

chrome.runtime.onInstalled.addListener(async (details) => {
  const manifest = chrome.runtime.getManifest();
  await logEvent("info", "runtime.installed", {
    version: manifest && manifest.version ? manifest.version : null,
    browserMajor: getBrowserMajorVersion(),
    reason: details && typeof details.reason === "string" ? details.reason : null,
  });
  await refreshAllTabs();
});

chrome.runtime.onStartup.addListener(async () => {
  const manifest = chrome.runtime.getManifest();
  await logEvent("info", "runtime.startup", {
    version: manifest && manifest.version ? manifest.version : null,
    browserMajor: getBrowserMajorVersion(),
  });
  await refreshAllTabs();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  lastActionStateByTab.delete(tabId);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await updateActionForTab(tab.id, tab.url);
  } catch (_) {
    await logEvent("warn", "tabs.activate_failed", { tabId });
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const url = typeof changeInfo.url === "string" ? changeInfo.url : tab.url;
  await updateActionForTab(tabId, url);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return;

  if (message.type === "PING") {
    sendResponse({ ok: true, from: "background" });
    return;
  }

  if (message.type === "LOG_EVENT") {
    logEvent(message.level, message.event, message.data, sender).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === "GET_LOGS") {
    ensureLogsReady().then(() => {
      const items = logs.slice();
      sendResponse({
        ok: true,
        count: items.length,
        stats: { ...logStats },
        logs: items,
        text: logsAsText(items, logStats),
      });
    });
    return true;
  }

  if (message.type === "CLEAR_LOGS") {
    clearLogs()
      .then(async (cleared) => {
        await logEvent("info", "logs.cleared", { cleared });
        sendResponse({ ok: true, cleared });
      })
      .catch((error) => {
        sendResponse({ ok: false, error: getErrorMessage(error) });
      });
    return true;
  }
});
