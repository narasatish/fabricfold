"use client";
/* Long-lived tab -> stale build detector (owner request, 2026-11: students
   and staff both tend to leave the PWA open all day rather than reopening
   it, and a tab that's been sitting open since BEFORE a deploy can hit a
   React #418 hydration crash the moment it tries a client-side navigation
   against server code that has moved on — seen repeatedly on /s/reports in
   long testing sessions, never on a freshly opened tab. This can't stop
   that mismatch from happening, but it gives the tab a way to notice its own
   build has gone stale and offer the one-click fix (reload) BEFORE the next
   navigation has a chance to crash.
   Deliberately generic, not React-error-specific: a version bump means the
   whole bundle (chunks, RSC payloads, Server Action ids) is out of date, not
   just one page, so the safe fix is always "reload", never a targeted patch. */
import { useEffect, useRef, useState } from "react";

const POLL_MS = 10 * 60_000; // 10 min — a deploy finding a stale tab within the hour is plenty

async function fetchBuildId(): Promise<string | null> {
  try {
    const r = await fetch("/api/build-id", { cache: "no-store" });
    if (!r.ok) return null;
    const j = await r.json();
    return typeof j.id === "string" ? j.id : null;
  } catch {
    return null; // offline / request failed — try again next poll, not an error state
  }
}

export function VersionWatcher() {
  const [stale, setStale] = useState(false);
  const mine = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      const current = await fetchBuildId();
      if (cancelled || !current) return;
      if (!mine.current) {
        // First successful read in THIS tab's lifetime is the baseline —
        // not "dev", which never counts as a real mismatch.
        mine.current = current;
        return;
      }
      if (current !== mine.current) setStale(true);
    };

    check();
    const interval = setInterval(check, POLL_MS);
    // A tab backgrounded for hours and then brought back is exactly the
    // "long-lived tab" case this exists for — check right away on return,
    // don't wait for the next scheduled poll.
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  if (!stale) return null;
  // position:absolute anchored to #app (position:relative, hard 100dvh), not
  // position:fixed against the raw viewport — the same reasoning as every
  // other overlay in this app (see .tabbar / .sheet-bg in globals.css):
  // #app is a centered 440px phone frame, and a viewport-fixed element would
  // span the full browser width on desktop, floating off the frame. Anchored
  // to the TOP, not the bottom, so it never fights the bottom tab bar
  // (.tabbar, z-index 30) for the same strip of screen.
  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        right: 0,
        top: 0,
        zIndex: 40,
        background: "var(--teal-dark)",
        color: "#fff",
        padding: "10px 16px",
        paddingTop: "calc(10px + env(safe-area-inset-top))",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        fontSize: 13.5,
        fontWeight: 600,
        boxShadow: "0 2px 12px rgba(0,0,0,.18)",
      }}
    >
      <span>A new version of FabricFold is ready.</span>
      <button
        onClick={() => window.location.reload()}
        style={{
          background: "#fff",
          color: "var(--teal-dark)",
          border: "none",
          borderRadius: 8,
          padding: "6px 14px",
          fontWeight: 700,
          fontSize: 13,
          cursor: "pointer",
        }}
      >
        Refresh
      </button>
    </div>
  );
}
