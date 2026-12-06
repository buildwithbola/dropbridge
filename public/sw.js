const CACHE_NAME = "dropbridge-shell-v5";
const SHARE_DB_NAME = "dropbridge-share-intake-v1";
const SHARE_STORE_NAME = "pending";
const SHELL_ASSETS = [
  "/",
  "/bridge",
  "/docs",
  "/manifest.json",
  "/icons/icon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

function saveShareIntakeRecord(record) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SHARE_STORE_NAME)) {
        db.createObjectStore(SHARE_STORE_NAME, { keyPath: "id" });
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(SHARE_STORE_NAME, "readwrite");
      tx.objectStore(SHARE_STORE_NAME).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

function normalizeSharedFile(val, index) {
  if (!(val instanceof Blob)) return null;
  if (val instanceof File && val.name) {
    return val;
  }
  if (val.size <= 0) return null;
  const fallbackName =
    val.type === "application/vnd.android.package-archive"
      ? `shared-app-${index}.apk`
      : `shared-file-${index}.bin`;
  return new File([val], fallbackName, {
    type: val.type || "application/octet-stream",
    lastModified: Date.now(),
  });
}

async function handleWebShareTargetPost(request) {
  try {
    const formData = await request.formData();
    const textParts = [];
    for (const key of ["url", "text", "title"]) {
      const val = formData.get(key);
      if (typeof val === "string" && val.trim()) {
        const clean = val.trim();
        if (!textParts.includes(clean)) textParts.push(clean);
      }
    }

    const files = [];
    const seenFiles = new Set();
    let fileIndex = 1;
    for (const val of formData.getAll("media")) {
      if (val instanceof Blob && !seenFiles.has(val)) {
        const normalized = normalizeSharedFile(val, fileIndex);
        if (normalized) {
          seenFiles.add(val);
          files.push(normalized);
          fileIndex += 1;
        }
      }
    }
    for (const [, val] of formData.entries()) {
      if (val instanceof Blob && !seenFiles.has(val)) {
        const normalized = normalizeSharedFile(val, fileIndex);
        if (normalized) {
          seenFiles.add(val);
          files.push(normalized);
          fileIndex += 1;
        }
      }
    }

    const combinedText = textParts.join(" - ").slice(0, 4000);
    await saveShareIntakeRecord({
      id: `share_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
      text: combinedText,
      files,
    });
  } catch {
    // Still redirect cleanly into the Bridge app
  }

  return Response.redirect(new URL("/bridge?shared_intake=1", self.location.origin).href, 303);
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS).catch(() => {}))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Web Share Target Level 2 (POST multipart/form-data from Android / Windows Share Sheet)
  if (event.request.method === "POST" && url.pathname === "/share-target") {
    event.respondWith(handleWebShareTargetPost(event.request));
    return;
  }

  if (event.request.method !== "GET") return;
  // Never intercept API routes or Next.js App Router RSC flight requests
  if (url.pathname.startsWith("/api/")) return;
  if (url.searchParams.has("_rsc") || event.request.headers.get("RSC") === "1") return;

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res && res.status === 200 && res.type === "basic") {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
