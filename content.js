const CURSOR_OFFSET_X = 42;
const CURSOR_OFFSET_Y = -28;
const DROP_SHRINK_MS = 90;
const DEFAULT_SETTINGS = {
  enabled: false,
  popupDelayMs: 260,
};

let isEnabled = false;
let popupDelayMs = 260;
let overlay = null;
let floatingToast = null;
let dragDelayTimer = null;
let currentDragImageUrl = "";
let currentDragCandidateUrls = [];
let currentSuggestedName = "";
let currentDragNaturalWidth = 0;
let lastPointerX = 0;
let lastPointerY = 0;

bootstrap().catch((error) => {
  console.error("[Drag Drop Image Saver] Failed to bootstrap", error);
});

async function bootstrap() {
  const settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  isEnabled = Boolean(settings.enabled);
  popupDelayMs = normalizeDelay(settings.popupDelayMs);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") {
      return;
    }

    if (changes.enabled) {
      isEnabled = Boolean(changes.enabled.newValue);
      if (!isEnabled) {
        resetDragState();
        hideOverlay();
      }
    }

    if (changes.popupDelayMs) {
      popupDelayMs = normalizeDelay(changes.popupDelayMs.newValue);
    }
  });

  document.addEventListener("dragstart", onDragStart, true);
  document.addEventListener("dragover", onDocumentDragOver, true);
  document.addEventListener("dragend", onDragEnd, true);
  document.addEventListener("drop", onDocumentDrop, true);
  document.addEventListener("keydown", onKeyDown, true);
}

function onDragStart(event) {
  if (!isEnabled) {
    return;
  }

  const dragInfo = getDragImageInfo(event);
  if (!dragInfo.url) {
    return;
  }

  currentDragImageUrl = dragInfo.url;
  currentDragCandidateUrls = dragInfo.candidateUrls;
  currentSuggestedName = dragInfo.suggestedName;
  currentDragNaturalWidth = dragInfo.naturalWidth || 0;
  lastPointerX = event.clientX;
  lastPointerY = event.clientY;

  if (dragDelayTimer) {
    clearTimeout(dragDelayTimer);
  }

  dragDelayTimer = window.setTimeout(() => {
    showOverlay();
  }, popupDelayMs);
}

function onDocumentDragOver(event) {
  if (!isEnabled || !currentDragImageUrl) {
    return;
  }

  lastPointerX = event.clientX;
  lastPointerY = event.clientY;
}

function onDragEnd() {
  resetDragState();
  hideOverlay();
}

function onDocumentDrop(event) {
  const overlayEl = overlay;
  if (
    overlayEl &&
    event.target instanceof Node &&
    overlayEl.contains(event.target)
  ) {
    return;
  }

  resetDragState();
  hideOverlay();
}

function onKeyDown(event) {
  if (event.key === "Escape") {
    resetDragState();
    hideOverlay();
  }
}

function getDragImageInfo(event) {
  const target = event.target instanceof Element ? event.target : null;
  const candidateUrls = collectCandidateImageUrls(target, event.dataTransfer);

  const directImage = target?.closest("img");
  const naturalWidth = directImage?.naturalWidth || 0;

  if (candidateUrls.length > 0) {
    const bestUrl = candidateUrls[0];
    console.debug("[DDIS] candidate URLs (sorted best→worst):", candidateUrls);
    console.debug("[DDIS] chosen URL:", bestUrl);
    return {
      url: bestUrl,
      candidateUrls,
      suggestedName: extractNameFromUrl(bestUrl),
      naturalWidth,
    };
  }

  if (directImage?.currentSrc || directImage?.src) {
    const src = directImage.currentSrc || directImage.src;
    console.debug("[DDIS] fallback to currentSrc/src:", src);
    return {
      url: src,
      candidateUrls: [src],
      suggestedName: extractNameFromUrl(src),
      naturalWidth,
    };
  }

  const anchor = target?.closest("a[href]");
  const href = anchor?.getAttribute("href") || "";
  if (href && seemsImageUrl(href)) {
    const absolute = new URL(href, window.location.href).toString();
    return {
      url: absolute,
      candidateUrls: [absolute],
      suggestedName: extractNameFromUrl(href),
      naturalWidth,
    };
  }

  const transferUrl = readImageUrlFromDataTransfer(event.dataTransfer);
  return {
    url: transferUrl,
    candidateUrls: transferUrl ? [transferUrl] : [],
    suggestedName: extractNameFromUrl(transferUrl),
    naturalWidth,
  };
}

function collectCandidateImageUrls(target, dataTransfer) {
  const candidates = [];
  const directImage = target?.closest("img") || null;
  const picture = directImage?.closest("picture") || null;
  const anchor = target?.closest("a[href]") || null;

  const imageDataAttrs = [
    "data-original",
    "data-full",
    "data-full-url",
    "data-zoom-src",
    "data-zoom",
    "data-large",
    "data-hi-res",
    "data-highres",
    "data-lazy-src",
    "data-src",
    "data-image",
    "data-url",
  ];

  const pushWithFullRes = (rawUrl, baseScore) => {
    const normalized = normalizeHttpLikeUrl(rawUrl);
    if (!normalized) {
      return;
    }

    // Prefer URLs that already look unresized; demote obvious thumbs.
    const sizeHint = estimateUrlPixelWidth(normalized);
    const resizedPenalty = looksLikeResizedUrl(normalized) ? 800 : 0;
    pushUniqueCandidate(
      candidates,
      normalized,
      baseScore + sizeHint - resizedPenalty,
    );

    const fullRes = resolveFullResUrl(normalized);
    if (fullRes && fullRes !== normalized) {
      const fullHint = estimateUrlPixelWidth(fullRes);
      pushUniqueCandidate(
        candidates,
        fullRes,
        baseScore + 1800 + Math.max(fullHint, sizeHint + 400),
      );
    }
  };

  if (directImage) {
    // Explicit original/full-res attributes beat display-sized srcset entries.
    imageDataAttrs.forEach((attr, index) => {
      const val = directImage.getAttribute(attr) || "";
      if (val) {
        pushWithFullRes(val, 12000 - index * 40);
      }
    });

    // srcset / <picture>: always prefer the largest width descriptor.
    // Do NOT boost the currently loaded naturalWidth — that is often only the
    // viewport/DPR-appropriate size and causes slightly soft downloads.
    const srcsetEntries = parseSrcsetCandidates(directImage.srcset);
    srcsetEntries.forEach(({ url, score }) => {
      pushWithFullRes(url, 7000 + score);
    });

    const currentSrc = normalizeHttpLikeUrl(directImage.currentSrc || "");
    const src = normalizeHttpLikeUrl(directImage.src || "");
    if (currentSrc) {
      pushWithFullRes(currentSrc, 5200);
    }
    if (src) {
      pushWithFullRes(src, 3600);
    }
  }

  if (picture) {
    picture.querySelectorAll("source[srcset]").forEach((source) => {
      parseSrcsetCandidates(source.getAttribute("srcset") || "").forEach(
        ({ url, score }) => {
          pushWithFullRes(url, 7800 + score);
        },
      );
    });
  }

  if (anchor) {
    imageDataAttrs.forEach((attr, index) => {
      const val = anchor.getAttribute(attr) || "";
      if (val) {
        pushWithFullRes(val, 12500 - index * 40);
      }
    });
  }

  // Gallery pattern: thumbnail <img> inside <a href="full.jpg">.
  // Prefer the linked asset strongly over the displayed bitmap.
  const anchorHref = anchor?.getAttribute("href") || "";
  if (anchorHref && seemsImageUrl(anchorHref)) {
    pushWithFullRes(anchorHref, 14000);
  }

  const transferUrl = readImageUrlFromDataTransfer(dataTransfer);
  if (transferUrl) {
    // dataTransfer usually mirrors the dragged src (display size), so keep it low.
    pushWithFullRes(transferUrl, 1200);
  }

  return sortCandidateEntries(candidates);
}

function estimateUrlPixelWidth(rawUrl) {
  const normalized = normalizeHttpLikeUrl(rawUrl);
  if (!normalized || normalized.startsWith("data:")) {
    return 0;
  }

  try {
    const url = new URL(normalized);
    const params = url.searchParams;
    for (const key of ["w", "width", "maxwidth", "max_width", "fit"]) {
      const value = params.get(key);
      if (!value) {
        continue;
      }
      const match = String(value).match(/(\d{2,5})/);
      if (match) {
        return Number.parseInt(match[1], 10);
      }
    }

    const path = `${url.pathname}${url.search}`;
    const patterns = [
      /[=/]s(?:=|)?(\d{2,5})(?:[/?-]|$)/i,
      /[=/]w(\d{2,5})(?:[/?-]|$)/i,
      /_(\d{2,5})x\d+/i,
      /-(\d{2,5})x\d+/i,
      /\/(\d{2,5})x\d+\//i,
      /[?&](?:w|width)=(\d{2,5})/i,
    ];

    let best = 0;
    for (const pattern of patterns) {
      const match = path.match(pattern);
      if (match) {
        best = Math.max(best, Number.parseInt(match[1], 10));
      }
    }
    return best;
  } catch (_error) {
    return 0;
  }
}

function looksLikeResizedUrl(rawUrl) {
  const normalized = normalizeHttpLikeUrl(rawUrl);
  if (!normalized || normalized.startsWith("data:")) {
    return false;
  }

  try {
    const url = new URL(normalized);
    if (url.pathname === "/_next/image") {
      return true;
    }
    if (url.pathname.includes("/cdn-cgi/image/")) {
      return true;
    }
    if (
      /(?:_|\-)\d{2,5}x\d{2,5}(?=\.(?:avif|bmp|gif|jpe?g|png|webp))/i.test(
        url.pathname,
      )
    ) {
      return true;
    }
    if (/[=/](?:s|w)\d{2,5}(?:-|\/|\?|$)/i.test(`${url.pathname}${url.search}`)) {
      return true;
    }
    return ["w", "h", "width", "height", "resize", "fit", "quality", "q"].some(
      (key) => url.searchParams.has(key),
    );
  } catch (_error) {
    return false;
  }
}

function parseSrcsetCandidates(srcset) {
  if (!srcset || typeof srcset !== "string") {
    return [];
  }

  const entries = srcset
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const parts = entry.split(/\s+/);
      const url = normalizeHttpLikeUrl(parts[0] || "");
      const descriptor = parts[1] || "";
      return {
        url,
        score: scoreSrcsetDescriptor(descriptor),
      };
    })
    .filter((entry) => Boolean(entry.url));

  entries.sort((a, b) => b.score - a.score);
  return entries;
}

function scoreSrcsetDescriptor(descriptor) {
  if (!descriptor) {
    return 0;
  }

  if (descriptor.endsWith("w")) {
    const value = Number.parseInt(descriptor.slice(0, -1), 10);
    return Number.isFinite(value) ? value : 0;
  }

  if (descriptor.endsWith("x")) {
    const value = Number.parseFloat(descriptor.slice(0, -1));
    return Number.isFinite(value) ? Math.round(value * 1000) : 0;
  }

  return 0;
}

function sortCandidateEntries(entries) {
  entries.sort((a, b) => b.score - a.score);
  return entries.map((entry) => entry.url);
}

/**
 * Attempts to derive a full-resolution URL from a known CDN/CMS resize pattern.
 * Returns the cleaned URL string, or empty string if no transformation was made.
 */
function resolveFullResUrl(rawUrl) {
  const normalized = normalizeHttpLikeUrl(rawUrl);
  if (!normalized || normalized.startsWith("data:")) {
    return "";
  }

  let url;
  try {
    url = new URL(normalized);
  } catch (_e) {
    return "";
  }

  // ── Next.js Image Optimization ──────────────────────────────────────────────
  // e.g. /_next/image?url=https%3A%2F%2F...&w=640&q=75
  if (url.pathname === "/_next/image") {
    const inner = url.searchParams.get("url");
    if (inner) {
      try {
        return new URL(inner, url.origin).toString();
      } catch (_e) {}
    }
  }

  // ── Cloudflare Image Resizing ───────────────────────────────────────────────
  // e.g. /cdn-cgi/image/width=800,quality=75/https://example.com/photo.jpg
  //  or  /cdn-cgi/image/width=800/path/to/photo.jpg
  if (url.pathname.includes("/cdn-cgi/image/")) {
    const marker = "/cdn-cgi/image/";
    const idx = url.pathname.indexOf(marker);
    const rest = url.pathname.slice(idx + marker.length);
    const slash = rest.indexOf("/");
    if (slash >= 0) {
      const target = rest.slice(slash + 1);
      if (/^https?:\/\//i.test(target)) {
        try {
          return new URL(target).toString();
        } catch (_e) {}
      }
      if (target) {
        try {
          return new URL(`/${target}`.replace(/^\/+/, "/"), url.origin).toString();
        } catch (_e) {}
      }
    }
  }

  // ── Google User Content / lh3 thumbnails ────────────────────────────────────
  // e.g. .../abc=w400-h300-rw  or  .../abc=s400  or  .../abc=w400
  if (
    /(googleusercontent|ggpht|google)\.com$/i.test(url.hostname) ||
    url.hostname.endsWith("googleusercontent.com")
  ) {
    const cleanedPath = url.pathname.replace(
      /(?:=|\/)(?:[swh]\d{2,5}|w\d{2,5}-h\d{2,5})(?:-[a-z0-9-]+)*$/i,
      "",
    );
    if (cleanedPath !== url.pathname) {
      const cleaned = new URL(url);
      cleaned.pathname = cleanedPath;
      cleaned.search = "";
      return cleaned.toString();
    }
    if (url.searchParams.has("sz")) {
      const cleaned = new URL(url);
      cleaned.searchParams.delete("sz");
      return cleaned.toString();
    }
  }

  // ── WordPress attachment sizes in filename ──────────────────────────────────
  // e.g. photo-1024x768.jpg → photo.jpg   (also -scaled)
  {
    const wpPath = url.pathname.replace(
      /-(?:\d{2,5}x\d{2,5}|scaled)(?=\.(?:avif|bmp|gif|jpe?g|png|webp)$)/i,
      "",
    );
    if (wpPath !== url.pathname) {
      const cleaned = new URL(url);
      cleaned.pathname = wpPath;
      return cleaned.toString();
    }
  }

  // ── WordPress / Jetpack image CDN ───────────────────────────────────────────
  // e.g. https://i0.wp.com/example.com/image.jpg?resize=800,600&quality=80
  if (/^i\d+\.wp\.com$/.test(url.hostname)) {
    const cleanUrl = new URL(url);
    ["resize", "fit", "w", "h", "quality", "strip", "zoom"].forEach((p) =>
      cleanUrl.searchParams.delete(p),
    );
    if (cleanUrl.toString() !== normalized) {
      return cleanUrl.toString();
    }
  }

  // ── Cloudinary ───────────────────────────────────────────────────────────────
  // e.g. https://res.cloudinary.com/demo/image/upload/w_300,h_200,c_fill/sample.jpg
  //  → https://res.cloudinary.com/demo/image/upload/sample.jpg
  if (url.hostname.includes("cloudinary.com")) {
    const newPath = url.pathname.replace(
      /\/image\/upload\/([^/]+\/)+/,
      (match) => {
        // Remove transformation segments (they contain commas or underscores with known keys)
        const parts = match.split("/").filter(Boolean);
        const filtered = parts.filter(
          (p) =>
            !/^(w_|h_|c_|f_|q_|e_|dpr_|ar_|g_|r_|t_|l_|fl_|if_|dn_|dl_|pg_|vs_|sp_|ki_|br_|b_|bo_|co_|m_|o_|p_|x_|y_|z_|a_|d_|s_|u_|v\d+,?)/.test(
              p,
            ),
        );
        return `/${filtered.join("/")}/`;
      },
    );
    if (newPath !== url.pathname) {
      const cleaned = new URL(url);
      cleaned.pathname = newPath;
      cleaned.search = "";
      return cleaned.toString();
    }
  }

  // ── imgix ────────────────────────────────────────────────────────────────────
  // e.g. https://example.imgix.net/image.jpg?w=400&h=300&auto=format&fit=crop
  if (url.hostname.endsWith(".imgix.net")) {
    const cleaned = new URL(url);
    [
      "w",
      "h",
      "fit",
      "auto",
      "q",
      "dpr",
      "crop",
      "ar",
      "fm",
      "cs",
      "usm",
      "sat",
      "hue",
      "con",
      "bri",
      "exp",
      "high",
      "shad",
      "sharp",
      "vib",
      "gam",
      "htn",
      "mono",
      "sepia",
      "trim",
      "pad",
      "bg",
      "blend",
      "ba",
      "bc",
      "bf",
      "bp",
      "bs",
      "bx",
      "by",
      "mark",
      "mask",
      "nr",
      "nrs",
      "px",
      "rect",
      "ch",
      "eff",
    ].forEach((p) => cleaned.searchParams.delete(p));
    if (cleaned.toString() !== normalized) {
      return cleaned.toString();
    }
  }

  // ── Shopify ──────────────────────────────────────────────────────────────────
  // e.g. https://cdn.shopify.com/s/files/.../image_300x300.jpg?v=123
  //  → https://cdn.shopify.com/s/files/.../image.jpg?v=123
  if (
    url.hostname.includes(".shopify.com") ||
    url.hostname.includes("cdn.shopify.com")
  ) {
    const newPath = url.pathname.replace(
      /(_\d+x\d*|_\d*x\d+|_crop_\w+)(?=\.(jpg|jpeg|png|gif|webp|avif))/i,
      "",
    );
    if (newPath !== url.pathname) {
      const cleaned = new URL(url);
      cleaned.pathname = newPath;
      return cleaned.toString();
    }
  }

  // ── Path-based size segments ─────────────────────────────────────────────────
  // Many Asian CDNs (Grab, Gojek, Zomato, Swiggy, etc.) and generic image
  // servers embed dimensions directly in the path rather than query params.
  // e.g. /300x200/image.webp  →  /image.webp
  //      /w300/image.webp     →  /image.webp
  //      /thumbnail/image.jpg →  /image.jpg
  // Note: do not use RegExp#test with a shared /g regex — lastIndex would
  // make subsequent replace calls skip matches intermittently.
  const SIZE_PATH_RE =
    /\/(?:\d+x\d+|w_?\d+|h_?\d+|\d+w|\d+h|thumbnail|thumb|small|medium|large|preview|resize|scaled|crop|square)(?=\/)/gi;
  const sizeStrippedPath = url.pathname.replace(SIZE_PATH_RE, "") || "/";
  if (sizeStrippedPath !== url.pathname) {
    const pathCleaned = new URL(url);
    pathCleaned.pathname = sizeStrippedPath;
    return pathCleaned.toString();
  }

  // ── Generic CDN / CMS resize query params ────────────────────────────────────
  // Remove the most common width/height/quality resize query params used by
  // WordPress, Ghost, Contentful, Sanity, Prismic, Strapi, ImageKit, Bunny CDN, etc.
  const RESIZE_PARAMS = [
    "w",
    "h",
    "width",
    "height",
    "q",
    "quality",
    "resize",
    "size",
    "fit",
    "crop",
    "s",
    "dpr",
    "format",
    "fm",
    "auto",
    "sharp",
    "trim",
  ];

  const cleaned = new URL(url);
  let removed = 0;
  RESIZE_PARAMS.forEach((p) => {
    if (cleaned.searchParams.has(p)) {
      cleaned.searchParams.delete(p);
      removed++;
    }
  });

  // Only return the cleaned URL if we actually removed something meaningful
  if (removed > 0 && cleaned.toString() !== normalized) {
    return cleaned.toString();
  }

  return "";
}

function pushUniqueCandidate(bucket, rawUrl, score = 0) {
  const normalized = normalizeHttpLikeUrl(rawUrl);
  if (!normalized) {
    return;
  }

  const existing = bucket.find((entry) => entry.url === normalized);
  if (existing) {
    existing.score = Math.max(existing.score, score);
    return;
  }

  bucket.push({ url: normalized, score });
}

function normalizeHttpLikeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    return "";
  }

  const candidate = rawUrl.trim();
  if (!candidate) {
    return "";
  }

  if (candidate.startsWith("data:image/")) {
    return candidate;
  }

  try {
    const resolved = new URL(candidate, window.location.href);
    if (!["http:", "https:"].includes(resolved.protocol)) {
      return "";
    }
    return resolved.toString();
  } catch (_error) {
    return "";
  }
}

function readImageUrlFromDataTransfer(dataTransfer) {
  if (!dataTransfer) {
    return "";
  }

  const uriList = dataTransfer.getData("text/uri-list");
  if (uriList) {
    const lines = uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    for (const line of lines) {
      if (seemsImageUrl(line)) {
        return line;
      }
    }
  }

  const plain = dataTransfer.getData("text/plain");
  if (seemsImageUrl(plain)) {
    return plain;
  }

  return "";
}

function seemsImageUrl(value) {
  if (!value || typeof value !== "string") {
    return false;
  }

  const candidate = value.trim();
  if (!candidate) {
    return false;
  }

  if (candidate.startsWith("data:image/")) {
    return true;
  }

  try {
    const url = new URL(candidate, window.location.href);
    if (!["http:", "https:"].includes(url.protocol)) {
      return false;
    }

    return /\.(avif|bmp|gif|ico|jpe?g|png|svg|webp)(\?.*)?$/i.test(url.href);
  } catch (_error) {
    return false;
  }
}

function extractNameFromUrl(value) {
  if (!value || typeof value !== "string") {
    return "";
  }

  try {
    const url = new URL(value, window.location.href);
    const part = decodeURIComponent(
      url.pathname.split("/").filter(Boolean).pop() || "",
    );
    return part || "";
  } catch (_error) {
    return "";
  }
}

function showOverlay() {
  if (!isEnabled) {
    return;
  }

  const el = getOverlayElement();
  // Make the overlay measurable before clamping — with display:none the panel
  // reports 0×0 and can open clipped against the right/bottom edges.
  el.style.display = "flex";
  updatePanelPosition(lastPointerX, lastPointerY);

  requestAnimationFrame(() => {
    updatePanelPosition(lastPointerX, lastPointerY);
    el.classList.add("ddis-visible");
  });
}

function hideOverlay() {
  if (!overlay) {
    return;
  }

  overlay.classList.remove("ddis-visible", "ddis-over", "ddis-saving");
  overlay.style.display = "none";
}

function resetDragState() {
  if (dragDelayTimer) {
    clearTimeout(dragDelayTimer);
    dragDelayTimer = null;
  }

  currentDragImageUrl = "";
  currentDragCandidateUrls = [];
  currentSuggestedName = "";
  currentDragNaturalWidth = 0;
}

function getOverlayElement() {
  if (overlay) {
    return overlay;
  }

  overlay = document.createElement("div");
  overlay.id = "ddis-overlay";
  overlay.style.display = "none";
  overlay.innerHTML = `
    <div id="ddis-panel" role="button" aria-label="Drop image here to download">
      <div id="ddis-title">Drop Image Here</div>
      <div id="ddis-sub">Release to download</div>
    </div>
  `;

  const style = document.createElement("style");
  style.textContent = `
    #ddis-overlay {
      position: fixed;
      inset: 0;
      z-index: 2147483646;
      pointer-events: none;
      background: rgba(7, 17, 30, 0.04);
      opacity: 0;
      transition: opacity 0.16s ease;
      display: none;
    }

    #ddis-overlay.ddis-visible {
      opacity: 1;
    }

    #ddis-panel {
      position: fixed;
      top: 0;
      left: 0;
      width: min(285px, calc(100vw - 24px));
      min-height: 125px;
      border: 2px dashed rgba(28, 77, 153, 0.65);
      background: rgba(235, 243, 255, 0.85);
      border-radius: 16px;
      box-shadow: 0 10px 30px rgba(10, 27, 55, 0.22);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      color: #173875;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      text-align: center;
      padding: 14px;
      pointer-events: auto;
      transform: translate3d(var(--ddis-x, 16px), var(--ddis-y, 16px), 0) scale(1);
      transition: transform 0.11s ease, background 0.12s ease, border-color 0.12s ease;
    }

    #ddis-overlay.ddis-over #ddis-panel {
      border-color: rgba(28, 153, 85, 0.95);
      background: rgba(224, 250, 235, 0.92);
      transform: translate3d(var(--ddis-x, 16px), var(--ddis-y, 16px), 0) scale(0.97);
    }

    #ddis-overlay.ddis-saving #ddis-panel {
      border-color: rgba(28, 153, 85, 1);
      background: rgba(208, 245, 221, 0.96);
      transform: translate3d(var(--ddis-x, 16px), var(--ddis-y, 16px), 0) scale(0.93);
    }

    #ddis-title {
      font-size: 18px;
      font-weight: 700;
    }

    #ddis-sub {
      font-size: 13px;
      opacity: 0.84;
    }

  `;

  overlay.appendChild(style);
  document.documentElement.appendChild(overlay);

  const panel = overlay.querySelector("#ddis-panel");

  panel.addEventListener("dragenter", (event) => {
    event.preventDefault();
    event.stopPropagation();
    overlay.classList.add("ddis-over");
  });

  panel.addEventListener("dragleave", (event) => {
    event.preventDefault();
    event.stopPropagation();
    overlay.classList.remove("ddis-over");
  });

  panel.addEventListener("dragover", (event) => {
    event.preventDefault();
    event.stopPropagation();
    overlay.classList.add("ddis-over");
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  });

  panel.addEventListener("drop", async (event) => {
    event.preventDefault();
    event.stopPropagation();

    const transferUrl = readImageUrlFromDataTransfer(event.dataTransfer);
    // Prefer the ranked candidate list gathered at dragstart. dataTransfer often
    // only exposes the display-sized src, which is the usual "slightly blurry" case.
    const candidateUrls = Array.from(
      new Set(
        [
          ...currentDragCandidateUrls,
          normalizeHttpLikeUrl(currentDragImageUrl),
          normalizeHttpLikeUrl(transferUrl),
        ].filter(Boolean),
      ),
    );
    const imageUrl = candidateUrls[0] || currentDragImageUrl || transferUrl;
    const suggestedName =
      currentSuggestedName || extractNameFromUrl(imageUrl);
    const minWidthHint = currentDragNaturalWidth || 0;

    overlay.classList.remove("ddis-over");
    overlay.classList.add("ddis-saving");
    await sleep(DROP_SHRINK_MS);

    resetDragState();
    hideOverlay();

    if (!imageUrl) {
      showToast("No image URL detected from drag source.", true);
      return;
    }

    try {
      const response = await sendMessage({
        type: "DOWNLOAD_IMAGE",
        imageUrl,
        candidateUrls,
        pageUrl: window.location.href,
        suggestedName,
        minWidthHint,
      });

      if (!response?.ok) {
        throw new Error(response?.error || "Download failed.");
      }

      const where = response.savedTo ? ` → ${response.savedTo}` : "";
      showToast(`Saved: ${response.fileName}${where}`);
    } catch (error) {
      showToast(error.message || String(error), true);
    }
  });

  return overlay;
}

function updatePanelPosition(pointerX, pointerY) {
  if (!overlay) {
    return;
  }

  const panel = overlay.querySelector("#ddis-panel");
  if (!panel) {
    return;
  }

  const rect = panel.getBoundingClientRect();
  const panelWidth = Math.max(rect.width, Math.min(285, window.innerWidth - 24));
  const panelHeight = Math.max(rect.height, 125);
  const maxX = Math.max(8, window.innerWidth - panelWidth - 8);
  const maxY = Math.max(8, window.innerHeight - panelHeight - 8);

  const nextX = clamp(pointerX + CURSOR_OFFSET_X, 8, maxX);
  const nextY = clamp(pointerY + CURSOR_OFFSET_Y, 8, maxY);

  panel.style.setProperty("--ddis-x", `${nextX}px`);
  panel.style.setProperty("--ddis-y", `${nextY}px`);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function sleep(ms) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function normalizeDelay(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return 260;
  }
  return Math.min(2000, Math.max(100, Math.round(parsed)));
}

function sendMessage(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(payload, (response) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError) {
        reject(new Error(runtimeError.message));
        return;
      }
      resolve(response);
    });
  });
}

let toastTimer = null;

function showToast(text, isError = false) {
  const el = getFloatingToastElement();
  if (!el) {
    return;
  }

  el.textContent = text;
  el.style.background = isError
    ? "rgba(121, 18, 18, 0.92)"
    : "rgba(15, 27, 43, 0.88)";
  el.classList.add("ddis-show");

  if (toastTimer) {
    clearTimeout(toastTimer);
  }

  toastTimer = window.setTimeout(() => {
    el.classList.remove("ddis-show");
  }, 2600);
}

function getFloatingToastElement() {
  if (floatingToast) {
    return floatingToast;
  }

  floatingToast = document.createElement("div");
  floatingToast.id = "ddis-floating-toast";
  floatingToast.setAttribute("aria-live", "polite");

  const style = document.createElement("style");
  style.textContent = `
    #ddis-floating-toast {
      position: fixed;
      right: 18px;
      bottom: 18px;
      max-width: min(360px, calc(100vw - 36px));
      border-radius: 10px;
      background: rgba(15, 27, 43, 0.92);
      color: #ffffff;
      font: 500 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      padding: 9px 12px;
      opacity: 0;
      transform: translateY(6px);
      transition: opacity 0.16s ease, transform 0.16s ease;
      z-index: 2147483647;
      pointer-events: none;
    }

    #ddis-floating-toast.ddis-show {
      opacity: 1;
      transform: translateY(0);
    }
  `;

  document.documentElement.appendChild(style);
  document.documentElement.appendChild(floatingToast);
  return floatingToast;
}
