const DB_NAME = "dropbridge-share-intake-v1";
const STORE_NAME = "pending";

export interface ShareIntakeRecord {
  id: string;
  createdAt: number;
  text: string;
  files: File[];
}

export async function consumePendingShareIntake(): Promise<{
  files: File[];
  texts: string[];
}> {
  if (typeof window === "undefined" || typeof indexedDB === "undefined") {
    return { files: [], texts: [] };
  }

  return new Promise((resolve) => {
    try {
      const openReq = indexedDB.open(DB_NAME, 1);

      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };

      openReq.onerror = () => resolve({ files: [], texts: [] });

      openReq.onsuccess = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.close();
          resolve({ files: [], texts: [] });
          return;
        }

        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const getAllReq = store.getAll();
        let records: ShareIntakeRecord[] = [];

        getAllReq.onsuccess = () => {
          records = Array.isArray(getAllReq.result)
            ? (getAllReq.result as ShareIntakeRecord[])
            : [];
          if (records.length > 0) {
            store.clear();
          }
        };

        tx.oncomplete = () => {
          db.close();
          records.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
          const files: File[] = [];
          const texts: string[] = [];

          for (const rec of records) {
            if (Array.isArray(rec.files)) {
              for (const f of rec.files) {
                if (f instanceof File || (f && typeof (f as Blob).arrayBuffer === "function")) {
                  files.push(
                    f instanceof File
                      ? f
                      : new File(
                          [f],
                          (f as Blob).type === "application/vnd.android.package-archive"
                            ? "shared-app.apk"
                            : "shared-file",
                          { type: (f as Blob).type || "application/octet-stream" }
                        )
                  );
                }
              }
            }
            if (typeof rec.text === "string" && rec.text.trim()) {
              texts.push(rec.text.trim());
            }
          }

          resolve({ files, texts });
        };

        tx.onerror = () => {
          db.close();
          resolve({ files: [], texts: [] });
        };
      };
    } catch {
      resolve({ files: [], texts: [] });
    }
  });
}
