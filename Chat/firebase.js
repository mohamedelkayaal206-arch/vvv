// إعدادات Firebase والأدوات المشتركة بين كل الصفحات
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  setPersistence,
  browserSessionPersistence,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// إعدادات عامة. مفيش فيها أي مفتاح سري
export const firebaseConfig = {
  apiKey: "AIzaSyAGEF5jpIr_frMzZPiXgeC42kkSzFVvUMs",
  authDomain: "elkayal-chat.firebaseapp.com",
  projectId: "elkayal-chat",
  storageBucket: "elkayal-chat.firebasestorage.app",
  messagingSenderId: "396450086571",
  appId: "1:396450086571:web:1b3d94e7915f943a2b81ee",
  measurementId: "G-TDEM0GT976",
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

// الجلسة بتتقفل مع التبويب. لازم تستنى الـ promise دي قبل أي عملية دخول
// لو المتصفح رفض الإعداد ده، بنكمّل بالافتراضي بدل ما الصفحة كلها تقف
export const persistenceReady = setPersistence(auth, browserSessionPersistence).catch(() => {});

// مفتاح الإشعارات (Web Push): Firebase Console → Project settings → Cloud Messaging → Web Push certificates
// بتعمل Generate key pair وتنسخ المفتاح (Key pair) وتحطه هنا. ده مفتاح عام مش سري
export const VAPID_KEY = "PASTE_WEB_PUSH_KEY_HERE";

// ====== ثوابت ======
export const EMAIL_DOMAIN = "chat.elkayal.app";
export const PHONE_RE = /^01[0125]\d{8}$/; // أرقام مصر: 010 / 011 / 012 / 015
export const USERNAME_HINT =
  "اسم المستخدم لازم يكون من 3 لـ 20 حرف إنجليزي صغير أو أرقام أو _ أو . (من غير نقطة في الأول أو الآخر)";
const USERNAME_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;
const AVATAR_COLORS = ["#8b5cf6", "#d946ef", "#ec4899", "#f43f5e", "#a855f7", "#38bdf8", "#f97316"];

// ====== أدوات الإدخال ======
export const normalizeUsername = (raw = "") => String(raw).trim().toLowerCase();

export const isValidUsername = (u) => u.length >= 3 && u.length <= 20 && USERNAME_RE.test(u);

// اسم المستخدم بيتحول لإيميل داخلي، والمستخدم ما يشوفوش
export const emailFor = (username) => `${username}@${EMAIL_DOMAIN}`;

export function usernameFromEmail(email = "") {
  const suffix = `@${EMAIL_DOMAIN}`;
  return email && email.endsWith(suffix) ? email.slice(0, -suffix.length) : null;
}

export function colorFor(username) {
  const sum = [...username].reduce((s, ch) => s + ch.charCodeAt(0), 0);
  return AVATAR_COLORS[sum % AVATAR_COLORS.length];
}

// يحول الأرقام العربي/الفارسي، و+20 أو 0020، ويشيل المسافات
export function normalizePhone(raw = "") {
  let s = String(raw)
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\s\-()]/g, "");
  if (s.startsWith("+20")) s = "0" + s.slice(3);
  else if (s.startsWith("0020")) s = "0" + s.slice(4);
  return s;
}

// ====== الأخطاء ======
// خطأ بنرميه بأنفسنا ورسالته بالعربي جاهزة للعرض
export class AppError extends Error {}

const AUTH_MESSAGES = {
  "auth/invalid-credential": "اسم المستخدم أو كلمة السر غلط",
  "auth/user-not-found": "اسم المستخدم أو كلمة السر غلط",
  "auth/wrong-password": "اسم المستخدم أو كلمة السر غلط",
  "auth/email-already-in-use": "اسم المستخدم ده مستخدم بالفعل، جرب اسم تاني",
  "auth/weak-password": "كلمة السر لازم تكون 6 حروف على الأقل",
  "auth/too-many-requests": "محاولات كتير، استنى شوية وجرب تاني",
  "auth/network-request-failed": "مفيش اتصال بالإنترنت، جرب تاني",
  "auth/requires-recent-login": "سجّل دخول تاني عشان تكمل",
};

export function friendlyError(err, fallback = "حصلت مشكلة، جرب تاني") {
  if (err instanceof AppError) return err.message;
  if (navigator.onLine === false) return "مفيش اتصال بالإنترنت، جرب تاني";
  if (AUTH_MESSAGES[err?.code]) return AUTH_MESSAGES[err.code];
  // الخطأ مش متعرف: بنعرض سببه الحقيقي عشان نعرف نصلحه
  const reason = [err?.code, err?.message].filter(Boolean).join(": ");
  return reason ? `${fallback} (${reason.slice(0, 200)})` : fallback;
}

// ====== طلبات السيرفر (api/) ======
export async function api(path, { method = "GET", body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;

  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new AppError("مفيش اتصال بالإنترنت، جرب تاني");
  }

  // بنقرا الرد كنص الأول، عشان لو الرد مش JSON (صفحة خطأ من Vercel مثلاً) نعرف السبب بدل رسالة عامة
  const text = await res.text().catch(() => "");
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = null;
  }
  if (data === null || typeof data !== "object") {
    const hint = res.status === 404 ? " (ملفات الـ API مش متنشرة على الموقع ده)" : "";
    throw new AppError(`السيرفر رجع رد مش متوقع (${res.status}) من ${path}${hint}`);
  }
  if (!res.ok) throw new AppError(data.error || `السيرفر رجع خطأ ${res.status} من ${path}`);
  return data;
}

// بنطلب من السيرفر يبعت إشعار لصاحبنا. بنكمّل من غير ما نستنى، والخطأ مش بيوقف حاجة
export function notifyFriend(to, kind) {
  const user = auth.currentUser;
  if (!user || !to) return;
  user
    .getIdToken()
    .then((token) =>
      fetch("/api/notify", {
        method: "POST",
        // keepalive: الطلب بيكمّل حتى لو الصفحة اتقفلت بعد ما بعتّ الرسالة
        keepalive: true,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to, kind }),
      })
    )
    .catch(() => {});
}

// ====== واجهة ======
export function setBusy(btn, busy) {
  if (!btn.dataset.label) btn.dataset.label = btn.textContent;
  btn.disabled = busy;
  btn.textContent = busy ? "استنى شوية..." : btn.dataset.label;
}

// بانر "مفيش نت" فوق الصفحة
export function watchConnection(banner) {
  const update = () => banner.classList.toggle("hidden", navigator.onLine);
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  update();
}

// صورة البروفايل. لو مفيش صورة بنعرض أول حرف على لون ثابت
export function avatarNode(name, color, photoURL, extraClass = "") {
  const el = document.createElement(photoURL ? "img" : "span");
  el.className = `avatar ${extraClass}`.trim();
  if (photoURL) {
    el.src = photoURL;
    el.alt = name;
  } else {
    el.style.background = color || colorFor(name);
    el.textContent = (name || "?").charAt(0).toUpperCase();
  }
  return el;
}

// ====== تسجيل الـ Service Worker (عشان التطبيق يتنزل على الموبايل) ======
if ("serviceWorker" in navigator) {
  const register = () => navigator.serviceWorker.register("/sw.js").catch(() => {});
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register);
}
