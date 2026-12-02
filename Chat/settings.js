// إعدادات الحساب: الاسم وصورة البروفايل، واسم المستخدم والرقم للعرض بس، وكود الاسترجاع
import { auth, db, api, friendlyError, setBusy, avatarNode, AppError } from "./firebase.js";
import {
  reauthenticateWithCredential, EmailAuthProvider,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { doc, updateDoc } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const $ = (id) => document.getElementById(id);
const MAX_NAME = 30;
const PHOTO_SIZE = 256; // الصورة بتتقص مربعة وتتصغر لـ 256 بكسل
const MAX_PHOTO_CHARS = 180000; // القواعد بتقبل 200 ألف حرف

let profile = null; // { uid, username, displayName, photoURL, avatarColor } (الرقم بيتجاب من السيرفر في loadPhone)
let pendingPhoto; // undefined = مفيش تغيير، null = شيل الصورة، string = صورة جديدة
let started = false;

export function startSettings(info) {
  if (started) return;
  started = true;
  profile = info;
  wire();
}

function wire() {
  $("open-settings").addEventListener("click", openModal);
  $("close-settings").addEventListener("click", closeModal);
  $("display-name").addEventListener("input", updateSaveState);
  $("photo-input").addEventListener("change", onPickPhoto);
  $("remove-photo").addEventListener("click", () => {
    pendingPhoto = null;
    drawPreview();
    updateSaveState();
  });
  $("save-profile").addEventListener("click", saveProfile);

  $("reveal-form").addEventListener("submit", (e) => {
    e.preventDefault();
    withPassword($("show-code"), async (token) => {
      const { code } = await api("/api/recovery-code?show=1", { token });
      showCode(code);
    });
  });
  $("new-code").addEventListener("click", () => {
    if (!confirm("الكود الحالي هيتلغي، والكود الجديد هو اللي هيشتغل. تكمل؟")) return;
    withPassword($("new-code"), async (token) => {
      const { code } = await api("/api/recovery-code", { method: "POST", token });
      showCode(code);
    });
  });
}

// ====== النافذة ======
function openModal() {
  pendingPhoto = undefined;
  $("set-username").value = profile.username;
  $("display-name").value = profile.displayName;
  drawPreview();
  setMsg("", true);
  updateSaveState();
  loadPhone();
  $("account-modal").classList.remove("hidden");
}

// الرقم مش في بيانات المستخدم اللي المتصفح بيقراها. بنجيبه من السيرفر (بتوكن المستخدم نفسه)
async function loadPhone() {
  $("set-phone").value = "";
  try {
    const token = await auth.currentUser.getIdToken();
    const { phone } = await api("/api/me/phone", { token });
    $("set-phone").value = phone || "";
  } catch {
    $("set-phone").value = "";
  }
}

function closeModal() {
  $("account-modal").classList.add("hidden");
  $("code-area").classList.add("hidden");
  $("acc-code").textContent = "";
  $("reveal-password").value = "";
  $("account-error").textContent = "";
}

// الصورة اللي معروضة: الجديدة لو اتغيرت، وإلا الحالية
function drawPreview() {
  const photo = pendingPhoto === undefined ? profile.photoURL : pendingPhoto;
  $("profile-preview").replaceChildren(avatarNode(profile.displayName, profile.avatarColor, photo, "big"));
}

function isDirty() {
  return pendingPhoto !== undefined || $("display-name").value.trim() !== profile.displayName;
}

function updateSaveState() {
  $("save-profile").disabled = !isDirty();
}

function setMsg(text, ok) {
  const el = $("profile-msg");
  el.textContent = text;
  el.className = ok ? "success" : "error";
}

// ====== الصورة ======
async function onPickPhoto(e) {
  const file = e.target.files?.[0];
  e.target.value = ""; // عشان نقدر نختار نفس الصورة تاني
  if (!file) return;

  try {
    pendingPhoto = await fileToAvatar(file);
    drawPreview();
    setMsg("", true);
    updateSaveState();
  } catch (error) {
    setMsg(friendlyError(error), false);
  }
}

// بنقص الصورة مربعة، ونصغرها، ونضغطها JPEG لحد ما تبقى جوه الحد
async function fileToAvatar(file) {
  if (!file.type.startsWith("image/")) throw new AppError("اختار صورة بس");
  if (file.size > 15 * 1024 * 1024) throw new AppError("الصورة كبيرة أوي، اختار صورة أصغر");

  const img = await loadImage(file);
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  const sx = (img.naturalWidth - side) / 2;
  const sy = (img.naturalHeight - side) / 2;

  const canvas = document.createElement("canvas");
  canvas.width = PHOTO_SIZE;
  canvas.height = PHOTO_SIZE;
  const ctx = canvas.getContext("2d");
  // الصورة الشفافة (PNG) كانت بتطلع سودا لما تتحول لـ JPEG، فبنملّي الخلفية أبيض الأول
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, PHOTO_SIZE, PHOTO_SIZE);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, PHOTO_SIZE, PHOTO_SIZE);

  let quality = 0.85;
  let url = canvas.toDataURL("image/jpeg", quality);
  while (url.length > MAX_PHOTO_CHARS && quality > 0.4) {
    quality -= 0.1;
    url = canvas.toDataURL("image/jpeg", quality);
  }
  if (url.length > MAX_PHOTO_CHARS) throw new AppError("الصورة دي مش بتتضغط كفاية، جرب صورة تانية");
  return url;
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new AppError("مش قادر أقرا الصورة دي، جرب صورة تانية"));
    };
    img.src = url;
  });
}

// ====== الحفظ ======
async function saveProfile() {
  const name = $("display-name").value.trim();
  if (name.length < 1 || name.length > MAX_NAME) {
    setMsg(`الاسم لازم يكون من 1 لـ ${MAX_NAME} حرف`, false);
    return;
  }

  // اسم المستخدم والرقم مش بيدخلوا في التحديث أصلاً
  const update = { displayName: name };
  if (pendingPhoto !== undefined) update.photoURL = pendingPhoto;

  const btn = $("save-profile");
  setBusy(btn, true);
  try {
    await updateDoc(doc(db, "users", profile.username), update);
    profile.displayName = name;
    if (pendingPhoto !== undefined) profile.photoURL = pendingPhoto;
    pendingPhoto = undefined;
    setMsg("اتحفظت التغييرات ✓", true);
  } catch (error) {
    setMsg(friendlyError(error), false);
  } finally {
    setBusy(btn, false);
    updateSaveState();
  }
}

// ====== كود الاسترجاع ======
// السيرفر بيقبل كود الاسترجاع بس لو الدخول بالباسورد حصل من أقل من 5 دقايق.
// فبنعيد تأكيد كلمة السر عشان نجيب توكن جديد
async function freshToken(password) {
  const user = auth.currentUser;
  if (!user || !user.email) throw new AppError("سجّل دخول تاني");
  await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
  return user.getIdToken(true);
}

function passwordError(error) {
  if (error instanceof AppError) return error.message;
  if (error?.code === "auth/invalid-credential" || error?.code === "auth/wrong-password") {
    return "كلمة السر غلط";
  }
  return friendlyError(error);
}

async function withPassword(btn, action) {
  const err = $("account-error");
  err.textContent = "";

  const password = $("reveal-password").value;
  if (!password) {
    err.textContent = "اكتب كلمة السر الأول";
    return;
  }

  setBusy(btn, true);
  try {
    const token = await freshToken(password);
    await action(token);
    $("reveal-password").value = "";
  } catch (error) {
    err.textContent = passwordError(error);
  } finally {
    setBusy(btn, false);
  }
}

function showCode(code) {
  $("acc-code").textContent = code;
  $("code-area").classList.remove("hidden");
}
