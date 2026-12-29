"use client";

import { useCallback, useState } from "react";
import { firebaseApp, firebasePublicConfig } from "@/lib/firebase";
import { callNotificationApi } from "@/lib/notification-api";
import { friendlyAppError } from "@/lib/app-errors.mjs";

const PUSH_DEVICE_STORAGE_KEY = "finai:push-device-id:v1";
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

function getDeviceId(): string {
  const existing = window.localStorage.getItem(PUSH_DEVICE_STORAGE_KEY);
  if (existing && DEVICE_ID_PATTERN.test(existing)) return existing;
  const next = typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "")
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  window.localStorage.setItem(PUSH_DEVICE_STORAGE_KEY, next);
  return next;
}

function existingDeviceId(): string | null {
  const value = window.localStorage.getItem(PUSH_DEVICE_STORAGE_KEY);
  return value && DEVICE_ID_PATTERN.test(value) ? value : null;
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

function friendlyPushError(reason: unknown): string {
  return friendlyAppError(reason, "This device could not be registered for push notifications. Check the notification configuration and retry.");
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
      // FCM token-subscribe-failed occurs before FinAI's API is called. The
      // shared error mapper gives project/API/VAPID-specific setup guidance.
      const token = await runtime.sdk.getToken(runtime.messaging, {
        vapidKey: runtime.vapidKey,
        serviceWorkerRegistration: runtime.serviceWorker,
      });
      if (!token) throw new Error("Firebase did not return a push registration token. Try again.");
      await callNotificationApi<{ registered: boolean }>("/api/notifications/devices", "POST", {
        token,
        deviceId: getDeviceId(),
        platform: "web",
        userAgent: navigator.userAgent.slice(0, 300),
      });
      setDeviceEnabled(true);
      return true;
    } catch (reason) {
      const message = friendlyPushError(reason);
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
      const deviceId = existingDeviceId();
      // Remove the server registration by stable browser ID. This remains
      // possible even when FCM token retrieval is currently broken.
      if (deviceId) {
        await callNotificationApi<{ unregistered: boolean }>("/api/notifications/devices", "DELETE", { deviceId });
      }
      if (firebaseApp && "serviceWorker" in navigator) {
        try {
          const sdk = await import("firebase/messaging");
          if (await sdk.isSupported()) await sdk.deleteToken(sdk.getMessaging(firebaseApp));
        } catch { /* Server registration is already removed; local token cleanup is best-effort. */ }
      }
      setDeviceEnabled(false);
      return true;
    } catch (reason) {
      const message = friendlyPushError(reason);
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
  if (typeof window === "undefined") return;
  const deviceId = existingDeviceId();
  if (!deviceId) return;
  try {
    await callNotificationApi("/api/notifications/devices", "DELETE", { deviceId });
  } catch (error) {
    // Sign-out must never be blocked by a notification cleanup failure.
    console.warn("Push device cleanup could not be completed before sign-out", friendlyPushError(error));
  }
  if (firebaseApp && "serviceWorker" in navigator) {
    try {
      const sdk = await import("firebase/messaging");
      if (await sdk.isSupported()) await sdk.deleteToken(sdk.getMessaging(firebaseApp));
    } catch { /* Best-effort local token cleanup. */ }
  }
}
