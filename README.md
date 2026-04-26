# GPT Copier Chrome Extension

Chrome extension that captures ChatGPT and Qwen conversation payloads and copies dialogs as markdown.

## Files

- `manifest.json`: extension configuration
- `background.js`: service worker for extension action state and log storage
- `page-hook.js`: page-context fetch/XHR interception for conversation payloads
- `content.js`: provider normalization, in-page hover UI, and copy logic
- `popup.html`, `popup.css`, `popup.js`: popup UI with `Copy all`, `Copy user`, `Copy gpt`

## Architecture

The extension is built as four layers:

1. `manifest` layer
- Declares supported sites: `chatgpt.com`, `chat.openai.com`, `chat.qwen.ai`
- Registers `background.js`, `content.js`, `popup.*`, and `page-hook.js`

2. `background.js` layer
- Tracks tab URL support state and updates extension action icon/title
- Maintains a rolling log buffer in `chrome.storage.local`
- Handles log requests from popup (`GET_LOGS`)

3. `page-hook.js` layer
- Runs in page context and patches `fetch`/`XMLHttpRequest`
- Captures provider API responses:
  - ChatGPT: `/backend-api/*`
  - Qwen: `GET /api/v2/chats/<id>`
- Sends normalized hook events to content script via `window.postMessage`:
  - `CONVERSATION_JSON`
  - `CONVERSATION_UNEXPECTED_SHAPE`
  - `CONVERSATION_BAD_JSON`
  - `CONVERSATION_HTTP_ERROR`

4. `content.js` + `popup.js` layer
- `content.js` listens to hook events, normalizes provider payloads to one format (`meta + turns`), caches snapshots by `provider:conversationId`, and performs clipboard copy
- `popup.js` sends copy commands to active tab and can export diagnostic logs

## Data Flow

1. User opens a chat page
2. `content.js` injects `page-hook.js`
3. `page-hook.js` intercepts target API response and emits a hook event
4. `content.js` normalizes and stores a conversation snapshot
5. User triggers `Copy all`, `Copy user`, or `Copy gpt` (floating panel or popup)
6. `content.js` formats markdown and writes it to clipboard

## Provider Notes

- ChatGPT conversations are reconstructed from mapping/current node graph.
- Qwen conversations are reconstructed from `history.messages` using active branch traversal `currentId -> parentId`.
- For Qwen assistant messages, final answer text is extracted from `content_list` entries with `phase === "answer"` (thinking summaries are excluded by default).

## Install

1. Open `chrome://extensions`
2. Enable `Developer mode`
3. Click `Load unpacked`
4. Select the `chrome-extension` folder

## Test Flow

1. Open a ChatGPT or Qwen conversation URL like `https://chatgpt.com/c/<id>` or `https://chat.qwen.ai/c/<id>`
2. Reload the tab so interception starts before app requests
3. Wait until the floating panel shows `Loaded N turns`
4. Click `Copy all`, `Copy user`, or `Copy gpt` in the page panel or popup

If status stays `Waiting for dialog data`, switch chats and come back, or reload once.
