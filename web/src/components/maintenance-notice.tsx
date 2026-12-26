"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { api } from "@/components/api";
import type { MaintenanceState } from "@/server/maintenance";
import { useAccount } from "@/components/account-context";
import { Alert } from "@/components/ui/alert";

const subscribeNone = () => () => {};

export function MaintenanceNotice() {
  const { user, maintenance } = useAccount();
  const admin = !!user.isAdmin;
  // The end time is shown in the reader's time zone, so it is only formatted after mount.
  const mounted = useSyncExternalStore(subscribeNone, () => true, () => false);
  const [state, setState] = useState<MaintenanceState>(
    maintenance ?? {
      enabled: false,
      active: false,
      message: "",
      startsAt: null,
      endsAt: null,
      updatedAt: null,
    },
  );
  useEffect(() => {
    let live = true;
    const refresh = async () => {
      try {
        const { maintenance: latest } = await api<{ maintenance: MaintenanceState }>("/api/maintenance");
        if (live) setState(latest);
      } catch {
        // Keep the last known state when this background refresh fails.
      }
    };
    // A hidden tab does not poll; coming back to it refreshes through the focus listener.
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 30_000);
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);
  if (!state.active) return null;
  return (
    <aside aria-label="Maintenance notice" className="mb-6">
      <Alert
        tone="warning"
        role="status"
        title={<>Maintenance · {admin ? "administrator access remains available" : "Egg is temporarily read-only"}</>}
      >
        <p className="break-words">
          {state.message || "We are maintaining this Egg instance. You can continue viewing your projects."}
        </p>
        <p>GitHub events pause. A push shows as a failed deployment: redeploy it after the window. Redeliver other events.</p>
        <p className="text-muted-foreground">
          {state.endsAt && mounted ? `Scheduled to end ${new Date(state.endsAt).toLocaleString()}. ` : ""}
          {admin ? (
            <Link href="/admin" className="link underline">
              Manage this window
            </Link>
          ) : (
            "New changes and deployments are paused. You can still cancel deployments, sign out, and recover cleanup."
          )}
        </p>
      </Alert>
    </aside>
  );
}
