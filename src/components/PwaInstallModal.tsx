"use client";

import React, { useEffect } from "react";
import { Check, Download, Laptop, PlusSquare, Share, Smartphone, X } from "lucide-react";
import type { PwaPlatform } from "@/lib/usePwaInstall";
import { DropBridgeLogo } from "./DropBridgeLogo";

interface PwaInstallModalProps {
  open: boolean;
  platform: PwaPlatform;
  canNativePrompt?: boolean;
  onNativeInstall?: () => Promise<boolean> | void;
  onClose: () => void;
}

export function PwaInstallModal({
  open,
  platform,
  canNativePrompt = false,
  onNativeInstall,
  onClose,
}: PwaInstallModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const isIos = platform === "ios";
  const isMacSafari = platform === "macos-safari";
  const isAndroid = platform === "android";

  const title = isIos
    ? "Add DropBridge to iPhone / iPad"
    : isMacSafari
    ? "Add DropBridge to your Mac Dock"
    : isAndroid
    ? "Install DropBridge on Android"
    : "Install DropBridge App";

  const steps = isIos
    ? [
        {
          num: "01",
          text: "Tap the Share button in Safari's toolbar.",
          icon: Share,
        },
        {
          num: "02",
          text: 'Scroll down and tap "Add to Home Screen".',
          icon: PlusSquare,
        },
        {
          num: "03",
          text: "Tap Add. DropBridge opens full-screen straight into your Bridge.",
          icon: Smartphone,
        },
      ]
    : isMacSafari
    ? [
        {
          num: "01",
          text: "In Safari's top menu bar, click File.",
          icon: Laptop,
        },
        {
          num: "02",
          text: 'Select "Add to Dock..." and confirm DropBridge.',
          icon: PlusSquare,
        },
        {
          num: "03",
          text: "Open DropBridge directly from your Dock or Spotlight anytime.",
          icon: Check,
        },
      ]
    : isAndroid
    ? [
        {
          num: "01",
          text: "Tap Chrome's 3-dot menu in the top-right corner.",
          icon: Smartphone,
        },
        {
          num: "02",
          text: 'Tap "Add to Home screen", then tap "Install" to add DropBridge to your phone.',
          icon: PlusSquare,
        },
        {
          num: "03",
          text: "Share photos, videos, PDFs, or links to DropBridge straight from your Share menu.",
          icon: Check,
        },
      ]
    : [
        {
          num: "01",
          text: "Click the Install icon on the right side of your Chrome or Edge address bar.",
          icon: Laptop,
        },
        {
          num: "02",
          text: 'Or open Browser Menu (⋮), choose "Save and share", then click "Install DropBridge...".',
          icon: PlusSquare,
        },
        {
          num: "03",
          text: "DropBridge appears in your PC Share menu and Right-click > Open with menu.",
          icon: Check,
        },
      ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
      className="fixed inset-0 z-[90] flex items-center justify-center bg-[#061321]/75 p-4 backdrop-blur-md db-fade-up"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[90dvh] w-full max-w-md overflow-y-auto db-scroll rounded-3xl border border-[var(--db-border-strong)] bg-[var(--db-card)] text-[var(--db-ink)] shadow-2xl"
      >
        {/* Sapphire Modal Header */}
        <div className="db-sapphire-grid flex items-center justify-between gap-3 px-6 py-4 text-white">
          <DropBridgeLogo variant="dark-bg" size="sm" />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close install guide"
            className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/15 bg-white/10 text-white hover:bg-white/20 transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5 sm:p-6 space-y-5">
          <div>
            <span className="inline-flex items-center rounded-md bg-[#FF5A36]/12 px-2 py-0.5 font-mono-code text-[11px] font-semibold text-[#FF5A36]">
              INSTALL APP
            </span>
            <h2 className="mt-2 font-display text-xl font-extrabold tracking-tight">
              {title}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[var(--db-muted)]">
              Add DropBridge to your device so you can launch it in one tap on Windows, macOS,
              Linux, Android, or iPhone.
            </p>
          </div>

          <div className="space-y-3">
            {steps.map((s) => {
              const Icon = s.icon;
              return (
                <div
                  key={s.num}
                  className="flex items-start gap-3 rounded-2xl border border-[var(--db-border)] bg-[var(--db-surface)] p-3.5"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#10375C] text-white">
                    <Icon className="h-4 w-4 text-[#FF8D73]" />
                  </span>
                  <div className="min-w-0">
                    <span className="font-mono-code text-[10px] font-bold text-[#FF5A36]">
                      STEP {s.num}
                    </span>
                    <p className="text-xs leading-relaxed text-[var(--db-ink)] font-medium">
                      {s.text}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-col sm:flex-row-reverse gap-2.5 pt-1">
            {canNativePrompt && onNativeInstall ? (
              <button
                type="button"
                onClick={() => void onNativeInstall()}
                className="db-btn-coral inline-flex h-11 w-full shrink-0 sm:w-auto sm:flex-1 items-center justify-center gap-2 rounded-xl px-4 text-xs font-bold cursor-pointer"
              >
                <Download className="h-4 w-4" />
                <span>Install DropBridge Now</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="db-btn-coral inline-flex h-11 w-full shrink-0 sm:w-auto sm:flex-1 items-center justify-center rounded-xl px-4 text-xs font-bold cursor-pointer"
              >
                Got it
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-11 w-full shrink-0 sm:w-auto items-center justify-center rounded-xl border border-[var(--db-border-strong)] bg-[var(--db-surface)] px-4 text-xs font-semibold text-[var(--db-muted)] hover:text-[var(--db-ink)] transition-colors cursor-pointer"
            >
              Maybe later
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
