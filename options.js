const DEFAULT_SETTINGS = {
  popupDelayMs: 260,
  selectedFolderName: ""
};

const chooseFolderBtn = document.getElementById("chooseFolderBtn");
const clearFolderBtn = document.getElementById("clearFolderBtn");
const folderStatus = document.getElementById("folderStatus");
const folderStatusText = folderStatus.querySelector(".pill-text");
const delayRange = document.getElementById("delayRange");
const delayValue = document.getElementById("delayValue");
const saveDelayBtn = document.getElementById("saveDelayBtn");
const message = document.getElementById("message");
const toastHost = document.getElementById("toastHost");
const presetBtns = document.querySelectorAll(".preset-btn");

init().catch((error) => {
  showMessage(`Failed to load settings: ${error.message || String(error)}`, true, true);
});

async function init() {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  delayRange.value = String(normalizeDelay(settings.popupDelayMs));
  delayValue.textContent = delayRange.value;
  await refreshFolderStatus();

  updateRangeFill();
  updatePresetActive();

  delayRange.addEventListener("input", () => {
    delayValue.textContent = delayRange.value;
    updateRangeFill();
    updatePresetActive();
  });

  presetBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      delayRange.value = btn.dataset.value;
      delayValue.textContent = btn.dataset.value;
      updateRangeFill();
      updatePresetActive();
    });
  });

  saveDelayBtn.addEventListener("click", saveDelay);
  chooseFolderBtn.addEventListener("click", chooseFolder);
  clearFolderBtn.addEventListener("click", clearFolder);
}

async function chooseFolder() {
  if (!window.showDirectoryPicker) {
    showMessage("Folder picker is not supported in this browser build.", true, true);
    return;
  }

  try {
    const handle = await window.showDirectoryPicker({ mode: "readwrite" });
    const permission = await ensureDirectoryPermission(handle);
    if (permission !== "granted") {
      showMessage("Folder access was not granted.", true, true);
      return;
    }

    await fsdbSetSelectedDirectoryHandle(handle);
    await chrome.storage.local.set({
      selectedFolderName: handle.name || "Chosen Folder"
    });

    await refreshFolderStatus();
    showMessage("Folder selected. New drops will save there.", false, true);
  } catch (error) {
    if (error?.name === "AbortError") {
      return;
    }
    showMessage(`Could not select folder: ${error.message || String(error)}`, true, true);
  }
}

async function clearFolder() {
  await fsdbClearSelectedDirectoryHandle();
  await chrome.storage.local.set({ selectedFolderName: "" });
  renderFolderStatus("", "none");
  showMessage("Folder cleared. Downloads will fallback to browser default folder.", false, true);
}

async function saveDelay() {
  const delay = normalizeDelay(delayRange.value);
  await chrome.storage.local.set({ popupDelayMs: delay });
  delayValue.textContent = String(delay);
  showMessage(`Popup delay saved: ${delay} ms`, false, true);
}

async function refreshFolderStatus() {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  const dirHandle = await fsdbGetSelectedDirectoryHandle();

  if (!dirHandle) {
    renderFolderStatus("", "none");
    return;
  }

  const name = settings.selectedFolderName || dirHandle.name || "Chosen Folder";
  const permission = await queryDirectoryPermission(dirHandle);

  if (!settings.selectedFolderName && name) {
    await chrome.storage.local.set({ selectedFolderName: name });
  }

  renderFolderStatus(name, permission);
}

function renderFolderStatus(name, permission = "none") {
  folderStatus.classList.remove("granted", "prompt");

  if (!name) {
    folderStatusText.textContent = "Default browser Downloads";
    return;
  }

  if (permission === "granted") {
    folderStatusText.textContent = `${name} — access granted`;
    folderStatus.classList.add("granted");
    return;
  }

  folderStatusText.textContent = `${name} — permission required`;
  folderStatus.classList.add("prompt");
}

function updateRangeFill() {
  const min = Number(delayRange.min);
  const max = Number(delayRange.max);
  const val = Number(delayRange.value);
  const pct = ((val - min) / (max - min)) * 100;
  delayRange.style.setProperty("--pct", `${pct.toFixed(2)}%`);
}

function updatePresetActive() {
  const val = String(delayRange.value);
  presetBtns.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.value === val);
  });
}

function normalizeDelay(input) {
  const parsed = Number(input);
  if (!Number.isFinite(parsed)) {
    return 260;
  }
  return Math.min(2000, Math.max(100, Math.round(parsed)));
}

async function ensureDirectoryPermission(handle) {
  if (!handle?.queryPermission) {
    return "granted";
  }

  const current = await handle.queryPermission({ mode: "readwrite" });
  if (current === "granted") {
    return current;
  }

  if (!handle.requestPermission) {
    return current;
  }

  return handle.requestPermission({ mode: "readwrite" });
}

async function queryDirectoryPermission(handle) {
  if (!handle?.queryPermission) {
    return "granted";
  }

  try {
    return await handle.queryPermission({ mode: "readwrite" });
  } catch (_error) {
    return "prompt";
  }
}

function showMessage(text, isError = false, withToast = false) {
  message.textContent = text;
  message.style.color = isError ? "#a02222" : "#234293";
  if (withToast) {
    showToast(text, isError ? "error" : "success");
  }
}

function showToast(text, type = "success") {
  if (!toastHost) {
    return;
  }

  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = text;
  toastHost.appendChild(toast);

  requestAnimationFrame(() => {
    toast.classList.add("show");
  });

  window.setTimeout(() => {
    toast.classList.remove("show");
    window.setTimeout(() => {
      toast.remove();
    }, 220);
  }, 2600);
}
