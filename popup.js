const statusEl = document.getElementById("status");
const copyAllBtn = document.getElementById("copyAllBtn");
const copyUserBtn = document.getElementById("copyUserBtn");
const copyGptBtn = document.getElementById("copyGptBtn");
const copyLogsBtn = document.getElementById("copyLogsBtn");
const clearLogsBtn = document.getElementById("clearLogsBtn");

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.style.color = isError ? "#b91c1c" : "#374151";
}

function sendBackgroundMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

function sendBackgroundLog(level, event, data) {
  sendBackgroundMessage({
    type: "LOG_EVENT",
    level,
    event,
    data,
  }).catch(() => {
    // silent
  });
}

function makeTraceId(prefix = "copy") {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

async function sendToActiveTab(message) {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs && tabs[0] ? tabs[0] : null;

  if (!tab || !tab.id) {
    throw new Error("No active tab.");
  }

  return chrome.tabs.sendMessage(tab.id, message);
}

async function runAction(type) {
  const successByType = {
    COPY_ALL: "Copied all turns",
    COPY_USER: "Copied user turns",
    COPY_GPT: "Copied assistant turns",
  };
  const traceId = makeTraceId("copy");

  try {
    setStatus("Working...");
    const response = await sendToActiveTab({ type, traceId });
    if (response && response.ok) {
      setStatus(successByType[type] || "Copied");
      return;
    }

    const reason = response && response.reason ? response.reason : "no_response";
    setStatus(`Failed: ${reason}`, true);
  } catch (error) {
    setStatus("Open a ChatGPT or Qwen chat tab and reload extension", true);
    sendBackgroundLog("error", "popup.dispatch_error", {
      type,
      traceId,
      message: error && error.message ? error.message : String(error),
    });
  }
}

async function copyLogs() {
  try {
    setStatus("Collecting logs...");
    const response = await sendBackgroundMessage({ type: "GET_LOGS" });
    if (!response || !response.ok) {
      setStatus("Failed to collect logs", true);
      return;
    }

    const text = response.text || "";
    if (!text) {
      setStatus("Logs are empty", true);
      return;
    }

    await navigator.clipboard.writeText(text);
    setStatus(`Logs copied (${response.count})`);
    sendBackgroundLog("info", "popup.logs_copied", { count: response.count });
  } catch (error) {
    setStatus("Cannot copy logs", true);
    sendBackgroundLog("error", "popup.logs_copy_failed", {
      message: error && error.message ? error.message : String(error),
    });
  }
}

async function clearLogs() {
  try {
    setStatus("Clearing logs...");
    const response = await sendBackgroundMessage({ type: "CLEAR_LOGS" });
    if (!response || !response.ok) {
      setStatus("Failed to clear logs", true);
      return;
    }
    const cleared = typeof response.cleared === "number" ? response.cleared : 0;
    setStatus(`Logs cleared (${cleared})`);
  } catch (_) {
    setStatus("Cannot clear logs", true);
  }
}

copyAllBtn.addEventListener("click", () => runAction("COPY_ALL"));
copyUserBtn.addEventListener("click", () => runAction("COPY_USER"));
copyGptBtn.addEventListener("click", () => runAction("COPY_GPT"));
copyLogsBtn.addEventListener("click", copyLogs);
clearLogsBtn.addEventListener("click", clearLogs);
