// Service Worker: بيخزّن ملفات الواجهة عشان الموقع يفتح كتطبيق ويقوم حتى لو النت قطع،
// وبيعرض الإشعارات لما توصل رسالة أو طلب صداقة والموقع مش ظاهر.
// بيانات الشات نفسها مش بتتخزن هنا، كلها في Firestore.

// ====== الإشعارات (FCM) ======
// الإعدادات دي لازم تفضل مطابقة لـ firebase.js (دي إعدادات عامة مش سرية).
// لو الاستيراد من جوجل فشل، الموقع نفسه يفضل شغال من الكاش، بس الإشعارات مش هتوصل.
try {
  importScripts(
    "https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js",
    "https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js"
  );
  firebase.initializeApp({
    apiKey: "AIzaSyAGEF5jpIr_frMzZPiXgeC42kkSzFVvUMs",
    projectId: "elkayal-chat",
    messagingSenderId: "396450086571",
    appId: "1:396450086571:web:1b3d94e7915f943a2b81ee",
  });
  firebase.messaging().onBackgroundMessage((payload) => showIfHidden(payload.data || {}));
} catch {
  // مفيش إشعارات، بس الموقع يفضل شغال
}

// الإشعار بيظهر بس لو الموقع مش ظاهر قدام المستخدم. لو ظاهر، الصفحة نفسها بتعرض الحركة
async function showIfHidden(data) {
  const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  if (list.some((c) => c.visibilityState === "visible")) return;
  return self.registration.showNotification(data.title || "الكيال شات", {
    body: data.body || "",
    tag: data.tag || "elkayal",
    renotify: true,
    icon: "/icons/icon-192.png",
    data: { url: data.url || "/chat.html", username: data.username || "" },
  });
}

const CACHE = "elkayal-shell-v6";

// الملفات اللي بتتحمّل أول ما الـ SW يتسطب
const SHELL = [
  "/",
  "/index.html",
  "/chat.html",
  "/styles.css",
  "/firebase.js",
  "/chat.js",
  "/friends.js",
  "/direct.js",
  "/push.js",
  "/voice.js",
  "/passkey.js",
  "/settings.js",
  "/manifest.json",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
  "/assets/logo.jpg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

// نمسح الكاشات القديمة بتاعة الموقع، ونمسك الصفحات المفتوحة فوراً
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("elkayal-") && key !== CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // بنتدخل بس في الـ GET من نفس الدومين، ومن غير طلبات الـ API
  if (req.method !== "GET") return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  // الشبكة الأول عشان الكود يبقى أحدث نسخة، ولو النت وقع نرجع للكاش
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches
            .open(CACHE)
            .then((cache) => cache.put(req, copy))
            .catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          const shell = await caches.match("/index.html");
          if (shell) return shell;
        }
        return Response.error();
      })
  );
});

// لما المستخدم يضغط الإشعار: لو الموقع مفتوح بنركّز عليه ونفتح شات صاحبه، وإلا بنفتح الموقع
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url = "/chat.html", username = "" } = event.notification.data || {};
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (list) => {
      const chat = list.find((c) => new URL(c.url).pathname === "/chat.html");
      if (chat) {
        await chat.focus();
        if (username) chat.postMessage({ type: "open-chat", username });
        return;
      }
      return self.clients.openWindow(url);
    })
  );
});
