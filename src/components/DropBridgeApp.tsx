"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { DropBridgeEngine } from "@/lib/bridgeEngine";
import {
  appendTransferHistory,
  clearTransferHistory,
  loadTransferHistory,
  removeHistoryEntry,
  type HistoryEntry,
} from "@/lib/historyStore";
import { consumePendingShareIntake } from "@/lib/shareIntake";
import {
  forgetTrustedDevice,
  getAutoRejoinEnabled,
  loadTrustedDevices,
  setAutoRejoinEnabled,
} from "@/lib/trustedDevices";
import type { BridgeSnapshot, FileTransferItem, TrustedDevice } from "@/lib/types";
import { usePwaInstall } from "@/lib/usePwaInstall";
import { normalizeCode, saveDeviceName } from "@/lib/utils";
import { DesktopSplitView } from "./DesktopSplitView";
import { MediaPreviewModal } from "./MediaPreviewModal";
import { MobilePocketView } from "./MobilePocketView";
import { PwaInstallModal } from "./PwaInstallModal";
import { SplashScreen } from "./SplashScreen";

interface DirectoryPickerHandle {
  name: string;
  getFileHandle: (
    name: string,
    opts?: { create?: boolean }
  ) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
}

interface LaunchFileHandleLike {
  getFile: () => Promise<File>;
}

interface LaunchParamsLike {
  files?: LaunchFileHandleLike[];
}

interface LaunchQueueLike {
  setConsumer: (cb: (launchParams: LaunchParamsLike) => void) => void;
}

export function DropBridgeApp() {
  const searchParams = useSearchParams();
  const engineRef = useRef<DropBridgeEngine | null>(null);
  const sharedHandledRef = useRef(false);
  const pendingShareRef = useRef<{ files: File[]; texts: string[] }>({ files: [], texts: [] });
  const dirHandleRef = useRef<DirectoryPickerHandle | null>(null);
  const loggedHistoryIdsRef = useRef<Set<string>>(new Set());

  const {
    isStandalone,
    canNativePrompt,
    platform,
    showGuideModal,
    openInstallModal,
    dismissInstallModal,
    triggerNativeInstall,
  } = usePwaInstall({ autoPromptDelayMs: 2200 });

  const [snapshot, setSnapshot] = useState<BridgeSnapshot>(() => {
    const engine = new DropBridgeEngine();
    engineRef.current = engine;
    return engine.getSnapshot();
  });

  const [lanIp, setLanIp] = useState<string | null>(null);
  const [originInfo, setOriginInfo] = useState<{
    protocol: string;
    hostname: string;
    port: string;
  }>({ protocol: "http:", hostname: "localhost", port: "3000" });
  const [isDragging, setIsDragging] = useState(false);
  const [trustedDevices, setTrustedDevices] = useState<TrustedDevice[]>([]);
  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);
  const [autoRejoin, setAutoRejoin] = useState(true);
  const [previewItem, setPreviewItem] = useState<FileTransferItem | null>(null);
  const [canUseFolderAutoSave, setCanUseFolderAutoSave] = useState(false);
  const [autoSaveFolderName, setAutoSaveFolderName] = useState<string | null>(null);
  const [autoSavedIds, setAutoSavedIds] = useState<Set<string>>(() => new Set());

  const joinParam = searchParams.get("join");
  const sharedParam = searchParams.get("shared");
  const sharedIntakeParam = searchParams.get("shared_intake");

  const flushPendingShares = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;

    if (pendingShareRef.current.files.length > 0) {
      const filesToSend = pendingShareRef.current.files.splice(
        0,
        pendingShareRef.current.files.length
      );
      engine.sendFiles(filesToSend);
    }

    const snap = engine.getSnapshot();
    const canSendText = snap.connectionState === "connected" || snap.hasBond;
    if (canSendText && pendingShareRef.current.texts.length > 0) {
      const remainingTexts: string[] = [];
      for (const txt of pendingShareRef.current.texts) {
        if (!engine.sendText(txt)) {
          remainingTexts.push(txt);
        }
      }
      pendingShareRef.current.texts = remainingTexts;
    }
  }, []);

  const ingestPendingShare = useCallback(async () => {
    const { files, texts } = await consumePendingShareIntake();
    if (files.length > 0) {
      pendingShareRef.current.files.push(...files);
    }
    if (texts.length > 0) {
      pendingShareRef.current.texts.push(...texts);
    }
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (url.searchParams.has("shared_intake")) {
        url.searchParams.delete("shared_intake");
        window.history.replaceState(null, "", `${url.pathname}${url.search}`);
      }
    }
    flushPendingShares();
  }, [flushPendingShares]);

  // Register PWA service worker, listen for SW share-intake messages & Desktop File Handlers (launchQueue)
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
      const onSwMessage = (ev: MessageEvent) => {
        if (ev.data?.type === "dropbridge-share-intake") {
          void ingestPendingShare();
        }
      };
      navigator.serviceWorker.addEventListener("message", onSwMessage);

      const lq = (window as unknown as { launchQueue?: LaunchQueueLike }).launchQueue;
      if (lq && typeof lq.setConsumer === "function") {
        lq.setConsumer(async (launchParams) => {
          if (!launchParams?.files || launchParams.files.length === 0) return;
          const resolved = await Promise.all(launchParams.files.map((h) => h.getFile()));
          const valid = resolved.filter(Boolean);
          if (valid.length > 0) {
            pendingShareRef.current.files.push(...valid);
            flushPendingShares();
          }
        });
      }

      setCanUseFolderAutoSave(
        typeof window !== "undefined" &&
          "showDirectoryPicker" in window &&
          window.isSecureContext
      );

      return () => {
        navigator.serviceWorker.removeEventListener("message", onSwMessage);
      };
    }

    const lq = (window as unknown as { launchQueue?: LaunchQueueLike }).launchQueue;
    if (lq && typeof lq.setConsumer === "function") {
      lq.setConsumer(async (launchParams) => {
        if (!launchParams?.files || launchParams.files.length === 0) return;
        const resolved = await Promise.all(launchParams.files.map((h) => h.getFile()));
        const valid = resolved.filter(Boolean);
        if (valid.length > 0) {
          pendingShareRef.current.files.push(...valid);
          flushPendingShares();
        }
      });
    }

    setCanUseFolderAutoSave(
      typeof window !== "undefined" &&
        "showDirectoryPicker" in window &&
        window.isSecureContext
    );
  }, [flushPendingShares, ingestPendingShare]);

  // Capture runtime origin, persistent history, trusted devices & LAN IP
  useEffect(() => {
    setOriginInfo({
      protocol: window.location.protocol,
      hostname: window.location.hostname,
      port: window.location.port,
    });
    setTrustedDevices(loadTrustedDevices());
    setAutoRejoin(getAutoRejoinEnabled());
    const initialHistory = loadTransferHistory();
    setHistoryEntries(initialHistory);
    for (const entry of initialHistory) {
      loggedHistoryIdsRef.current.add(entry.id);
    }

    fetch("/api/network-info")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.lanIp) {
          setLanIp(String(data.lanIp));
        }
      })
      .catch(() => {});
  }, []);

  // Auto-save incoming files directly to Desktop chosen folder if enabled
  const handleAutoSaveIncoming = useCallback(async (item: FileTransferItem) => {
    const dir = dirHandleRef.current;
    if (!dir || !item.blob) return;
    try {
      const safeName = item.name.replace(/[<>:"/\\|?*]/g, "_");
      const fileHandle = await dir.getFileHandle(safeName, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(item.blob);
      await writable.close();
      setAutoSavedIds((prev) => {
        const next = new Set(prev);
        next.add(item.id);
        return next;
      });
    } catch {
      // User revoked folder permission or file locked; manual Save button still works
    }
  }, []);

  // Start DropBridge engine (auto-rejoining remembered pair when enabled!)
  useEffect(() => {
    const engine = engineRef.current || new DropBridgeEngine();
    engineRef.current = engine;

    engine.onIncomingFileComplete(handleAutoSaveIncoming);

    const unsub = engine.subscribe((next) => {
      setSnapshot(next);
      if (next.connectionState === "connected") {
        setTrustedDevices(loadTrustedDevices());
      }

      // Persist every completed file and every sent/received text clip to History
      let updatedHistory: HistoryEntry[] | null = null;
      const peerLabel = next.remotePeer?.name || "Paired Device";
      for (const item of next.items) {
        if (loggedHistoryIdsRef.current.has(item.id)) continue;
        if (item.kind === "text" || (item.kind === "file" && item.status === "completed")) {
          loggedHistoryIdsRef.current.add(item.id);
          updatedHistory = appendTransferHistory(item, peerLabel, next.transportMode);
        }
      }
      if (updatedHistory) {
        setHistoryEntries(updatedHistory);
      }
    });

    let urlPairSecret: string | null = null;
    if (typeof window !== "undefined" && window.location.hash) {
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
      const rawK = hashParams.get("k");
      if (rawK && rawK.length >= 16) {
        urlPairSecret = rawK;
      }
      if (rawK) {
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}${window.location.search}`
        );
      }
    }

    engine.start(joinParam, urlPairSecret);

    return () => {
      engine.onIncomingFileComplete(null);
      unsub();
      engine.destroy();
    };
  }, [joinParam, handleAutoSaveIncoming]);

  // Consume OS Share Target intake (?shared_intake=1) and flush queued shares when connected/bonded
  useEffect(() => {
    void ingestPendingShare();
  }, [sharedIntakeParam, ingestPendingShare]);

  useEffect(() => {
    if (snapshot.connectionState === "connected" || snapshot.hasBond) {
      flushPendingShares();
    }
  }, [snapshot.connectionState, snapshot.hasBond, flushPendingShares]);

  // If opened from cold fallback Share Target (?shared=...), auto-send when connected or bonded
  useEffect(() => {
    if (
      sharedParam &&
      !sharedHandledRef.current &&
      (snapshot.connectionState === "connected" || snapshot.hasBond) &&
      engineRef.current
    ) {
      sharedHandledRef.current = true;
      engineRef.current.sendText(sharedParam);
    }
  }, [sharedParam, snapshot.connectionState, snapshot.hasBond]);

  // Global drag-and-drop + Ctrl+V paste anywhere on the window
  useEffect(() => {
    let dragCounter = 0;

    const onDragEnter = (e: DragEvent) => {
      e.preventDefault();
      dragCounter++;
      setIsDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
    };
    const onDragLeave = (e: DragEvent) => {
      e.preventDefault();
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) setIsDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragCounter = 0;
      setIsDragging(false);
      const files = e.dataTransfer?.files;
      if (files && files.length > 0 && engineRef.current) {
        engineRef.current.sendFiles(files);
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      const items = e.clipboardData?.items;
      if (!items || !engineRef.current) return;

      const pastedFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind === "file") {
          const f = it.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }

      if (pastedFiles.length > 0) {
        e.preventDefault();
        engineRef.current.sendFiles(pastedFiles);
        return;
      }

      const text = e.clipboardData?.getData("text/plain");
      if (text && text.trim() && engineRef.current.getSnapshot().connectionState === "connected") {
        e.preventDefault();
        engineRef.current.sendText(text);
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onPaste);

    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("paste", onPaste);
    };
  }, []);

  const isLocalhost =
    originInfo.hostname === "localhost" || originInfo.hostname === "127.0.0.1";

  const joinUrl = useMemo(() => {
    const host = isLocalhost && lanIp ? lanIp : originInfo.hostname;
    const portSuffix = originInfo.port ? `:${originInfo.port}` : "";
    const code = snapshot.displayCode || snapshot.roomCode;
    const query = code ? `?join=${encodeURIComponent(code)}` : "";
    const hash = code && snapshot.pairSecret ? `#k=${encodeURIComponent(snapshot.pairSecret)}` : "";
    return `${originInfo.protocol}//${host}${portSuffix}/bridge${query}${hash}`;
  }, [isLocalhost, lanIp, originInfo, snapshot.displayCode, snapshot.roomCode, snapshot.pairSecret]);

  const handleFilesSelected = (files: FileList | File[]) => {
    engineRef.current?.sendFiles(files);
  };

  const handleSendText = (text: string) => {
    engineRef.current?.sendText(text);
  };

  const handleJoinCode = (code: string) => {
    engineRef.current?.joinRoom(normalizeCode(code));
  };

  const handleRefreshCode = () => {
    engineRef.current?.createNewRoom();
  };

  const handleDisconnect = () => {
    engineRef.current?.disconnectBridge();
  };

  const handleCancelTransfer = (id: string) => {
    engineRef.current?.cancelTransfer(id);
  };

  const handleRemoveItem = (id: string) => {
    engineRef.current?.removeItem(id);
  };

  const handleClearFeed = () => {
    engineRef.current?.clearFeed();
  };

  const handleRenameDevice = (nextName: string) => {
    saveDeviceName(nextName);
    engineRef.current?.updateLocalDeviceName(nextName);
  };

  const handleToggleAutoRejoin = (next: boolean) => {
    setAutoRejoin(next);
    setAutoRejoinEnabled(next);
  };

  const handleReconnectTrusted = (device: TrustedDevice) => {
    engineRef.current?.reconnectTrustedRoom(device.roomCode);
  };

  const handleForgetTrusted = (deviceId: string) => {
    setTrustedDevices(forgetTrustedDevice(deviceId));
  };

  const handleRemoveHistoryEntry = (id: string) => {
    setHistoryEntries(removeHistoryEntry(id));
  };

  const handleClearHistory = () => {
    setHistoryEntries(clearTransferHistory());
  };

  const handlePickAutoSaveFolder = async () => {
    try {
      const picker = (
        window as unknown as {
          showDirectoryPicker?: (opts?: { mode?: string }) => Promise<DirectoryPickerHandle>;
        }
      ).showDirectoryPicker;
      if (!picker) return;
      const handle = await picker({ mode: "readwrite" });
      dirHandleRef.current = handle;
      setAutoSaveFolderName(handle.name);
    } catch {
      // user cancelled folder picker
    }
  };

  const handleDisableAutoSaveFolder = () => {
    dirHandleRef.current = null;
    setAutoSaveFolderName(null);
  };

  const canInstallPwa = !isStandalone;

  return (
    <>
      <SplashScreen />

      {/* Desktop Split-Screen Experience (lg+) */}
      <div className="hidden lg:block w-full">
        <DesktopSplitView
          snapshot={snapshot}
          joinUrl={joinUrl}
          lanIp={lanIp}
          isLocalhost={isLocalhost}
          isDragging={isDragging}
          trustedDevices={trustedDevices}
          historyEntries={historyEntries}
          autoRejoin={autoRejoin}
          canInstallPwa={canInstallPwa}
          canUseFolderAutoSave={canUseFolderAutoSave}
          autoSaveFolderName={autoSaveFolderName}
          autoSavedIds={autoSavedIds}
          onFilesSelected={handleFilesSelected}
          onSendText={handleSendText}
          onJoinCode={handleJoinCode}
          onRefreshCode={handleRefreshCode}
          onDisconnect={handleDisconnect}
          onCancelTransfer={handleCancelTransfer}
          onRemoveItem={handleRemoveItem}
          onClearFeed={handleClearFeed}
          onPreviewFile={setPreviewItem}
          onRenameDevice={handleRenameDevice}
          onToggleAutoRejoin={handleToggleAutoRejoin}
          onReconnectTrusted={handleReconnectTrusted}
          onForgetTrusted={handleForgetTrusted}
          onRemoveHistoryEntry={handleRemoveHistoryEntry}
          onClearHistory={handleClearHistory}
          onInstallPwa={openInstallModal}
          onPickAutoSaveFolder={handlePickAutoSaveFolder}
          onDisableAutoSaveFolder={handleDisableAutoSaveFolder}
        />
      </div>

      {/* Mobile Pocket Experience (< lg) */}
      <div className="block lg:hidden w-full">
        <MobilePocketView
          snapshot={snapshot}
          trustedDevices={trustedDevices}
          historyEntries={historyEntries}
          autoRejoin={autoRejoin}
          canInstallPwa={canInstallPwa}
          autoSavedIds={autoSavedIds}
          onFilesSelected={handleFilesSelected}
          onSendText={handleSendText}
          onJoinCode={handleJoinCode}
          onRefreshCode={handleRefreshCode}
          onDisconnect={handleDisconnect}
          onCancelTransfer={handleCancelTransfer}
          onRemoveItem={handleRemoveItem}
          onClearFeed={handleClearFeed}
          onPreviewFile={setPreviewItem}
          onRenameDevice={handleRenameDevice}
          onToggleAutoRejoin={handleToggleAutoRejoin}
          onReconnectTrusted={handleReconnectTrusted}
          onForgetTrusted={handleForgetTrusted}
          onRemoveHistoryEntry={handleRemoveHistoryEntry}
          onClearHistory={handleClearHistory}
          onInstallPwa={openInstallModal}
        />
      </div>

      {/* Full-Resolution Media Lightbox */}
      <MediaPreviewModal item={previewItem} onClose={() => setPreviewItem(null)} />

      {/* Pure Cross-Platform PWA Install Guide Modal */}
      <PwaInstallModal
        open={showGuideModal}
        platform={platform}
        canNativePrompt={canNativePrompt}
        onNativeInstall={triggerNativeInstall}
        onClose={dismissInstallModal}
      />
    </>
  );
}
