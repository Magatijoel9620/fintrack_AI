"use client";

import { useCallback, useState } from "react";
import { firebaseApp, firebasePublicConfig } from "@/lib/firebase";
import { callTrustedTransaction } from "@/lib/trusted-transactions";

const PUSH_DEVICE_STORAGE_KEY = "finai:push-device-id:v1";

function getDeviceId(): string {
  const existing = window.localStorage.getItem(PUSH_DEVICE_STORAGE_KEY);
  if (existing && /^[A-Za-z0-9_-]{8,128}$/.test(existing)) return existing;
  const next = typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "")
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  window.localStorage.setItem(PUSH_DEVICE_STORAGE_KEY, next);
  return next;
}

function encodePublicConfig(): string {
  const encoded = new TextEncoder().encode(JSON.stringify(firebasePublicConfig));
  let binary = "";
  encoded.forEach((byte) => { binary += String.fromCharCode(byte); });
  return window.btoa(binary);
}

async function getMessagingRuntime() {
  if (!firebaseApp) throw new Error("Firebase is not configured for this workspace.");
  if (!window.isSecureContext) throw new Error("Push notifications require HTTPS or localhost.");
  if (!("Notification" in window) || !("serviceWorker" in navigator)) {
    throw new Error("This browser does not support web push notifications.");
  }
  const messagingSdk = await import("firebase/messaging");
  if (!(await messagingSdk.isSupported())) throw new Error("This browser does not support Firebase web messaging.");
  const vapidKey = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;
  if (!vapidKey) throw new Error("Add NEXT_PUBLIC_FIREBASE_VAPID_KEY from Firebase Console before enabling push notifications.");
  const config = encodePublicConfig();
  const serviceWorker = await navigator.serviceWorker.register(
    `/firebase-messaging-sw.js?config=${encodeURIComponent(config)}`,
    { scope: "/__finai-push__/", updateViaCache: "none" },
  );
  const messaging = messagingSdk.getMessaging(firebaseApp);
  return { messaging, serviceWorker, vapidKey, sdk: messagingSdk };
}

export function usePushNotifications() {
  const [working, setWorking] = useState(false);
  const [deviceEnabled, setDeviceEnabled] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const enableThisDevice = useCallback(async () => {
    setWorking(true);
    setError(null);
    try {
      const runtime = await getMessagingRuntime();
      const permission = Notification.permission === "granted"
        ? "granted"
        : await Notification.requestPermission();
      if (permission !== "granted") throw new Error(permission === "denied"
        ? "Browser notifications are blocked. Change this site's notification permission in your browser settings."
        : "Notification permission was not granted.");
      const token = await runtime.sdk.getToken(runtime.messaging, {
        vapidKey: runtime.vapidKey,
        serviceWorkerRegistration: runtime.serviceWorker,
      });
      if (!token) throw new Error("Firebase did not return a push registration token. Try again.");
      await callTrustedTransaction<{ registered: boolean }>("registerNotificationDevice", {
        token,
        deviceId: getDeviceId(),
        platform: "web",
        userAgent: navigator.userAgent.slice(0, 300),
      });
      setDeviceEnabled(true);
      return true;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "This device could not be registered for push notifications.";
      setError(message);
      throw new Error(message);
    } finally {
      setWorking(false);
    }
  }, []);

  const removeThisDevice = useCallback(async () => {
    setWorking(true);
    setError(null);
    try {
      const runtime = await getMessagingRuntime();
      const token = await runtime.sdk.getToken(runtime.messaging, {
        vapidKey: runtime.vapidKey,
        serviceWorkerRegistration: runtime.serviceWorker,
      });
      if (token) await callTrustedTransaction<{ unregistered: boolean }>("unregisterNotificationDevice", { token });
      await runtime.sdk.deleteToken(runtime.messaging);
      setDeviceEnabled(false);
      return true;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "This device could not be removed from push delivery.";
      setError(message);
      throw new Error(message);
    } finally {
      setWorking(false);
    }
  }, []);

  return { working, deviceEnabled, error, enableThisDevice, removeThisDevice };
}

/** Best-effort cleanup called before the user signs out. */
export async function unregisterPushDeviceBeforeSignOut(): Promise<void> {
  if (typeof window === "undefined" || !firebaseApp || !("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/__finai-push__/");
    if (!registration || !("Notification" in window) || Notification.permission !== "granted") return;
    const messagingSdk = await import("firebase/messaging");
    if (!(await messagingSdk.isSupported())) return;
    const messaging = messagingSdk.getMessaging(firebaseApp);
    const vapidKey = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;
    if (!vapidKey) return;
    const token = await messagingSdk.getToken(messaging, { vapidKey, serviceWorkerRegistration: registration });
    if (token) {
      await callTrustedTransaction("unregisterNotificationDevice", { token });
      await messagingSdk.deleteToken(messaging);
    }
  } catch (error) {
    // Do not block sign-out if push cleanup is unavailable. Push content is
    // intentionally generic and never includes transaction amounts/details.
    console.warn("Push device cleanup could not be completed before sign-out", error);
  }
}
