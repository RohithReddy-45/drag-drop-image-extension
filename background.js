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

  let dirHandle = null;
  let folderMode = true;

  try {
    dirHandle = await fsdbGetSelectedDirectoryHandle();
  } catch (_error) {
    throw new Error("Selected folder is unavailable. Re-choose the folder in Settings.");
  }

  if (!dirHandle) {
    folderMode = false;
  } else {
    const permission = await queryDirectoryPermission(dirHandle);
    if (permission !== "granted") {
      // Help the user recover quickly after extension reload / permission reset.
      chrome.runtime.openOptionsPage?.();
      throw new Error("Write access is required. Re-choose the folder in Settings (Allow on every visit).");
    }
  }

  if (!folderMode) {
    return fallbackToDownloads(candidateUrls, message.suggestedName);
  }

  const best = await pickBestImageBlob(candidateUrls, message.pageUrl, message.minWidthHint);
  const responseContentType = best.contentType || best.blob.type || "";
  const baseName = sanitizeFileName(
    resolveFileName(best.url, message.suggestedName, responseContentType),
  );
  const fileName = await makeUniqueFileName(dirHandle, baseName);

  try {
    const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(best.blob);
    await writable.close();
  } catch (_error) {
    throw new Error("Selected folder is unavailable. Re-choose the folder in Settings.");
  }

  return {
    fileName,
    savedTo: settings.selectedFolderName || "chosen folder",
    sourceUrl: best.url,
    bytes: best.blob.size,
  };
}

/**
 * Fetch top candidates and keep the largest valid image.
 * This avoids saving a display/srcset-sized asset when a larger original exists.
 */
async function pickBestImageBlob(candidateUrls, pageUrl, minWidthHint = 0) {
  const maxAttempts = Math.min(candidateUrls.length, 6);
  const viable = [];
  let lastError = null;

  for (let index = 0; index < maxAttempts; index += 1) {
    const rawUrl = candidateUrls[index];
    if (!rawUrl || rawUrl.startsWith("blob:")) {
      continue;
    }

    try {
      const response = await fetchImageSource(rawUrl, pageUrl);
      if (!response.ok) {
        lastError = new Error(`Failed to fetch image (${response.status}).`);
        continue;
      }

      const contentType = response.headers.get("content-type") || "";
      const blob = await response.blob();
      if (!(await isLikelyImageBlob(blob, contentType))) {
        lastError = new Error("Source did not return image data.");
        continue;
      }

      const dimensions = await readImageDimensions(blob);
      viable.push({
        url: rawUrl,
        blob,
        contentType: contentType || blob.type || "",
        width: dimensions?.width || 0,
        height: dimensions?.height || 0,
      });

      // Early stop: ranked-first candidate is already clearly full-size.
      if (
        viable.length === 1 &&
        (viable[0].width >= Math.max(1600, Number(minWidthHint) || 0) ||
          blob.size >= 450000)
      ) {
        break;
      }
    } catch (error) {
      lastError = error;
    }
  }

  if (viable.length === 0) {
    if (lastError) {
      throw lastError;
    }
    throw new Error("No downloadable image source was found.");
  }

  viable.sort((a, b) => {
    const areaDiff = b.width * b.height - a.width * a.height;
    if (areaDiff !== 0) {
      return areaDiff;
    }
    return b.blob.size - a.blob.size;
  });

  const best = viable[0];
  if (
    Number(minWidthHint) > 0 &&
    best.width > 0 &&
    best.width + 2 < Number(minWidthHint)
  ) {
    // Keep searching remainder if everything so far is smaller than what the page already rendered.
    for (let index = maxAttempts; index < candidateUrls.length; index += 1) {
      const rawUrl = candidateUrls[index];
      if (!rawUrl || rawUrl.startsWith("blob:")) {
        continue;
      }
      try {
        const response = await fetchImageSource(rawUrl, pageUrl);
        if (!response.ok) {
          continue;
        }
        const contentType = response.headers.get("content-type") || "";
        const blob = await response.blob();
        if (!(await isLikelyImageBlob(blob, contentType))) {
          continue;
        }
        const dimensions = await readImageDimensions(blob);
        if ((dimensions?.width || 0) >= Number(minWidthHint)) {
          return {
            url: rawUrl,
            blob,
            contentType: contentType || blob.type || "",
          };
        }
      } catch (_error) {
        // keep best so far
      }
    }
  }

  return best;
}

async function isLikelyImageBlob(blob, contentType) {
  const type = String(contentType || blob?.type || "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (type.startsWith("image/")) {
    return true;
  }

  if (type && type !== "application/octet-stream" && type !== "binary/octet-stream") {
    return false;
  }

  // Some CDNs omit/mislabel content-type — sniff magic bytes.
  try {
    const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return true; // jpeg
    }
    if (
      header.length >= 8 &&
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47
    ) {
      return true; // png
    }
    if (
      header.length >= 6 &&
      header[0] === 0x47 &&
      header[1] === 0x49 &&
      header[2] === 0x46
    ) {
      return true; // gif
    }
    if (
      header.length >= 12 &&
      header[0] === 0x52 &&
      header[1] === 0x49 &&
      header[2] === 0x46 &&
      header[3] === 0x46 &&
      header[8] === 0x57 &&
      header[9] === 0x45 &&
      header[10] === 0x42 &&
      header[11] === 0x50
    ) {
      return true; // webp
    }
  } catch (_error) {
    return false;
  }

  return false;
}

function readImageDimensions(blob) {
  if (typeof createImageBitmap !== "function") {
    return Promise.resolve(null);
  }

  return createImageBitmap(blob)
    .then((bitmap) => {
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close?.();
      return size;
    })
    .catch(() => null);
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
