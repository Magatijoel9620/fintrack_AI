"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { collection, getCountFromServer, getDocs, limit, onSnapshot, orderBy, query, serverTimestamp, updateDoc, writeBatch, doc, where, startAfter, type QueryDocumentSnapshot, type DocumentData } from "firebase/firestore";
import { db, firebaseApp } from "@/lib/firebase";
import { useAuth } from "@/context/auth-context";
import { callNotificationApi } from "@/lib/notification-api";

export type NotificationSeverity = "info" | "success" | "warning" | "critical";
export type FinAINotification = {
  id: string;
  businessId: string;
  type: string;
  severity: NotificationSeverity;
  title: string;
  message: string;
  createdAt: unknown;
  isRead: boolean;
  readAt?: unknown;
  actionView?: string;
  entityType?: string;
  entityId?: string;
  delivery?: {
    email?: { status: string; attempts?: number; sentAt?: unknown; deliveredAt?: unknown; lastError?: string; lastProviderEvent?: string };
    push?: { status: string; attempts?: number; sentAt?: unknown; lastError?: string };
    updatedAt?: unknown;
  };
};

type RefreshResult = { ok: true; job: "business-alert-refresh"; createdCount: number; message: string; checkedAt: string };

export function useNotifications() {
  const { user } = useAuth();
  const uid = user?.uid ?? "";
  const [notifications, setNotifications] = useState<FinAINotification[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const lastDocumentRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);
  const hasLoadedOlderRef = useRef(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshInFlightRef = useRef(false);

  // Receive FCM messages while the app tab is in the foreground. Background
  // messages are handled by the dedicated service worker. The preference is
  // watched live so opting out immediately removes this listener.
  useEffect(() => {
    if (!db || !firebaseApp || !uid || typeof window === "undefined") return;
    let active = true;
    let pushEnabled = false;
    let loadingListener = false;
    let unsubscribeMessages: (() => void) | null = null;
    const unsubscribePreferences = onSnapshot(doc(db, "users", uid), (snapshot) => {
      const preferences = snapshot.data()?.businessPreferences?.notificationPreferences;
      pushEnabled = preferences?.deliveryPushEnabled === true;
      if (!pushEnabled || !("Notification" in window) || Notification.permission !== "granted") {
        unsubscribeMessages?.();
        unsubscribeMessages = null;
        return;
      }
      if (unsubscribeMessages || loadingListener) return;
      loadingListener = true;
      void import("firebase/messaging").then(async (messagingSdk) => {
        if (!active || !pushEnabled || !(await messagingSdk.isSupported())) return;
        const messaging = messagingSdk.getMessaging(firebaseApp);
        unsubscribeMessages = messagingSdk.onMessage(messaging, (payload) => {
          if (!active || !pushEnabled || Notification.permission !== "granted") return;
          const notificationId = String(payload.data?.notificationId ?? "");
          const notification = new Notification("FinAI business update", {
            body: "A new business alert is ready. Open FinAI to review it.",
            icon: "/finai-192.png",
            tag: notificationId ? `finai-${notificationId}` : "finai-business-update",
          });
          notification.onclick = () => {
            window.focus();
            window.location.assign("/dashboard?view=notifications");
            notification.close();
          };
        });
      }).catch((reason) => {
        console.warn("Foreground push notifications could not be initialized", reason);
      }).finally(() => { loadingListener = false; });
    }, (reason) => {
      console.warn("Push delivery preferences could not be watched", reason);
    });
    return () => {
      active = false;
      unsubscribePreferences();
      unsubscribeMessages?.();
    };
  }, [uid]);

  useEffect(() => {
    if (!db || !uid) {
      setNotifications([]);
      setHasMore(false);
      setLoadingMore(false);
      lastDocumentRef.current = null;
      hasLoadedOlderRef.current = false;
      setUnreadCount(0);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setNotifications([]);
    setHasMore(false);
    setLoadingMore(false);
    setUnreadCount(0);
    setError(null);
    lastDocumentRef.current = null;
    hasLoadedOlderRef.current = false;
    const notificationsQuery = query(
      collection(db, "businesses", uid, "notifications"),
      orderBy("createdAt", "desc"),
      limit(100),
    );
    let active = true;
    const unsubscribe = onSnapshot(notificationsQuery, (snapshot) => {
      const latest = snapshot.docs.map((item) => ({
        ...(item.data() as Omit<FinAINotification, "id">),
        id: item.id,
        isRead: item.data().isRead === true,
      }));
      if (!hasLoadedOlderRef.current) {
        lastDocumentRef.current = snapshot.docs.at(-1) ?? null;
        setHasMore(snapshot.size === 100);
      }
      setNotifications((current) => {
        const latestIds = new Set(latest.map((item) => item.id));
        const older = current.filter((item) => !latestIds.has(item.id));
        const combined = [...latest, ...older];
        const seen = new Set<string>();
        return combined.filter((item) => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        }).sort((left, right) => {
          const leftDate = left.createdAt && typeof left.createdAt === "object" && "toDate" in left.createdAt && typeof (left.createdAt as { toDate?: unknown }).toDate === "function"
            ? (left.createdAt as { toDate: () => Date }).toDate().getTime()
            : new Date(left.createdAt as string | number).getTime();
          const rightDate = right.createdAt && typeof right.createdAt === "object" && "toDate" in right.createdAt && typeof (right.createdAt as { toDate?: unknown }).toDate === "function"
            ? (right.createdAt as { toDate: () => Date }).toDate().getTime()
            : new Date(right.createdAt as string | number).getTime();
          return (Number.isFinite(rightDate) ? rightDate : 0) - (Number.isFinite(leftDate) ? leftDate : 0);
        });
      });
      // Count every unread notification without downloading the full history.
      // This keeps the header badge accurate even when older unread items fall
      // outside the latest-100 notification timeline.
      const unreadQuery = query(
        collection(db!, "businesses", uid, "notifications"),
        where("isRead", "==", false),
      );
      void getCountFromServer(unreadQuery).then((result) => {
        if (active) setUnreadCount(result.data().count);
      }).catch((reason) => {
        console.warn("Unread notification count could not be refreshed", reason);
        if (active) setUnreadCount(snapshot.docs.filter((item) => item.data().isRead !== true).length);
      });
      setError(null);
      setLoading(false);
    }, (reason) => {
      console.error("Notification history could not be loaded", reason);
      setError(reason.code === "permission-denied"
        ? "Your account cannot read this business notification history. Verify workspace ownership and deployed Firestore rules."
        : "Notification history could not be loaded. Check your connection and retry.");
      setLoading(false);
    });
    return () => { active = false; unsubscribe(); };
  }, [uid]);

  const visibleNotifications = useMemo(() => notifications, [notifications]);

  const loadMore = useCallback(async () => {
    const cursor = lastDocumentRef.current;
    if (!db || !uid || !cursor || !hasMore || loadingMore) return 0;
    setLoadingMore(true);
    try {
      const olderQuery = query(
        collection(db, "businesses", uid, "notifications"),
        orderBy("createdAt", "desc"),
        startAfter(cursor),
        limit(100),
      );
      const snapshot = await getDocs(olderQuery);
      const older = snapshot.docs.map((item) => ({
        ...(item.data() as Omit<FinAINotification, "id">),
        id: item.id,
        isRead: item.data().isRead === true,
      }));
      if (snapshot.docs.length) {
        lastDocumentRef.current = snapshot.docs[snapshot.docs.length - 1];
        hasLoadedOlderRef.current = true;
        setNotifications((current) => {
          const known = new Set(current.map((item) => item.id));
          return [...current, ...older.filter((item) => !known.has(item.id))];
        });
      }
      setHasMore(snapshot.size === 100);
      return snapshot.size;
    } finally {
      setLoadingMore(false);
    }
  }, [hasMore, loadingMore, uid]);

  const refreshUnreadCount = useCallback(async () => {
    if (!db || !uid) {
      setUnreadCount(0);
      return 0;
    }
    const unreadQuery = query(
      collection(db, "businesses", uid, "notifications"),
      where("isRead", "==", false),
    );
    try {
      const result = await getCountFromServer(unreadQuery);
      const count = result.data().count;
      setUnreadCount(count);
      return count;
    } catch (reason) {
      console.warn("Unread notification count could not be refreshed", reason);
      return null;
    }
  }, [uid]);

  const markRead = useCallback(async (notificationId: string, read = true) => {
    if (!db || !uid || !notificationId) throw new Error("Notification workspace is unavailable.");
    await updateDoc(doc(db, "businesses", uid, "notifications", notificationId), {
      isRead: read,
      readAt: read ? serverTimestamp() : null,
    });
    setNotifications((current) => current.map((item) => item.id === notificationId
      ? { ...item, isRead: read, readAt: read ? new Date() : null }
      : item));
    await refreshUnreadCount();
  }, [refreshUnreadCount, uid]);

  const markAllRead = useCallback(async () => {
    if (!db || !uid) throw new Error("Notification workspace is unavailable.");
    let updated = 0;
    const updatedIds = new Set<string>();
    // Firestore batches are limited to 500 writes. Page through all unread
    // documents, not just the latest 100 shown in the notification timeline.
    while (true) {
      const unreadQuery = query(
        collection(db, "businesses", uid, "notifications"),
        where("isRead", "==", false),
        limit(450),
      );
      const snapshot = await getDocs(unreadQuery);
      if (snapshot.empty) break;
      const batch = writeBatch(db);
      snapshot.docs.forEach((item) => {
        updatedIds.add(item.id);
        batch.update(item.ref, {
          isRead: true,
          readAt: serverTimestamp(),
        });
      });
      await batch.commit();
      updated += snapshot.size;
      if (snapshot.size < 450) break;
    }
    setNotifications((current) => current.map((item) => updatedIds.has(item.id)
      ? { ...item, isRead: true, readAt: new Date() }
      : item));
    await refreshUnreadCount();
    return updated;
  }, [refreshUnreadCount, uid]);

  const refreshAlerts = useCallback(async () => {
    if (!uid) throw new Error("Sign in to refresh business alerts.");
    if (refreshInFlightRef.current) throw new Error("A business alert refresh is already in progress.");
    refreshInFlightRef.current = true;
    setRefreshing(true);
    try {
      return await callNotificationApi<RefreshResult>("/api/notifications/refresh-alerts", "POST", {});
    } finally {
      refreshInFlightRef.current = false;
      setRefreshing(false);
    }
  }, [uid]);

  const retryDelivery = useCallback(async (notificationId: string) => {
    if (!uid || !notificationId) throw new Error("Notification workspace is unavailable.");
    return await callNotificationApi<{ ok: true; emailStatus: string; pushStatus: string }>(
      "/api/notifications/retry",
      "POST",
      { notificationId },
    );
  }, [uid]);

  return { notifications: visibleNotifications, hasMore, loadingMore, loadMore, unreadCount, loading, error, refreshing, markRead, markAllRead, refreshAlerts, retryDelivery };
}
