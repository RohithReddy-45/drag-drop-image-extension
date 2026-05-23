const DEFAULT_SETTINGS = {
  enabled: false
};

const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const openSettingsBtn = document.getElementById("openSettingsBtn");
const message = document.getElementById("message");

init().catch((error) => {
  showMessage(`Failed to load settings: ${error.message || String(error)}`, true);
});

async function init() {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  renderStatus(Boolean(settings.enabled));

  startBtn.addEventListener("click", () => setEnabled(true));
  stopBtn.addEventListener("click", () => setEnabled(false));
  openSettingsBtn.addEventListener("click", openSettingsPage);
}

async function setEnabled(nextEnabled) {
  await chrome.storage.local.set({ enabled: nextEnabled });
  renderStatus(nextEnabled);
  showMessage(nextEnabled ? "Extension started." : "Extension stopped.");
}

function renderStatus(enabled) {
  startBtn.disabled = enabled;
  stopBtn.disabled = !enabled;
}

function showMessage(text, isError = false) {
  message.textContent = text;
  message.style.color = isError ? "#a02222" : "#234293";
}

function openSettingsPage() {
  chrome.runtime.openOptionsPage(() => {
    const error = chrome.runtime.lastError;
    if (error) {
      const url = chrome.runtime.getURL("options.html");
      const opened = window.open(url, "_blank", "noopener,noreferrer");
      if (!opened) {
        showMessage(`Could not open settings: ${error.message}`, true);
      }
    }
  });
}
