# Drag Drop Image Saver (Chrome Extension)

A Manifest V3 Chrome extension that lets you drag images into a transparent drop zone and save them quickly.

## What it does

- Popup (extension icon): only `Start` and `Stop`.
- Dedicated settings page:
  - Choose any existing system folder using file manager picker.
  - Configure drag popup delay (100-2000 ms).
  - Shows practical tips.
- During drag:
  - Popup appears near cursor after configured delay.
  - It stays fixed in that opened position.
  - Image is saved only when dropped into the popup.
- Full-resolution bias:
  - Prefers linked originals, `srcset` largest entries, and common CDN “full” URL patterns.
  - When several candidates fetch successfully, keeps the largest image (not the display-sized one).

## Open settings page

1. Open `chrome://extensions`.
2. Find **Drag Drop Image Saver**.
3. Click **Details**.
4. Click **Extension options**.

## Load extension in Chrome

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked**.
4. Select:
   - `/home/<your-username>/Downloads/drag-drop-images-extension` (or wherever you cloned the repo).

## Files

- `manifest.json` - MV3 config + options page
- `background.js` - download and chosen-folder save logic
- `content.js` - drag detection + overlay popup
- `popup.html` / `popup.css` / `popup.js` - start/stop popup
- `options.html` / `options.css` / `options.js` - dedicated settings page
- `fs-store.js` - IndexedDB storage for selected folder handle
