const FS_DB_NAME = "drag-drop-image-saver-db";
const FS_DB_VERSION = 1;
const FS_STORE_NAME = "kv";
const FS_SELECTED_DIR_KEY = "selectedDirectoryHandle";

function fsdbOpen() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(FS_DB_NAME, FS_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(FS_STORE_NAME)) {
        db.createObjectStore(FS_STORE_NAME);
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Failed to open IndexedDB."));
  });
}

async function fsdbSetSelectedDirectoryHandle(handle) {
  const db = await fsdbOpen();

  await new Promise((resolve, reject) => {
    const tx = db.transaction(FS_STORE_NAME, "readwrite");
    tx.objectStore(FS_STORE_NAME).put(handle, FS_SELECTED_DIR_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Failed to write directory handle."));
    tx.onabort = () => reject(tx.error || new Error("Directory handle write aborted."));
  });

  db.close();
}

async function fsdbGetSelectedDirectoryHandle() {
  const db = await fsdbOpen();

  const value = await new Promise((resolve, reject) => {
    const tx = db.transaction(FS_STORE_NAME, "readonly");
    const req = tx.objectStore(FS_STORE_NAME).get(FS_SELECTED_DIR_KEY);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to read directory handle."));
  });

  db.close();
  return value || null;
}

async function fsdbClearSelectedDirectoryHandle() {
  const db = await fsdbOpen();

  await new Promise((resolve, reject) => {
    const tx = db.transaction(FS_STORE_NAME, "readwrite");
    tx.objectStore(FS_STORE_NAME).delete(FS_SELECTED_DIR_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Failed to clear directory handle."));
    tx.onabort = () => reject(tx.error || new Error("Directory handle clear aborted."));
  });

  db.close();
}
