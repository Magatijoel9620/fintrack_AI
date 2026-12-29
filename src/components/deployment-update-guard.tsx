"use client";

import { useEffect, useState } from "react";

type DeploymentUpdateGuardProps = {
  deploymentVersion: string;
};

type DeploymentVersionResponse = {
  deploymentVersion?: unknown;
};

const VERSION_CHECK_INTERVAL_MS = 5 * 60_000;

function hasFocusedEditor(): boolean {
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement)) return false;

  return (
    activeElement.isContentEditable ||
    activeElement.matches(
      "input:not([type='hidden']):not([type='button']):not([type='submit']):not([type='reset']):not([type='checkbox']):not([type='radio']), textarea, select, [contenteditable='true']",
    )
  );
}

export default function DeploymentUpdateGuard({
  deploymentVersion,
}: DeploymentUpdateGuardProps) {
  const [updatePending, setUpdatePending] = useState(false);

  useEffect(() => {
    if (!deploymentVersion) return;

    let disposed = false;
    let checkingVersion = false;
    let reloadScheduled = false;
    let reloadTimer: number | undefined;
    let registration: ServiceWorkerRegistration | undefined;
    const hadControllerAtMount = Boolean(navigator.serviceWorker?.controller);
    let controllerWasSeen = hadControllerAtMount;

    const requestSafeReload = () => {
      if (disposed || reloadScheduled) return;

      // Avoid discarding a value while the user is actively editing a form.
      // The visible reload action remains available until the user is ready.
      if (hasFocusedEditor()) {
        setUpdatePending(true);
        return;
      }

      reloadScheduled = true;
      reloadTimer = window.setTimeout(() => {
        if (!disposed) window.location.reload();
      }, 450);
    };

    const checkDeploymentVersion = async () => {
      if (disposed || checkingVersion || document.visibilityState === "hidden") return;
      checkingVersion = true;

      try {
        const response = await fetch("/api/deployment-version", {
          method: "GET",
          cache: "no-store",
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        });

        if (!response.ok) return;
        const payload = (await response.json()) as DeploymentVersionResponse;
        const serverVersion =
          typeof payload.deploymentVersion === "string"
            ? payload.deploymentVersion.trim()
            : "";

        if (!serverVersion || serverVersion === deploymentVersion) return;

        const guardKey = `finai:deployment-reload:${deploymentVersion}`;
        try {
          if (sessionStorage.getItem(guardKey) === serverVersion) {
            setUpdatePending(true);
            return;
          }
          sessionStorage.setItem(guardKey, serverVersion);
        } catch {
          // Storage can be disabled; the network-only route and bounded reload
          // timer still provide recovery without blocking the app.
        }

        requestSafeReload();
      } catch {
        // Temporary network/API failures must not cause a reload loop.
      } finally {
        checkingVersion = false;
      }
    };

    const updateServiceWorker = async () => {
      if (!("serviceWorker" in navigator)) return;
      try {
        const currentRegistration =
          registration ?? (await navigator.serviceWorker.getRegistration("/"));
        if (!currentRegistration) return;
        registration = currentRegistration;
        await currentRegistration.update();
      } catch {
        // The browser will retry service-worker updates on a later visit.
      }
    };

    const onControllerChange = () => {
      if (!navigator.serviceWorker.controller) return;
      if (!controllerWasSeen) {
        // First-ever control of a tab is not an update and should not reload it.
        controllerWasSeen = true;
        return;
      }
      requestSafeReload();
    };

    const onUpdateFound = () => {
      const installingWorker = registration?.installing;
      if (!installingWorker) return;

      const onStateChange = () => {
        if (installingWorker.state !== "activated") return;

        if (hadControllerAtMount && navigator.serviceWorker.controller) {
          requestSafeReload();
        }
        installingWorker.removeEventListener("statechange", onStateChange);
      };

      installingWorker.addEventListener("statechange", onStateChange);
    };

    const onWake = () => {
      if (document.visibilityState === "hidden") return;
      void checkDeploymentVersion();
      void updateServiceWorker();
    };

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
      void navigator.serviceWorker.ready
        .then((currentRegistration) => {
          if (disposed) return;
          registration = currentRegistration;
          currentRegistration.addEventListener("updatefound", onUpdateFound);
          return currentRegistration.update();
        })
        .catch(() => undefined);
    }

    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    const interval = window.setInterval(() => {
      void updateServiceWorker();
      void checkDeploymentVersion();
    }, VERSION_CHECK_INTERVAL_MS);

    void checkDeploymentVersion();

    return () => {
      disposed = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
      if (reloadTimer !== undefined) window.clearTimeout(reloadTimer);
      if (registration) registration.removeEventListener("updatefound", onUpdateFound);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      }
    };
  }, [deploymentVersion]);

  if (!updatePending) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-3 top-3 z-[10000] mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-200 bg-white p-3 text-sm text-slate-900 shadow-xl dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
    >
      <span>
        FinAI has been updated. Reload to continue with the latest version.
      </span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="rounded-lg bg-primary px-3 py-2 font-semibold text-primary-foreground"
      >
        Reload now
      </button>
    </div>
  );
}
