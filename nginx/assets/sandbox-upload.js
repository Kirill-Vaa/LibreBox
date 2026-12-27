(() => {
  "use strict";

  if (window.__libreBoxSandboxUpload) {
    return;
  }

  window.__libreBoxSandboxUpload = true;

  const UPLOAD_URL = "/api/sandbox-upload";
  const CHUNK_BYTES = 16 * 1024 ** 2;
  const MAX_FILE_BYTES = 10 * 1024 ** 3;
  const MAX_PARALLEL_UPLOADS = 2;
  const MAX_RETRIES = 6;
  const OFFSET_RETRY_MS = 500;
  const NOTICE_MS = 4000;
  const PALETTE_SELECTOR = 'button[data-testid="composer-palette-button"]';
  const SURFACE_SELECTOR = '[data-testid="composer-surface"]';
  const DURING_RUN_SELECTOR = '[data-testid="during-run-send-button"]';
  const SEND_SELECTOR = `[data-testid="send-button"], ${DURING_RUN_SELECTOR}`;
  const TEMPORARY_SURFACE_SELECTOR = `${SURFACE_SELECTOR}[class*="series-6"]`;
  const PROMPT_ID = "prompt-textarea";
  const HOVER_EVENTS = ["pointerover", "pointermove", "mouseover", "mousemove"];
  const BUTTON_CLASS = "libre-box-sandbox-upload";
  const TRAY_CLASS = "libre-box-sandbox-tray";
  const CHAT_START_PATTERN = /\/api\/agents\/chat\/[^/?#]+(?:[?#]|$)/;
  const CHAT_CONTROL_PATTERN = /\/api\/agents\/chat\/(?:abort|resume|stream|status|active)(?:[/?#]|$)/;
  const QUEUED_TURN_PATTERN = /\/api\/agents\/chat\/queued-turns(?:\/v2)?(?:[?#]|$)/;
  const LOGOUT_PATTERN = /\/api\/auth\/logout(?:[?#]|$)/;
  const STORAGE_PREFIX = "libreBoxSandboxFiles:";
  const NEW_CHAT_KEY = "new";
  const BUTTON_CLASSES = "ms-1 inline-flex size-9 items-center justify-center rounded-theme-control-round text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-hidden focus-visible:ring-2";
  const UPLOAD_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4m-5 5 5-5 5 5"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/></svg>`;
  const FILE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>`;
  const REMOVE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;

  const labels = {
    button: "Upload to the sandbox",
    tray: "Files for the sandbox",
    sandboxOnly: "Sandbox only",
    waiting: "Queued",
    failed: "Upload failed",
    tooLarge: "The file is over 10 GB",
    signIn: "Sign in to LibreChat again",
    retry: "Retry",
    remove: "Remove",
    wait: "Wait until the sandbox upload finishes",
    units: ["B", "KB", "MB", "GB", "TB"],
  };

  const entries = [];
  const queue = [];
  let activeUploads = 0;
  let notice = null;
  let noticeTimer = null;
  let renderedChatKey = null;

  const currentChatKey = () => {
    const match = location.pathname.match(/^\/c\/([A-Za-z0-9_-]+)/);
    return match && match[1] !== NEW_CHAT_KEY ? match[1] : NEW_CHAT_KEY;
  };

  const storageKey = (chatKey) => `${STORAGE_PREFIX}${chatKey}`;

  const chatEntries = (chatKey = currentChatKey()) => entries.filter((entry) => entry.chatKey === chatKey);

  const uploadedRecords = (chatKey) => chatEntries(chatKey).filter((entry) => entry.status === "done").map((entry) => entry.record);

  const isChatUploading = (chatKey) => chatEntries(chatKey).some((entry) => entry.status === "queued" || entry.status === "uploading");

  const saveChat = (chatKey) => {
    const records = uploadedRecords(chatKey);
    try {
      if (records.length > 0) {
        sessionStorage.setItem(storageKey(chatKey), JSON.stringify(records));
      } else {
        sessionStorage.removeItem(storageKey(chatKey));
      }
    } catch (error) {
      console.warn(`LibreBox could not remember the sandbox uploads of chat ${chatKey}: ${error}`);
    }
  };

  const loadChat = (chatKey) => {
    if (entries.some((entry) => entry.chatKey === chatKey)) {
      return;
    }

    try {
      for (const record of JSON.parse(sessionStorage.getItem(storageKey(chatKey)) || "[]")) {
        entries.push({ chatKey, name: record.filename, size: record.bytes, status: "done", record });
      }
    } catch (error) {
      console.warn(`LibreBox could not restore the sandbox uploads of chat ${chatKey}: ${error}`);
    }
  };

  const forgetAll = () => {
    for (const entry of entries.splice(0)) {
      entry.controller?.abort();
    }
    queue.length = 0;

    try {
      for (const key of Object.keys(sessionStorage)) {
        if (key.startsWith(STORAGE_PREFIX)) {
          sessionStorage.removeItem(key);
        }
      }
    } catch (error) {
      console.warn(`LibreBox could not forget the sandbox uploads: ${error}`);
    }

    render();
  };

  const formatSize = (bytes) => {
    let value = bytes;
    let unitIndex = 0;

    while (value >= 1024 && unitIndex < labels.units.length - 1) {
      value /= 1024;
      unitIndex += 1;
    }

    return `${unitIndex === 0 ? value : value.toFixed(1)} ${labels.units[unitIndex]}`;
  };

  const sleep = async (milliseconds, signal) => {
    signal.throwIfAborted();
    let timer;
    let abort;

    try {
      await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        timer = setTimeout(resolve, milliseconds);
        signal.addEventListener("abort", abort, { once: true });
      });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  };

  const sendRequest = async (method, url, { body, onProgress, signal } = {}) => {
    signal?.throwIfAborted();
    const request = new XMLHttpRequest();
    const abort = () => request.abort();

    try {
      return await new Promise((resolve, reject) => {
        const isJson = body !== undefined && !(body instanceof Blob);
        request.open(method, url);
        request.setRequestHeader("X-LibreBox-Upload", "1");
        if (body !== undefined) {
          request.setRequestHeader("Content-Type", isJson ? "application/json" : "application/octet-stream");
        }
        request.responseType = "json";

        if (onProgress) {
          request.upload.onprogress = (event) => onProgress(event.loaded);
        }
        request.onload = () => resolve({ status: request.status, data: request.response ?? {} });
        request.onerror = () => reject(new Error("Network error"));
        request.onabort = () => reject(new DOMException("Upload aborted", "AbortError"));

        signal?.addEventListener("abort", abort, { once: true });
        request.send(isJson ? JSON.stringify(body) : body);
      });
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  };

  const discardUpload = async (parameters) => {
    const query = new URLSearchParams(parameters);
    try {
      const response = await sendRequest("DELETE", `${UPLOAD_URL}?${query}`);
      if (response.status !== 204) {
        throw new Error(response.data.message || `HTTP ${response.status}`);
      }
    } catch (error) {
      console.warn(`LibreBox could not discard sandbox upload ${query}: ${error}`);
    }
  };

  const isTemporaryChat = () => new URLSearchParams(location.search).get("temporary") === "true" || document.querySelector(TEMPORARY_SURFACE_SELECTOR) !== null;

  const finalError = (message) => Object.assign(new Error(message), { isFinal: true });

  const isUploadOffset = (offset, size) => Number.isSafeInteger(offset) && offset >= 0 && offset <= size;

  const uploadChunks = async (entry, startOffset, signal) => {
    const { file, uploadId } = entry;
    let offset = startOffset;
    let furthestOffset = startOffset;
    let failures = 0;

    while (offset < file.size) {
      const chunkOffset = offset;
      const chunkEnd = Math.min(chunkOffset + CHUNK_BYTES, file.size);
      try {
        const response = await sendRequest("PUT", `${UPLOAD_URL}?upload=${uploadId}&offset=${chunkOffset}`, {
          body: file.slice(chunkOffset, chunkEnd),
          signal,
          onProgress: (loaded) => {
            entry.progress = (chunkOffset + loaded) / file.size;
            render();
          },
        });

        const nextOffset = response.data.offset;
        if (response.status === 200 && nextOffset === chunkEnd) {
          if (nextOffset > furthestOffset) {
            furthestOffset = nextOffset;
            failures = 0;
          }
          offset = nextOffset;
          continue;
        }
        if (response.status === 409 && isUploadOffset(nextOffset, file.size) && nextOffset !== offset && failures < MAX_RETRIES) {
          failures += 1;
          offset = nextOffset;
          await sleep(OFFSET_RETRY_MS, signal);
          continue;
        }

        if (response.status === 401) {
          throw finalError(labels.signIn);
        }
        if (response.status === 400 || response.status === 403 || response.status === 413 || response.status === 415) {
          throw finalError(response.data.message || `HTTP ${response.status}`);
        }
        throw new Error(response.data.message || (response.status === 200 ? labels.failed : `HTTP ${response.status}`));
      } catch (error) {
        if (error.name === "AbortError" || error.isFinal || failures >= MAX_RETRIES) {
          throw error;
        }
        failures += 1;
        await sleep(1000 * 2 ** failures, signal);
      }
    }
  };

  const uploadFile = async (entry) => {
    const { file, uploadId, chatKey, isTemporary, controller } = entry;
    const { signal } = controller;
    let offset = 0;

    for (let attempt = 0; ; attempt += 1) {
      await uploadChunks(entry, offset, signal);
      const response = await sendRequest("POST", UPLOAD_URL, {
        body: { upload: uploadId, name: file.name, size: file.size, type: file.type, conversationId: chatKey, isTemporary },
        signal,
      });

      if (response.status === 200) {
        return response.data;
      }
      if (response.status === 401) {
        throw new Error(labels.signIn);
      }
      if (attempt === MAX_RETRIES || response.status === 400 || response.status === 403) {
        throw new Error(response.data.message || `HTTP ${response.status}`);
      }

      const stagedOffset = response.data.offset;
      offset = response.status === 409 && isUploadOffset(stagedOffset, file.size) ? stagedOffset : file.size;
      await sleep(1000 * 2 ** (attempt + 1), signal);
    }
  };

  const runUpload = async (entry) => {
    activeUploads += 1;
    entry.status = "uploading";
    render();

    try {
      const record = await uploadFile(entry);
      if (!entries.includes(entry)) {
        void discardUpload({ file: record.file_id });
        return;
      }

      Object.assign(entry, { status: "done", record, file: null, progress: 1 });
      saveChat(entry.chatKey);
    } catch (error) {
      if (error.name !== "AbortError") {
        Object.assign(entry, { status: "error", error: error.message });
      }
    } finally {
      activeUploads -= 1;
      render();
      pumpQueue();
    }
  };

  const pumpQueue = () => {
    while (activeUploads < MAX_PARALLEL_UPLOADS && queue.length > 0) {
      const entry = queue.shift();
      if (entries.includes(entry) && entry.status === "queued") {
        void runUpload(entry);
      }
    }
  };

  const enqueue = (entry) => {
    Object.assign(entry, { status: "queued", progress: 0, error: null, uploadId: entry.uploadId ?? crypto.randomUUID(), controller: new AbortController() });
    queue.push(entry);
    pumpQueue();
  };

  const addFiles = (files) => {
    const chatKey = currentChatKey();
    const isTemporary = isTemporaryChat();

    for (const file of files) {
      const entry = { chatKey, name: file.name, size: file.size, file, isTemporary };
      entries.push(entry);
      if (file.size > MAX_FILE_BYTES) {
        Object.assign(entry, { status: "error", error: labels.tooLarge });
      } else {
        enqueue(entry);
      }
    }

    render();
  };

  const removeEntry = (entry) => {
    const entryIndex = entries.indexOf(entry);
    if (entryIndex === -1) {
      return;
    }

    entries.splice(entryIndex, 1);
    if (entry.status === "queued" || entry.status === "uploading") {
      entry.controller.abort();
    }
    if (entry.status === "done") {
      void discardUpload({ file: entry.record.file_id });
    } else if (entry.uploadId) {
      void discardUpload({ upload: entry.uploadId });
    }

    saveChat(entry.chatKey);
    render();
  };

  const markSent = (chatKey, fileIds) => {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      if (entries[index].chatKey === chatKey && fileIds.has(entries[index].record?.file_id)) {
        entries.splice(index, 1);
      }
    }

    saveChat(chatKey);
    render();
  };

  const showNotice = (message) => {
    notice = message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      notice = null;
      render();
    }, NOTICE_MS);
    render();
  };

  const picker = document.createElement("input");
  picker.type = "file";
  picker.multiple = true;
  picker.hidden = true;
  picker.addEventListener("change", () => {
    addFiles(Array.from(picker.files ?? []));
    picker.value = "";
  });

  const buildButton = () => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `${BUTTON_CLASS} ${BUTTON_CLASSES}`;
    button.title = labels.button;
    button.setAttribute("aria-label", labels.button);
    button.innerHTML = UPLOAD_ICON;

    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!picker.isConnected) {
        document.body.append(picker);
      }
      picker.click();
    });
    return button;
  };

  const describeEntry = (entry) => {
    if (entry.status === "uploading") {
      return `${Math.floor((entry.progress ?? 0) * 100)}% · ${formatSize(entry.size)}`;
    }
    if (entry.status === "queued") {
      return `${labels.waiting} · ${formatSize(entry.size)}`;
    }
    if (entry.status === "error") {
      return entry.error || labels.failed;
    }
    return `${labels.sandboxOnly} · ${formatSize(entry.size)}`;
  };

  const buildChip = (entry) => {
    const chip = document.createElement("div");
    chip.className = "relative inline-flex max-w-full shrink-0";
    chip.setAttribute("role", "listitem");

    const body = document.createElement("div");
    body.className = "flex w-56 max-w-full items-center gap-2 rounded-2xl border border-border-light bg-surface-hover-alt p-1.5";

    const icon = document.createElement("div");
    icon.className = "flex size-10 shrink-0 items-center justify-center rounded-xl bg-surface-tertiary text-text-secondary";
    icon.innerHTML = FILE_ICON;

    const details = document.createElement("div");
    details.className = "min-w-0 flex-1 overflow-hidden text-sm";
    const name = document.createElement("div");
    name.className = "truncate font-medium text-text-primary";
    name.textContent = entry.name;
    name.title = entry.name;
    const subtitle = document.createElement("div");
    subtitle.className = entry.status === "error" ? "truncate text-xs text-text-destructive" : "truncate text-xs text-text-secondary";
    subtitle.textContent = describeEntry(entry);
    subtitle.title = subtitle.textContent;

    details.append(name, subtitle);
    body.append(icon, details);

    if (entry.status === "error" && entry.file && entry.size <= MAX_FILE_BYTES) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "shrink-0 rounded px-1 text-xs text-text-secondary underline hover:text-text-primary";
      retry.textContent = labels.retry;
      retry.addEventListener("click", () => enqueue(entry));
      body.append(retry);
    }

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "absolute inset-e-1 top-1 translate-x-1/2 -translate-y-1/2 rounded-full bg-surface-secondary p-0.5 text-text-primary transition-colors hover:bg-surface-primary";
    remove.setAttribute("aria-label", `${labels.remove} ${entry.name}`);
    remove.innerHTML = REMOVE_ICON;
    remove.addEventListener("click", () => removeEntry(entry));

    chip.append(body, remove);
    return chip;
  };

  const buildTray = (children) => {
    const tray = document.createElement("div");
    tray.className = `${TRAY_CLASS} flex flex-wrap items-center gap-1.5 px-2 pt-2`;
    tray.setAttribute("role", "list");
    tray.setAttribute("aria-label", labels.tray);
    tray.append(...children);
    return tray;
  };

  const buildNotice = () => {
    const message = document.createElement("div");
    message.className = "w-full text-xs text-text-warning";
    message.setAttribute("role", "status");
    message.textContent = notice;
    return message;
  };

  const render = () => {
    renderedChatKey = currentChatKey();
    const visibleEntries = chatEntries(renderedChatKey);

    for (const surface of document.querySelectorAll(SURFACE_SELECTOR)) {
      const tray = surface.querySelector(`:scope > .${TRAY_CLASS}`);
      if (visibleEntries.length === 0 && notice === null) {
        tray?.remove();
        continue;
      }

      const children = visibleEntries.map(buildChip);
      if (notice !== null) {
        children.push(buildNotice());
      }

      if (tray) {
        tray.replaceChildren(...children);
      } else {
        surface.prepend(buildTray(children));
      }
    }
  };

  const insertButtons = () => {
    for (const palette of document.querySelectorAll(PALETTE_SELECTOR)) {
      const anchor = palette.closest("span.shrink-0") ?? palette.parentElement;
      if (!anchor || anchor.querySelector(`:scope > .${BUTTON_CLASS}`)) {
        continue;
      }

      anchor.style.display = "inline-flex";
      anchor.style.alignItems = "center";
      anchor.append(buildButton());
    }
  };

  const toFileReference = (record) => ({
    file_id: record.file_id,
    filepath: record.filepath,
    filename: record.filename,
    type: record.type,
    llmDeliveryPath: record.llmDeliveryPath,
    bytes: record.bytes,
  });

  const parseTurnBody = (body) => {
    if (typeof body !== "string") {
      return null;
    }

    try {
      const payload = JSON.parse(body);
      return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
    } catch {
      return null;
    }
  };

  const withSandboxFiles = (body) => {
    const chatKey = currentChatKey();
    const records = uploadedRecords(chatKey);
    const payload = records.length > 0 ? parseTurnBody(body) : null;
    if (payload === null || payload.isRegenerate === true || payload.isContinued === true || payload.compact === true || payload.editedContent != null) {
      return null;
    }

    const files = Array.isArray(payload.files) ? payload.files : [];
    const knownIds = new Set(files.map((file) => file?.file_id));
    const addedRecords = records.filter((record) => !knownIds.has(record.file_id));
    payload.files = [...files, ...addedRecords.map(toFileReference)];
    return { body: JSON.stringify(payload), chatKey, fileIds: new Set(addedRecords.map((record) => record.file_id)) };
  };

  const isTurnRequest = (method, url) => method === "POST" && ((CHAT_START_PATTERN.test(url) && !CHAT_CONTROL_PATTERN.test(url)) || QUEUED_TURN_PATTERN.test(url));

  const isLogoutRequest = (method, url) => method === "POST" && LOGOUT_PATTERN.test(url);

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

    if (isLogoutRequest(method, url)) {
      try {
        return await originalFetch(input, init);
      } finally {
        forgetAll();
      }
    }

    const update = isTurnRequest(method, url) && !(input instanceof Request) ? withSandboxFiles(init?.body) : null;
    if (update === null) {
      return originalFetch(input, init);
    }

    const response = await originalFetch(input, { ...init, body: update.body });
    if (response.ok) {
      markSent(update.chatKey, update.fileIds);
    }
    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
    const upperMethod = String(method).toUpperCase();
    this.__libreBoxTurn = isTurnRequest(upperMethod, String(url));
    this.__libreBoxLogout = isLogoutRequest(upperMethod, String(url));
    return originalOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function send(body) {
    if (this.__libreBoxLogout) {
      this.addEventListener("loadend", forgetAll, { once: true });
    }

    const update = this.__libreBoxTurn ? withSandboxFiles(body) : null;
    if (update === null) {
      return originalSend.call(this, body);
    }

    this.addEventListener("load", () => {
      if (this.status >= 200 && this.status < 300) {
        markSent(update.chatKey, update.fileIds);
      }
    });
    return originalSend.call(this, update.body);
  };

  const isEnterToSend = () => {
    try {
      return localStorage.getItem("enterToSend") !== "false";
    } catch {
      return true;
    }
  };

  const isSendAttempt = (event, target) => {
    if (event.type === "click") {
      return target?.closest(SEND_SELECTOR) != null;
    }
    if (event.key !== "Enter" || event.isComposing || target?.id !== PROMPT_ID) {
      return false;
    }

    const isRunActive = document.querySelector(DURING_RUN_SELECTOR) !== null;
    if (event.ctrlKey || event.metaKey) {
      return isRunActive || !isEnterToSend();
    }
    return (event.altKey && isRunActive) || (!event.shiftKey && isEnterToSend());
  };

  const holdSendWhileUploading = (event) => {
    if (!isChatUploading(currentChatKey())) {
      return;
    }

    const target = event.target instanceof Element ? event.target : null;
    if (HOVER_EVENTS.includes(event.type)) {
      if (target?.closest(DURING_RUN_SELECTOR)) {
        event.stopPropagation();
      }
      return;
    }
    if (!isSendAttempt(event, target)) {
      return;
    }

    event.preventDefault();
    event.stopImmediatePropagation();
    showNotice(labels.wait);
  };

  for (const type of ["click", "keydown", ...HOVER_EVENTS]) {
    document.addEventListener(type, holdSendWhileUploading, true);
  }

  const update = () => {
    const chatKey = currentChatKey();
    loadChat(chatKey);
    insertButtons();

    const hasVisibleEntries = chatEntries(chatKey).length > 0 || notice !== null;
    const isTrayMissing = Array.from(document.querySelectorAll(SURFACE_SELECTOR)).some((surface) => !surface.querySelector(`:scope > .${TRAY_CLASS}`));
    if (chatKey !== renderedChatKey || (hasVisibleEntries && isTrayMissing)) {
      render();
    }
  };

  let isUpdateScheduled = false;

  const scheduleUpdate = () => {
    if (isUpdateScheduled) {
      return;
    }

    isUpdateScheduled = true;
    requestAnimationFrame(() => {
      isUpdateScheduled = false;
      update();
    });
  };

  const observe = () => {
    const observer = new MutationObserver(scheduleUpdate);
    observer.observe(document.body, { childList: true, subtree: true });
    scheduleUpdate();
  };

  if (document.body) {
    observe();
  } else {
    document.addEventListener("DOMContentLoaded", observe, { once: true });
  }
})();