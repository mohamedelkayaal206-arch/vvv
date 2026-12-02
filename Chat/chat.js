// صفحة الشات: البوابة (لازم دخول + كود استرجاع) وبتشغّل الإعدادات والأصحاب والمحادثات
import { auth, db, persistenceReady, friendlyError, watchConnection, usernameFromEmail } from "./firebase.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  doc, getDoc, getDocs, collection, query, where, limit,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { startFriends, openFriendLater } from "./friends.js";
import { startDirectChats } from "./direct.js";
import { startSettings } from "./settings.js";
import { startPush, forgetThisDevice } from "./push.js";
import { enforcePasskeyGate, startPasskeySettings } from "./passkey.js";

const $ = (id) => document.getElementById(id);

// الإشعار ممكن يفتح شات صاحب معين: من رابط الإشعار، أو من الموقع اللي فاتح بالفعل (رسالة من الـ Service Worker)
const openFromLink = new URLSearchParams(location.search).get("open");
if (openFromLink) history.replaceState(null, "", location.pathname);
navigator.serviceWorker?.addEventListener("message", (e) => {
  if (e.data?.type === "open-chat") openFriendLater(String(e.data.username || ""));
});

await persistenceReady;
watchConnection($("offline"));

// ====== البوابة ======
function goToLogin() {
  location.replace("index.html");
}

async function signOutAndGoToLogin() {
  await signOut(auth).catch(() => {});
  goToLogin();
}

// اسم المستخدم من الإيميل. الدخول بالبصمة ملوش إيميل في التوكن، فبنجيبه من المستند اللي فيه الـ uid
async function usernameOf(user) {
  const fromEmail = usernameFromEmail(user.email);
  if (fromEmail) return fromEmail;
  const snap = await getDocs(query(collection(db, "users"), where("uid", "==", user.uid), limit(1)));
  return snap.empty ? null : snap.docs[0].id;
}

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    goToLogin();
    return;
  }

  try {
    const username = await usernameOf(user);
    const snap = username ? await getDoc(doc(db, "users", username)) : null;

    // لازم الحساب يكون مكتمل، وكود الاسترجاع يكون متعمل. غير كده نرجعه للدخول
    if (!snap?.exists() || snap.data().uid !== user.uid || !snap.data().recoverySetAt) {
      await signOutAndGoToLogin();
      return;
    }

    const data = snap.data();
    startSettings({
      uid: user.uid,
      username,
      displayName: data.displayName || username,
      photoURL: data.photoURL || null,
      avatarColor: data.avatarColor,
    });
    // المحادثات قبل الأصحاب: القايمة بتعتمد على بيانات المحادثات في أول رسم
    startDirectChats({ uid: user.uid, username });
    startFriends({ uid: user.uid, username });
    startPush({ uid: user.uid, username });
    startPasskeySettings();
    enforcePasskeyGate();
    if (openFromLink) openFriendLater(openFromLink);
  } catch (error) {
    $("page-error").textContent = friendlyError(error, "مش قادر أحمّل حسابك، حدّث الصفحة");
  }
});

$("logout").addEventListener("click", async () => {
  // قبل الخروج نشيل الجهاز ده من الإشعارات (عشان الجهاز لو اتقفل ميوصلوش إشعاراتك)
  await forgetThisDevice();
  await signOut(auth).catch(() => {});
  goToLogin();
});
