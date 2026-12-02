// الإشعارات على الموبايل (Web Push عن طريق Firebase Cloud Messaging).
// الجهاز بيسجّل مفتاحه في pushTokens/{uid}، والسيرفر بيبعت عليه لما صاحبك يبعتلك حاجة.
import { app, db, VAPID_KEY, friendlyError, AppError } from "./firebase.js";
import { getMessaging, getToken, isSupported } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging.js";
import {
  doc, setDoc, updateDoc, arrayUnion, arrayRemove, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const $ = (id) => document.getElementById(id);
let me = null; // { uid, username }
let messagingReady = null;

const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);

const supportedNow = () =>
  "serviceWorker" in navigator && "Notification" in window && "PushManager" in window;

// آيفون بيدعم الإشعارات بس لو الموقع متضاف للشاشة الرئيسية
const isIosInBrowser = () =>
  /iphone|ipad|ipod/i.test(navigator.userAgent) &&
  !(window.matchMedia("(display-mode: standalone)").matches || navigator.standalone);

function messaging() {
  if (!messagingReady) {
    messagingReady = isSupported()
      .then((ok) => (ok ? getMessaging(app) : null))
      .catch(() => null);
  }
  return messagingReady;
}

// مفتاح الجهاز. مبيفتحش نافذة إذن، فبيشتغل بس لو الإذن اتوافق عليه قبل كده
async function deviceToken() {
  const m = await messaging();
  if (!m) throw new AppError("المتصفح ده مش بيدعم الإشعارات");
  if (!VAPID_KEY || VAPID_KEY.startsWith("PASTE")) {
    throw new AppError("مفتاح الإشعارات لسه متظبطش في firebase.js");
  }
  // لو الـ Service Worker لسه مش جاهز، منستناش للأبد (الزرار مش هيفضل مقفول)
  const reg = await withTimeout(navigator.serviceWorker.ready, 10000);
  if (!reg) throw new AppError("الإشعارات مش جاهزة دلوقتي، جرب تاني بعد شوية");
  const token = await getToken(m, { vapidKey: VAPID_KEY, serviceWorkerRegistration: reg });
  if (!token) throw new AppError("مقدرتش أجيب مفتاح الإشعارات، جرب تاني");
  return token;
}

async function saveToken() {
  const token = await deviceToken();
  await setDoc(
    doc(db, "pushTokens", me.uid),
    { tokens: arrayUnion(token), updatedAt: serverTimestamp() },
    { merge: true }
  );
}

function setOn() {
  const btn = $("enable-push");
  btn.disabled = true;
  btn.setAttribute("aria-pressed", "true");
  btn.title = "الإشعارات شغالة على الجهاز ده";
}

function showMsg(text) {
  $("friends-error").textContent = text;
}

async function onEnableClick() {
  if (!supportedNow()) {
    showMsg(
      isIosInBrowser()
        ? "على الآيفون: اضغط Share ← إضافة إلى الشاشة الرئيسية، وافتح الموقع من الأيقونة، وبعدين فعّل الإشعارات"
        : "المتصفح ده مش بيدعم الإشعارات"
    );
    return;
  }
  if (Notification.permission === "denied") {
    showMsg("الإشعارات متقفلة للموقع ده. فعّلها من إعدادات المتصفح وبعدين جرب تاني");
    return;
  }

  const btn = $("enable-push");
  btn.disabled = true;
  try {
    if (Notification.permission !== "granted") {
      const answer = await Notification.requestPermission();
      if (answer !== "granted") throw new AppError("لازم توافق على الإشعارات عشان توصلك");
    }
    await saveToken();
    showMsg("");
    setOn();
  } catch (error) {
    btn.disabled = false;
    showMsg(friendlyError(error, "مقدرتش أفعّل الإشعارات، جرب تاني"));
  }
}

// بنبدأ مع الصفحة: زرار التفعيل، ولو الإذن موجود قبل كده بنحدّث المفتاح بهدوء (المفتاح ممكن يتغير)
let wired = false; // زرار التفعيل بيتوصل مرة واحدة بس، حتى لو الصفحة ناديت startPush تاني

export function startPush(info) {
  me = info;
  const btn = $("enable-push");
  if (!btn) return;
  if (!wired) {
    wired = true;
    btn.addEventListener("click", onEnableClick);
  }
  if (supportedNow() && Notification.permission === "granted") {
    saveToken().then(setOn).catch(() => {});
  }
}

// قبل الخروج: بنشيل مفتاح الجهاز ده من حسابنا، عشان إشعاراتك متوصلش على جهاز اتقفل.
// مبترميش خطأ أبداً، والخروج بيكمل حتى لو فشلت
export async function forgetThisDevice() {
  if (!me || !supportedNow() || Notification.permission !== "granted") return;
  await withTimeout(
    (async () => {
      const token = await deviceToken();
      await updateDoc(doc(db, "pushTokens", me.uid), {
        tokens: arrayRemove(token),
        updatedAt: serverTimestamp(),
      });
    })().catch(() => {}),
    3000
  );
}
