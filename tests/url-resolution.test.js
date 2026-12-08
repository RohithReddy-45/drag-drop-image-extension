/**
 * Lightweight Node tests for full-res URL recovery helpers in content.js.
 * Run: node tests/url-resolution.test.js
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");

const sandbox = {
  console,
  URL,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: (cb) => setTimeout(cb, 0),
  window: { location: { href: "https://example.com/gallery/page" } },
  document: {
    addEventListener() {},
  },
  chrome: {
    storage: {
      local: { get: async () => ({}) },
      onChanged: { addListener() {} },
    },
  },
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;

vm.createContext(sandbox);

// Only evaluate the pure helper functions (skip bootstrap side effects by
// stubbing document/chrome above; bootstrap still runs and is fine).
vm.runInContext(source, sandbox);

function call(code) {
  return vm.runInContext(code, sandbox);
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)} but got ${JSON.stringify(actual)}`);
  }
}

// WordPress filename sizes
assertEqual(
  call('resolveFullResUrl("https://cdn.example.com/uploads/photo-300x200.jpg")'),
  "https://cdn.example.com/uploads/photo.jpg",
  "wordpress sized filename",
);

assertEqual(
  call('resolveFullResUrl("https://cdn.example.com/uploads/photo-scaled.jpg")'),
  "https://cdn.example.com/uploads/photo.jpg",
  "wordpress scaled filename",
);

// Next.js image optimizer unwrap
assertEqual(
  call(
    'resolveFullResUrl("https://site.com/_next/image?url=https%3A%2F%2Fcdn.example.com%2Ffull.png&w=640&q=75")',
  ),
  "https://cdn.example.com/full.png",
  "next/image unwrap",
);

// Shopify size suffix
assertEqual(
  call('resolveFullResUrl("https://cdn.shopify.com/s/files/1/image_300x300.jpg?v=123")'),
  "https://cdn.shopify.com/s/files/1/image.jpg?v=123",
  "shopify size suffix",
);

// Generic resize query params
assertEqual(
  call('resolveFullResUrl("https://cdn.example.com/pic.jpg?w=400&h=300&q=60")'),
  "https://cdn.example.com/pic.jpg",
  "generic resize params",
);

// Googleusercontent size token
{
  const out = call(
    'resolveFullResUrl("https://lh3.googleusercontent.com/abc123=w400-h300-rw")',
  );
  assertEqual(out, "https://lh3.googleusercontent.com/abc123", "googleusercontent cleanup");
}

// Srcset prefers largest width
{
  const entries = call(
    'parseSrcsetCandidates("thumb.png 300w, medium.png 600w, full.png 1200w")',
  );
  assertEqual(entries[0].url, "https://example.com/gallery/full.png", "srcset largest");
  assertEqual(entries[0].score, 1200, "srcset score");
}

// Candidate ranking: linked full image + resized src
{
  const ranked = call(`(() => {
    const bucket = [];
    pushUniqueCandidate(bucket, "https://example.com/thumb-300x200.png", 3600);
    const full = resolveFullResUrl("https://example.com/thumb-300x200.png");
    pushUniqueCandidate(bucket, full, 3600 + 1800);
    pushUniqueCandidate(bucket, "https://example.com/original.png", 14000);
    return sortCandidateEntries(bucket);
  })()`);
  assertEqual(ranked[0], "https://example.com/original.png", "anchor/full beats thumb");
}

assert(
  call('looksLikeResizedUrl("https://x.com/a.jpg?w=320")') === true,
  "detect resized query",
);
assert(
  call('looksLikeResizedUrl("https://x.com/uploads/original.jpg")') === false,
  "original not marked resized",
);
assertEqual(
  call('estimateUrlPixelWidth("https://x.com/a.jpg?w=640")'),
  640,
  "width hint",
);

assertEqual(
  call('normalizeHttpLikeUrl("/relative.jpg")'),
  "https://example.com/relative.jpg",
  "relative normalize",
);

// Path-segment sizes should strip reliably every call (no /g lastIndex bugs).
assertEqual(
  call('resolveFullResUrl("https://cdn.example.com/300x200/photo.webp")'),
  "https://cdn.example.com/photo.webp",
  "path size segment first call",
);
assertEqual(
  call('resolveFullResUrl("https://cdn.example.com/thumbnail/photo.webp")'),
  "https://cdn.example.com/photo.webp",
  "path size segment second call",
);

console.log("All URL resolution tests passed.");
