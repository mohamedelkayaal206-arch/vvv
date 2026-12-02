// الدخول بالبصمة (Passkeys / WebAuthn): تسجيل البصمة للجهاز، والدخول بيها، وإدارة البصمات،
// وقفل الشات لحد ما الحساب يفعّل بصمة (لو الجهاز بيدعمها).
// التحقق من البصمة بيحصل على السيرفر (api/passkey/*). الكود هنا بيحوّل البايتات لنص وبالعكس.
import { auth, api, AppError, friendlyError, setBusy } from "./firebase.js";
import { signInWithCustomToken } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

const TIMEOUT_MS = 60000;
const $ = (id) => document.getElementById(id);

// ====== تحويل البايتات ======
export function b64uToBuf(text) {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export function bufToB64u(buffer) {
  let binary = "";
  for (const b of new Uint8Array(buffer)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// بنحوّل رد المتصفح لشكل نبعته للسيرفر (كل البايتات بقت نص base64url)
function serialize(cred) {
  const r = cred.response;
  const response = {};
  for (const key of ["clientDataJSON", "attestationObject", "authenticatorData", "signature", "userHandle"]) {
    if (r[key]) response[key] = bufToB64u(r[key]);
  }
  return { id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type, response };
}

// ====== أدوات ======
// الجهاز بيدعم بصمة (أو قفل الجهاز) بالشكل اللي محتاجينه؟
export async function passkeySupported() {
  try {
    if (!window.PublicKeyCredential || !navigator.credentials) return false;
    return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

function passkeyError(error) {
  if (error instanceof AppError) return error;
  switch (error?.name) {
    case "NotAllowedError":
      return new AppError("البصمة اتلغت أو خلص وقتها، جرب تاني");
    case "InvalidStateError":
      return new AppError("البصمة دي متسجلة على الجهاز ده قبل كده");
    case "NotSupportedError":
    case "SecurityError":
      return new AppError("الجهاز ده مش بيدعم الدخول بالبصمة");
    default:
      return new AppError(`مقدرتش أستخدم البصمة (${error?.name || "خطأ"}: ${error?.message || "من غير تفاصيل"})`);
  }
}

async function freshToken() {
  const user = auth.currentUser;
  if (!user) throw new AppError("سجّل دخول الأول");
  return user.getIdToken();
}

// ====== التسجيل ======
// بيسجّل بصمة للجهاز ده لحساب الدخول الحالي
export async function registerPasskey() {
  const token = await freshToken();
  const opts = await api("/api/passkey/register/options", { method: "POST", token, body: {} });

  let cred;
  try {
    cred = await navigator.credentials.create({
      publicKey: {
        challenge: b64uToBuf(opts.challenge),
        rp: { id: opts.rpId, name: "الكيال شات" },
        user: { id: b64uToBuf(opts.userId), name: opts.username, displayName: opts.username },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        authenticatorSelection: {
          authenticatorAttachment: "platform",
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required",
        },
        attestation: "none",
        excludeCredentials: opts.excludeCredentials.map((id) => ({ type: "public-key", id: b64uToBuf(id) })),
        timeout: TIMEOUT_MS,
      },
    });
  } catch (error) {
    throw passkeyError(error);
  }
  if (!cred) throw new AppError("البصمة ما اتسجلتش، جرب تاني");

  await api("/api/passkey/register/verify", { method: "POST", token, body: { credential: serialize(cred) } });
}

// ====== الدخول ======
// السيرفر بيتحقق من البصمة ويرجّع توكن، وبعدين بنسجل الدخول بيه (من غير ما نكتب اسم المستخدم)
export async function loginWithPasskey() {
  const opts = await api("/api/passkey/login/options", { method: "POST", body: {} });

  let assertion;
  try {
    assertion = await navigator.credentials.get({
      publicKey: {
        challenge: b64uToBuf(opts.challenge),
        rpId: opts.rpId,
        userVerification: "required",
        timeout: TIMEOUT_MS,
      },
    });
  } catch (error) {
    throw passkeyError(error);
  }
  if (!assertion) throw new AppError("البصمة ما اتقرأتش، جرب تاني");

  const { token } = await api("/api/passkey/login/verify", {
    method: "POST",
    body: { challengeId: opts.challengeId, credential: serialize(assertion) },
  });
  await signInWithCustomToken(auth, token);
}

// ====== الإدارة ======
export async function listPasskeys() {
  const token = await freshToken();
  const { passkeys } = await api("/api/passkey/list", { method: "POST", token, body: {} });
  return passkeys;
}

export async function removePasskey(id) {
  const token = await freshToken();
  await api("/api/passkey/remove", { method: "POST", token, body: { id } });
}

// ====== القفل: الحساب لازم يفعّل بصمة قبل ما يكمل (لو الجهاز بيدعمها) ======
let gateWired = false;
function wireGate() {
  if (gateWired) return;
  gateWired = true;
  const button = $("gate-enable");
  button.addEventListener("click", async () => {
    $("gate-error").textContent = "";
    setBusy(button, true);
    try {
      await registerPasskey();
      $("passkey-gate").classList.add("hidden");
    } catch (error) {
      $("gate-error").textContent = friendlyError(error, "مقدرتش أفعّل البصمة، جرب تاني");
    } finally {
      setBusy(button, false);
    }
  });
  // الخروج بيستخدم نفس زرار الخروج اللي فوق (عشان يشيل الجهاز من الإشعارات الأول)
  $("gate-logout").addEventListener("click", () => $("logout").click());
}

// بعد الدخول: لو مفيش بصمة للحساب والجهاز بيدعمها، بنقفل الشات لحد ما يتسجل
export async function enforcePasskeyGate() {
  let passkeys;
  try {
    passkeys = await listPasskeys();
  } catch {
    return; // السيرفر مش متاح دلوقتي: مانقفلش الشات بسببه
  }
  if (passkeys.length > 0 || !(await passkeySupported())) return;

  wireGate();
  $("passkey-gate").classList.remove("hidden");
  $("gate-enable").focus();
}

// ====== قسم "الدخول بالبصمة" في إعدادات الحساب ======
let settingsWired = false;

const setSettingsError = (msg) => {
  $("passkey-error").textContent = msg;
};

function fmtDate(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleDateString("ar-EG", { day: "numeric", month: "short", year: "numeric" });
}

function passkeyItem(pk) {
  const li = document.createElement("li");
  li.className = "passkey-item";

  const info = document.createElement("span");
  info.textContent = `اتضافت ${fmtDate(pk.createdAt)} · آخر استخدام: ${pk.lastUsedAt ? fmtDate(pk.lastUsedAt) : "لسه"}`;

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "link";
  remove.textContent = "امسح";
  remove.addEventListener("click", async () => {
    setSettingsError("");
    setBusy(remove, true);
    try {
      await removePasskey(pk.id);
      await renderPasskeys();
    } catch (error) {
      setSettingsError(friendlyError(error, "مقدرتش أمسح البصمة، جرب تاني"));
      setBusy(remove, false);
    }
  });

  li.append(info, remove);
  return li;
}

async function renderPasskeys() {
  setSettingsError("");
  const supported = await passkeySupported();
  $("passkey-add").classList.toggle("hidden", !supported);

  let passkeys;
  try {
    passkeys = await listPasskeys();
  } catch (error) {
    $("passkey-status").textContent = "";
    $("passkey-list").replaceChildren();
    setSettingsError(friendlyError(error, "مش قادر أجيب البصمات، جرب تاني"));
    return;
  }

  if (!supported) {
    $("passkey-status").textContent = "الجهاز ده مش بيدعم الدخول بالبصمة.";
  } else if (passkeys.length === 0) {
    $("passkey-status").textContent = "مفيش بصمة متسجلة لحسابك لسه.";
  } else {
    $("passkey-status").textContent = `عندك ${passkeys.length} بصمة متسجلة. تقدر تدخل بيها من صفحة الدخول.`;
  }
  $("passkey-list").replaceChildren(...passkeys.map(passkeyItem));
}

export function startPasskeySettings() {
  if (settingsWired) return;
  settingsWired = true;

  const add = $("passkey-add");
  add.addEventListener("click", async () => {
    setSettingsError("");
    setBusy(add, true);
    try {
      await registerPasskey();
      await renderPasskeys();
    } catch (error) {
      setSettingsError(friendlyError(error, "مقدرتش أضيف البصمة، جرب تاني"));
    } finally {
      setBusy(add, false);
    }
  });

  // أول ما الإعدادات تتفتح بنحدّث القايمة
  $("open-settings").addEventListener("click", () => renderPasskeys());
}
