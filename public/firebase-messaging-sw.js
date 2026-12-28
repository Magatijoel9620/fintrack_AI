/* FinAI web-push service worker. Its dedicated /__finai-push__/ scope keeps
 * the Next-PWA service worker at /sw.js intact. Firebase config is public and
 * is passed as base64 query data by the signed-in client during registration.
 */
importScripts("https://www.gstatic.com/firebasejs/12.19.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/12.19.0/firebase-messaging-compat.js");

(function initializeFinAIMessagingWorker() {
  try {
    const params = new URLSearchParams(self.location.search);
    const encoded = params.get("config");
    if (!encoded) return;
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const config = JSON.parse(new TextDecoder().decode(bytes));
    if (!config || typeof config.apiKey !== "string" || typeof config.projectId !== "string") return;
    firebase.initializeApp(config);
    const messaging = firebase.messaging();
    messaging.onBackgroundMessage((payload) => {
      const data = payload.data || {};
      const title = String(payload.notification?.title || "FinAI business update").slice(0, 120);
      const body = String(payload.notification?.body || "You have a new business update. Sign in to review it.").slice(0, 240);
      return self.registration.showNotification(title, {
        body,
        icon: "/finai-192.png",
        badge: "/finai-192.png",
        tag: data.notificationId ? `finai-${data.notificationId}` : "finai-business-update",
        renotify: false,
        data: { url: "/dashboard" },
      });
    });
  } catch (error) {
    console.error("FinAI push worker initialization failed", error);
  }
})();

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = new URL("/dashboard", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if ("focus" in client) {
        await client.focus();
        if ("navigate" in client) await client.navigate(targetUrl);
        return;
      }
    }
    await self.clients.openWindow(targetUrl);
  })());
});
