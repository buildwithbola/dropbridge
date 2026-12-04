"use client";

import { useCallback, useEffect, useState } from "react";

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export type PwaPlatform =
  | "ios"
  | "macos-safari"
  | "android"
  | "chromium-desktop"
  | "other";

export interface UsePwaInstallOptions {
  autoPromptDelayMs?: number;
}

const INSTALL_DISMISSED_KEY = "dropbridge-install-dismissed-v1";

let deferredPromptGlobal: BeforeInstallPromptEvent | null = null;
let listenersBound = false;
const promptSubscribers = new Set<() => void>();

function notifySubscribers() {
  for (const cb of promptSubscribers) cb();
}

function bindGlobalListeners() {
  if (listenersBound || typeof window === "undefined") return;
  listenersBound = true;

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  window.addEventListener("beforeinstallprompt", (e: Event) => {
    e.preventDefault();
    deferredPromptGlobal = e as BeforeInstallPromptEvent;
    notifySubscribers();
  });

  window.addEventListener("appinstalled", () => {
    deferredPromptGlobal = null;
    notifySubscribers();
  });
}

function detectPwaPlatform(): PwaPlatform {
  if (typeof navigator === "undefined") return "chromium-desktop";
  const ua = navigator.userAgent || "";
  const isIPad =
    /iPad/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (/iPhone|iPod/i.test(ua) || isIPad) return "ios";
  if (/Android/i.test(ua)) return "android";
  const isMac = /Macintosh|Mac OS X/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR/i.test(ua);
  if (isMac && isSafari) return "macos-safari";
  if (/Chrome|Chromium|Edg/i.test(ua)) return "chromium-desktop";
  return "other";
}

function checkIsStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    nav.standalone === true
  );
}

function wasDismissedThisSession(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return sessionStorage.getItem(INSTALL_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function usePwaInstall(options?: UsePwaInstallOptions) {
  const autoPromptDelayMs = options?.autoPromptDelayMs;
  const [canNativePrompt, setCanNativePrompt] = useState(false);
  const [isStandalone, setIsStandalone] = useState(false);
  const [platform, setPlatform] = useState<PwaPlatform>("chromium-desktop");
  const [showGuideModal, setShowGuideModal] = useState(false);

  useEffect(() => {
    bindGlobalListeners();
    setCanNativePrompt(Boolean(deferredPromptGlobal));
    setIsStandalone(checkIsStandalone());
    setPlatform(detectPwaPlatform());

    const sub = () => {
      setCanNativePrompt(Boolean(deferredPromptGlobal));
      const standalone = checkIsStandalone();
      setIsStandalone(standalone);
      if (standalone) {
        setShowGuideModal(false);
      }
    };
    promptSubscribers.add(sub);

    const media = window.matchMedia("(display-mode: standalone)");
    const onMediaChange = () => setIsStandalone(checkIsStandalone());
    media.addEventListener?.("change", onMediaChange);

    let autoTimer: ReturnType<typeof setTimeout> | null = null;
    if (
      typeof autoPromptDelayMs === "number" &&
      autoPromptDelayMs >= 0 &&
      !checkIsStandalone() &&
      !wasDismissedThisSession()
    ) {
      autoTimer = setTimeout(() => {
        if (!checkIsStandalone() && !wasDismissedThisSession()) {
          setShowGuideModal(true);
        }
      }, autoPromptDelayMs);
    }

    return () => {
      promptSubscribers.delete(sub);
      media.removeEventListener?.("change", onMediaChange);
      if (autoTimer) clearTimeout(autoTimer);
    };
  }, [autoPromptDelayMs]);

  const openInstallModal = useCallback(() => {
    setShowGuideModal(true);
  }, []);

  const dismissInstallModal = useCallback(() => {
    try {
      sessionStorage.setItem(INSTALL_DISMISSED_KEY, "1");
    } catch {
      // ignore storage errors
    }
    setShowGuideModal(false);
  }, []);

  const triggerNativeInstall = useCallback(async (): Promise<boolean> => {
    if (!deferredPromptGlobal) return false;
    try {
      await deferredPromptGlobal.prompt();
      const res = await deferredPromptGlobal.userChoice.catch(() => ({
        outcome: "dismissed" as const,
      }));
      if (res.outcome === "accepted") {
        deferredPromptGlobal = null;
        setCanNativePrompt(false);
        setIsStandalone(true);
        setShowGuideModal(false);
        return true;
      }
    } catch {
      // fallback to manual instructions visible in modal
    }
    return false;
  }, []);

  const triggerInstall = useCallback(() => {
    setShowGuideModal(true);
  }, []);

  return {
    isStandalone,
    canNativePrompt,
    platform,
    showGuideModal,
    setShowGuideModal,
    openInstallModal,
    dismissInstallModal,
    triggerNativeInstall,
    triggerInstall,
  };
}
