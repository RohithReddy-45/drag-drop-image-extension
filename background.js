importScripts("fs-store.js");

const DEFAULT_SETTINGS = {
  enabled: false,
  popupDelayMs: 260,
  selectedFolderName: ""
};

const ACTION_ICONS = {
  active: {
    16: "icons/active16.png",
    32: "icons/active32.png",
    48: "icons/active48.png",
    128: "icons/active128.png"
  },
  inactive: {
    16: "icons/inactive16.png",
    32: "icons/inactive32.png",
    48: "icons/inactive48.png",
    128: "icons/inactive128.png"
  }
};

const SAVE_ERROR = {
  NO_SELECTED_FOLDER: "NO_SELECTED_FOLDER",
  FOLDER_PERMISSION_REQUIRED: "FOLDER_PERMISSION_REQUIRED",
  FOLDER_UNAVAILABLE: "FOLDER_UNAVAILABLE"
};

const IMAGE_ACCEPT_HEADER =
  "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";

const MIME_EXTENSION_MAP = {
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/svg+xml": ".svg",
  "image/webp": ".webp",
  "image/x-icon": ".ico"
};

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const next = {};

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (typeof current[key] === "undefined") {
      next[key] = value;
    }
  }

  if (Object.keys(next).length > 0) {
    await chrome.storage.local.set(next);
  }

  await updateActionIconFromSettings();
});

chrome.runtime.onStartup.addListener(() => {
  updateActionIconFromSettings().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.enabled) {
    updateActionIcon(Boolean(changes.enabled.newValue)).catch(() => {});
  }
});

updateActionIconFromSettings().catch(() => {});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "DOWNLOAD_IMAGE") {
    handleDownloadImage(message)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  return undefined;
});

async function updateActionIconFromSettings() {
  const settings = await chrome.storage.local.get({ enabled: false });
  await updateActionIcon(Boolean(settings.enabled));
}

async function updateActionIcon(isActive) {
  await chrome.action.setIcon({
    path: isActive ? ACTION_ICONS.active : ACTION_ICONS.inactive
  });
}

async function handleDownloadImage(message) {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);

  if (!settings.enabled) {
    throw new Error("Extension is stopped. Start it from the popup first.");
  }

  const candidateUrls = buildCandidateUrls(message);
  if (candidateUrls.length === 0) {
    throw new Error("No image URL received.");
  }

  let lastError = null;

  for (const rawUrl of candidateUrls) {
    if (rawUrl.startsWith("blob:")) {
      continue;
    }

    try {
      const savedName = await saveIntoChosenDirectory(rawUrl, message.suggestedName, message.pageUrl);
      return { fileName: savedName, savedTo: settings.selectedFolderName || "chosen folder" };
    } catch (error) {
      if (error?.message === SAVE_ERROR.NO_SELECTED_FOLDER) {
        return fallbackToDownloads(candidateUrls, message.suggestedName);
      }

      if (error?.message === SAVE_ERROR.FOLDER_PERMISSION_REQUIRED) {
        throw new Error("Write access is required. Open Settings and click Choose Folder to re-grant access.");
      }

      if (error?.message === SAVE_ERROR.FOLDER_UNAVAILABLE) {
        throw new Error("Selected folder is unavailable. Re-choose the folder in Settings.");
      }

      lastError = error;
    }
  }

  if (lastError) {
    throw lastError;
  }

  throw new Error("No downloadable image source was found.");
}

async function saveIntoChosenDirectory(rawUrl, suggestedName, pageUrl) {
  let dirHandle;
  try {
    dirHandle = await fsdbGetSelectedDirectoryHandle();
  } catch (_error) {
    throw new Error(SAVE_ERROR.FOLDER_UNAVAILABLE);
  }

  if (!dirHandle) {
    throw new Error(SAVE_ERROR.NO_SELECTED_FOLDER);
  }

  const permission = await queryDirectoryPermission(dirHandle);
  if (permission !== "granted") {
    throw new Error(SAVE_ERROR.FOLDER_PERMISSION_REQUIRED);
  }

  let response;
  try {
    response = await fetchImageSource(rawUrl, pageUrl);
  } catch (_error) {
    throw new Error("Could not fetch image data from source URL.");
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch image (${response.status}).`);
  }

  const fileBlob = await response.blob();
  const responseContentType = response.headers.get("content-type") || fileBlob.type || "";
  const baseName = sanitizeFileName(resolveFileName(rawUrl, suggestedName, responseContentType));
  const fileName = await makeUniqueFileName(dirHandle, baseName);

  try {
    const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(fileBlob);
    await writable.close();
  } catch (_error) {
    throw new Error(SAVE_ERROR.FOLDER_UNAVAILABLE);
  }

  return fileName;
}

async function makeUniqueFileName(dirHandle, fileName) {
  const parts = splitFileName(fileName);
  let attempt = 0;

  while (attempt < 1000) {
    const candidate = attempt === 0 ? fileName : `${parts.base} (${attempt})${parts.ext}`;
    try {
      await dirHandle.getFileHandle(candidate, { create: false });
      attempt += 1;
    } catch (_error) {
      return candidate;
    }
  }

  return `${parts.base}-${Date.now()}${parts.ext}`;
}

function splitFileName(fileName) {
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === fileName.length - 1) {
    return { base: fileName, ext: "" };
  }

  return {
    base: fileName.slice(0, dotIndex),
    ext: fileName.slice(dotIndex)
  };
}

async function queryDirectoryPermission(dirHandle) {
  if (!dirHandle?.queryPermission) {
    return "granted";
  }
  return dirHandle.queryPermission({ mode: "readwrite" });
}

function buildCandidateUrls(message) {
  const urls = [];
  const add = (value) => {
    if (typeof value !== "string") {
      return;
    }

    const trimmed = value.trim();
    if (!trimmed || urls.includes(trimmed)) {
      return;
    }

    urls.push(trimmed);
  };

  if (Array.isArray(message?.candidateUrls)) {
    message.candidateUrls.forEach((candidate) => add(candidate));
  }

  add(message?.imageUrl);
  return urls;
}

async function fallbackToDownloads(candidateUrls, suggestedName) {
  let lastError = null;

  for (const rawUrl of candidateUrls) {
    if (rawUrl.startsWith("blob:")) {
      continue;
    }

    const fileName = sanitizeFileName(extractFileName(rawUrl, suggestedName));
    try {
      const downloadId = await chrome.downloads.download({
        url: rawUrl,
        filename: fileName,
        conflictAction: "uniquify",
        saveAs: false
      });
      return { downloadId, fileName, savedTo: "default downloads" };
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    throw lastError;
  }

  throw new Error("Could not download any image source.");
}

async function fetchImageSource(rawUrl, pageUrl) {
  const baseHeaders = {
    Accept: IMAGE_ACCEPT_HEADER,
    "Cache-Control": "no-cache"
  };

  const firstAttempt = {
    credentials: "include",
    headers: baseHeaders,
    referrerPolicy: "strict-origin-when-cross-origin"
  };

  if (typeof pageUrl === "string" && pageUrl.trim()) {
    firstAttempt.referrer = pageUrl.trim();
  }

  try {
    return await fetch(rawUrl, firstAttempt);
  } catch (_error) {
    return fetch(rawUrl, {
      credentials: "include",
      headers: baseHeaders
    });
  }
}

function extractFileName(rawUrl, suggestedName) {
  const explicit = typeof suggestedName === "string" ? suggestedName.trim() : "";
  if (explicit) {
    return explicit;
  }

  try {
    const url = new URL(rawUrl);
    const pathname = decodeURIComponent(url.pathname || "");
    const candidate = pathname.split("/").filter(Boolean).pop();

    if (candidate) {
      return candidate;
    }
  } catch (_error) {
    // Ignore URL parsing errors and fallback below.
  }

  return `image-${Date.now()}.jpg`;
}

function resolveFileName(rawUrl, suggestedName, contentType) {
  const baseName = extractFileName(rawUrl, suggestedName);
  const inferredExtension = inferExtensionFromContentType(contentType);

  if (!inferredExtension) {
    return baseName;
  }

  const parts = splitFileName(baseName);
  if (!parts.ext) {
    return `${parts.base}${inferredExtension}`;
  }

  if (parts.ext.toLowerCase() === inferredExtension) {
    return baseName;
  }

  return `${parts.base}${inferredExtension}`;
}

function inferExtensionFromContentType(contentType) {
  if (!contentType || typeof contentType !== "string") {
    return "";
  }

  const normalizedType = contentType.split(";")[0].trim().toLowerCase();
  return MIME_EXTENSION_MAP[normalizedType] || "";
}

function sanitizeFileName(fileName) {
  const clean = fileName
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/[.\s]+$/g, "")
    .trim();

  if (!clean) {
    return `image-${Date.now()}.jpg`;
  }

  if (!clean.includes(".")) {
    return `${clean}.jpg`;
  }

  return clean;
}
