"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useBranding } from "@/app/branding/BrandingProvider";

const DISMISSED_KEY = "pwa-install-dismissed";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/** App routes where the floating PWA install banner is allowed (mirrors proxy.ts APP_SUB_PATHS). */
const APP_PROMPT_PREFIXES = [
  "/digby",
  "/account",
  "/admin",
  "/agents",
  "/assistants",
  "/files",
  "/instances",
  "/management",
  "/notes",
  "/profile",
  "/projects",
  "/shared",
] as const;

/**
 * Suppress the floating bottom install banner everywhere outside the Digby web
 * app itself — auth pages, `/try` starter previews, `/help`, `/learn`, legal
 * pages, and all `(site)` marketing pages where it overlaps cards and sticky
 * ask bars.
 */
export function shouldSuppressPwaInstallPrompt(
  pathname: string | null | undefined,
  search?: string | null,
): boolean {
  if (!pathname) return false;
  const normalized = pathname.trim().toLowerCase();
  if (normalized === "/admin" || normalized.startsWith("/admin/")) return true;
  if (search) {
    const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
    if (params.has('chat') || params.has('chatId') || params.get('tab') === 'supervisor') return true;
  }
  if (normalized === "/") return true;
  return !APP_PROMPT_PREFIXES.some(
    (route) => normalized === route || normalized.startsWith(`${route}/`)
  );
}

/**
 * Keep the floating install toast above the bottom-pinned composer on nested
 * active-chat routes (`/digby/<id>`, `/crossmodel/<id>`), while docking near
 * the bottom edge on Home (`/`, `/digby`) and settings/directory pages
 * (`/account`, `/admin`, etc.) so it never floats mid-screen over prompt pills
 * or settings cards.
 */
export function pwaInstallPromptBottomOffset(pathname: string | null | undefined): string {
  const normalized = (pathname ?? "").trim().toLowerCase();
  if (normalized.startsWith("/digby/") || normalized.startsWith("/crossmodel/")) {
    return "calc(7.25rem + env(safe-area-inset-bottom, 0px))";
  }
  return "calc(1rem + env(safe-area-inset-bottom, 0px))";
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export function PWAInstallPrompt() {
  const branding = useBranding();
  const pathname = usePathname();
  const [visible, setVisible] = useState(false);
  const [liveSearch, setLiveSearch] = useState("");
  const [activeChatOpen, setActiveChatOpen] = useState(
    () => typeof document !== "undefined" && document.documentElement.dataset.activeChat === "true",
  );
  const deferredPrompt = useRef<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => {
      setLiveSearch(window.location.search);
      setActiveChatOpen(document.documentElement.dataset.activeChat === "true");
    };
    sync();
    window.addEventListener("popstate", sync);
    window.addEventListener("digby:active-chat-change", sync);
    const id = visible ? window.setInterval(sync, 500) : null;
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("digby:active-chat-change", sync);
      if (id !== null) window.clearInterval(id);
    };
  }, [pathname, visible]);

  useEffect(() => {
    // Never prompt inside the installed app itself.
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (isStandalone) return;

    // Don't show on iOS — iOS doesn't support beforeinstallprompt
    const ua = navigator.userAgent;
    if (/iPhone|iPad|iPod/i.test(ua)) return;

    // Check if dismissed within the last 30 days
    const dismissed = localStorage.getItem(DISMISSED_KEY);
    if (dismissed) {
      const dismissedAt = parseInt(dismissed, 10);
      if (Date.now() - dismissedAt < THIRTY_DAYS_MS) return;
    }

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      deferredPrompt.current = e as BeforeInstallPromptEvent;
      setVisible(true);
    };

    const handleAppInstalled = () => {
      setVisible(false);
      deferredPrompt.current = null;
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, []);

  const handleInstall = async () => {
    if (!deferredPrompt.current) return;
    await deferredPrompt.current.prompt();
    const { outcome } = await deferredPrompt.current.userChoice;
    // prompt() is single-use — the deferred event is spent either way, so
    // always hide and clear. Dismissing the NATIVE sheet counts as a
    // dismissal too (same snooze as our own ✕), otherwise the banner sits
    // there wired to a dead prompt.
    setVisible(false);
    deferredPrompt.current = null;
    if (outcome === "dismissed") {
      localStorage.setItem(DISMISSED_KEY, Date.now().toString());
    }
  };

  const handleDismiss = () => {
    setVisible(false);
    localStorage.setItem(DISMISSED_KEY, Date.now().toString());
  };

  const currentSearch = liveSearch || (typeof window !== "undefined" ? window.location.search : "");
  const isChatSurfaceMounted = activeChatOpen || (typeof document !== "undefined" && document.documentElement.dataset.activeChat === "true");
  if (!visible || isChatSurfaceMounted || shouldSuppressPwaInstallPrompt(pathname, currentSearch)) return null;

  return (
    <div
      role="dialog"
      data-pwa-install-prompt="true"
      aria-label={`Install ${branding.name}`}
      className="fixed left-1/2 sm:left-auto sm:right-4 z-(--z-rail) flex w-[calc(100%-1.5rem)] max-w-sm -translate-x-1/2 sm:translate-x-0 items-center gap-3 rounded-2xl border border-line/85 bg-card/92 backdrop-blur-md px-3.5 py-2.5 shadow-[0_8px_28px_rgba(0,0,0,0.09)] dark:shadow-[0_10px_32px_rgba(0,0,0,0.42)] ring-1 ring-inset ring-white/40 dark:ring-white/[0.04]"
      style={{ bottom: pwaInstallPromptBottomOffset(pathname) }}
    >
      <img
        src={branding.assets.icon192}
        alt=""
        width={28}
        height={28}
        className="shrink-0 rounded-lg ring-1 ring-line/60"
      />
      <p className="flex-1 text-[13px] font-medium leading-snug text-card-foreground">
        Install {branding.name} for the best experience
      </p>
      <button
        type="button"
        onClick={handleInstall}
        className="shrink-0 rounded-xl bg-brand px-3.5 min-h-9 py-1.5 text-xs font-semibold text-brand-foreground shadow-xs transition-all hover:bg-brand-hover active:scale-[0.97] active:bg-brand-hover touch-manipulation"
      >
        Install
      </button>
      <button
        type="button"
        onClick={handleDismiss}
        aria-label="Dismiss install prompt"
        className="shrink-0 inline-flex items-center justify-center size-7 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 rounded-md text-muted-foreground transition-colors hover:text-foreground touch-manipulation"
      >
        <span className="sr-only">Dismiss install prompt</span>
        ✕
      </button>
    </div>
  );
}
