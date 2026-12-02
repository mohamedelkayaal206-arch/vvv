// سيرفر Vercel (Serverless). كل الطلبات بتمر من هنا:
//   POST /api/recovery-code          → كود استرجاع جديد (لازم دخول بالباسورد من 5 دقايق)
//   GET  /api/recovery-code?show=1   → عرض الكود الحالي (نفس الشرط)
//   POST /api/reset-password         → نسيت كلمة السر: رقم + كود + كلمة سر جديدة
//   POST /api/passkey/register/{options,verify} → تسجيل بصمة للجهاز ده (دخول حديث بس)
//   POST /api/passkey/login/{options,verify}    → دخول بالبصمة، وبيرجّع توكن للـ Firebase
//   POST /api/passkey/{list,remove}             → البصمات بتاعة الحساب
//   GET  /api/me/phone                          → رقم تليفوني (للإعدادات بس، من phones)
//   GET  /api/search-user?q=...                 → البحث عن مستخدم (اسم أو رقم)، من غير ما يرجع الرقم
//   POST /api/notify                            → إشعار لصاحب (بعد التحقق من الصداقة)
// المفتاح السري بيتقري من متغير البيئة FIREBASE_SERVICE_ACCOUNT بس، ومينفعش يتكتب هنا.
import admin from "firebase-admin";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { verifyRegistration, verifyAssertion, newChallenge, b64uEncode } from "../lib/webauthn.js";

const scryptAsync = promisify(crypto.scrypt);
const { FieldValue, Timestamp } = admin.firestore;

const PROJECT_ID = "elkayal-chat";
const EMAIL_DOMAIN = "chat.elkayal.app";
const PHONE_RE = /^01[0125]\d{8}$/;
const USERNAME_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;
// من غير الحروف المتشابهة: I و L و O و 0 و 1
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 10;
const MAX_FAILED = 5;
const LOCK_MS = 15 * 60 * 1000;
const FRESH_LOGIN_SECONDS = 5 * 60;
// نفس الرسالة لكل حالات الفشل (رقم غلط، كود غلط، مقفول) عشان محدش يعرف مين مسجّل
const GENERIC_RESET_ERROR = "الرقم أو كود الاسترجاع غلط، أو الحساب مقفول مؤقتاً بسبب محاولات كتير";

// ====== Firebase Admin ======
let initialized = false;
function firebase() {
  if (!initialized) {
    if (!admin.apps.length) {
      const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
      if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT مش متظبط على Vercel");
      const json = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
      let serviceAccount;
      try {
        serviceAccount = JSON.parse(json);
      } catch {
        // رسالة ثابتة من غير ما نعرض جزء من المحتوى (عشان ميتسربش المفتاح في الخطأ)
        throw new Error("FIREBASE_SERVICE_ACCOUNT مش JSON صحيح. اتأكد إنك نسخت المحتوى كله من غير ناقص");
      }
      // لازم المفتاح يكون من نفس المشروع اللي الموقع شغال عليه، غير كده الدخول بيفشل
      if (serviceAccount.project_id !== PROJECT_ID) {
        throw new Error(`FIREBASE_SERVICE_ACCOUNT لازم يكون من مشروع ${PROJECT_ID}، والموجود ${serviceAccount.project_id}`);
      }
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    initialized = true;
  }
  return admin;
}

const db = () => firebase().firestore();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ====== أدوات ======
const normalizeCode = (value) => String(value ?? "").toUpperCase().replace(/[\s-]/g, "");

function normalizePhone(value) {
  let s = String(value ?? "")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\s\-()]/g, "");
  if (s.startsWith("+20")) s = "0" + s.slice(3);
  else if (s.startsWith("0020")) s = "0" + s.slice(4);
  return s;
}

function makeCode() {
  let raw = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    raw += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

async function hashCode(code, salt) {
  const key = await scryptAsync(normalizeCode(code), salt, 32);
  return key.toString("hex");
}

async function codeMatches(input, record) {
  const a = Buffer.from(await hashCode(input, record.salt), "hex");
  const b = Buffer.from(record.codeHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// الكود نفسه + الـ hash + الـ salt. الكود بيتخزن عشان يظهر في الـ Console وفي "حسابي"
async function buildCodeFields(code) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { code, salt, codeHash: await hashCode(code, salt) };
}

// ====== التحقق من المستخدم ======
async function requireFreshPasswordLogin(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) throw new HttpError(401, "سجّل دخول الأول");

  // إعدادات السيرفر بتتشيك بره الـ try، عشان أي خطأ فيها يبان في Logs ومايتحسبش "جلسة منتهية"
  const auth = firebase().auth();
  let decoded;
  try {
    // checkRevoked = true: بعد تغيير كلمة السر (revokeRefreshTokens) الجلسات القديمة بتتقفل فوراً
    decoded = await auth.verifyIdToken(token, true);
  } catch (error) {
    console.error("verifyIdToken failed:", error?.code || "", error?.message || "");
    throw new HttpError(401, "الجلسة انتهت، سجّل دخول تاني");
  }

  // الجلسة بالبصمة مالهاش إيميل، فلازم نشيك على طريقة الدخول الأول (وده بيوضح الرسالة صح)
  if (decoded.firebase?.sign_in_provider !== "password") {
    throw new HttpError(403, "سجّل دخول بكلمة السر");
  }
  const suffix = `@${EMAIL_DOMAIN}`;
  const username = decoded.email?.endsWith(suffix) ? decoded.email.slice(0, -suffix.length) : null;
  if (!username) throw new HttpError(403, "الحساب ده مش مسموح");
  const ageSeconds = Date.now() / 1000 - (decoded.auth_time || 0);
  if (ageSeconds > FRESH_LOGIN_SECONDS) {
    throw new HttpError(403, "سجّل دخول بكلمة السر تاني وبعدين جرب");
  }

  const userSnap = await db().doc(`users/${username}`).get();
  if (!userSnap.exists || userSnap.data().uid !== decoded.uid) {
    throw new HttpError(403, "الحساب ده مش مكتمل");
  }
  return { uid: decoded.uid, username, user: userSnap.data() };
}

// ====== الـ routes ======
async function createRecoveryCode(req) {
  const { uid, username } = await requireFreshPasswordLogin(req);
  const code = makeCode();
  const fields = await buildCodeFields(code);

  const store = db();
  const batch = store.batch();
  batch.set(store.doc(`recovery_codes/${username}`), {
    username,
    uid,
    ...fields,
    failedAttempts: 0,
    lockedUntil: null,
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.update(store.doc(`users/${username}`), { recoverySetAt: FieldValue.serverTimestamp() });
  await batch.commit();

  return { code };
}

async function showRecoveryCode(req) {
  if (req.query?.show !== "1") throw new HttpError(400, "الطلب مش صح");
  const { username } = await requireFreshPasswordLogin(req);

  const snap = await db().doc(`recovery_codes/${username}`).get();
  if (!snap.exists) throw new HttpError(404, "مفيش كود لسه، اعمل كود جديد");
  return { code: snap.data().code };
}

async function resetPassword(req) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const phone = normalizePhone(body.phone);
  const code = normalizeCode(body.code);
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";

  if (!PHONE_RE.test(phone)) throw new HttpError(400, "رقم التليفون مش صح");
  if (code.length !== CODE_LENGTH) throw new HttpError(400, "كود الاسترجاع مش صح");
  if (newPassword.length < 6 || newPassword.length > 4096) {
    throw new HttpError(400, "كلمة السر الجديدة لازم تكون 6 حروف على الأقل");
  }

  const store = db();
  const phoneSnap = await store.doc(`phones/${phone}`).get();
  if (!phoneSnap.exists) throw new HttpError(400, GENERIC_RESET_ERROR);

  const { username, uid } = phoneSnap.data();
  const recRef = store.doc(`recovery_codes/${username}`);

  // 1) التحقق والعدّ جوه transaction. 5 غلطات = قفل 15 دقيقة
  //    ملحوظة: مفيش throw جوه الـ transaction عشان العدّ ميترجعش
  const check = await store.runTransaction(async (tx) => {
    const snap = await tx.get(recRef);
    if (!snap.exists) return { ok: false };

    const record = snap.data();
    const now = Date.now();
    if (record.lockedUntil && record.lockedUntil.toMillis() > now) return { ok: false };

    if (!(await codeMatches(code, record))) {
      const failed = (record.failedAttempts || 0) + 1;
      tx.update(
        recRef,
        failed >= MAX_FAILED
          ? { failedAttempts: 0, lockedUntil: Timestamp.fromMillis(now + LOCK_MS) }
          : { failedAttempts: failed }
      );
      return { ok: false };
    }

    tx.update(recRef, { failedAttempts: 0, lockedUntil: null });
    return { ok: true, validHash: record.codeHash };
  });

  if (!check.ok) throw new HttpError(400, GENERIC_RESET_ERROR);

  // 2) كلمة السر الجديدة، وفصل كل الأجهزة القديمة
  const auth = firebase().auth();
  await auth.updateUser(uid, { password: newPassword });
  await auth.revokeRefreshTokens(uid);

  // 3) كود جديد، والقديم يتلغي. لو اتغير قبل كده يبقى اتستخدم في نفس اللحظة
  const next = makeCode();
  const fields = await buildCodeFields(next);
  const rotated = await store.runTransaction(async (tx) => {
    const snap = await tx.get(recRef);
    if (!snap.exists || snap.data().codeHash !== check.validHash) return false;
    tx.update(recRef, {
      ...fields,
      failedAttempts: 0,
      lockedUntil: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
  if (!rotated) throw new HttpError(409, "الكود اتستخدم قبل كده، اطلب كود جديد من حسابك");

  return { recoveryCode: next };
}

// ====== البحث عن مستخدم (باسم المستخدم أو رقم التليفون) ======
async function requireSignedIn(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) throw new HttpError(401, "سجّل دخول الأول");
  const auth = firebase().auth();
  try {
    // checkRevoked = true: الجلسة اللي اتقفلت بعد تغيير كلمة السر مبتشتغلش هنا
    return await auth.verifyIdToken(token, true);
  } catch (error) {
    console.error("verifyIdToken failed:", error?.code || "", error?.message || "");
    throw new HttpError(401, "الجلسة انتهت، سجّل دخول تاني");
  }
}

async function searchUser(req) {
  await requireSignedIn(req);

  const q = String(req.query?.q ?? "").trim();
  if (!q) throw new HttpError(400, "اكتب اسم المستخدم أو رقم التليفون");

  const store = db();
  let username = null;

  // الرقم بيتبحث في phones (السيرفر بس)، والاسم في users
  const phone = normalizePhone(q);
  if (PHONE_RE.test(phone)) {
    const phoneSnap = await store.doc(`phones/${phone}`).get();
    if (phoneSnap.exists) username = phoneSnap.data().username;
  }
  if (!username) {
    const name = q.toLowerCase();
    if (name.length >= 3 && name.length <= 20 && USERNAME_RE.test(name)) {
      const snap = await store.doc(`users/${name}`).get();
      if (snap.exists) username = name;
    }
  }
  if (!username) throw new HttpError(404, "مفيش حد بالاسم أو الرقم ده");

  const userSnap = await store.doc(`users/${username}`).get();
  if (!userSnap.exists) throw new HttpError(404, "مفيش حد بالاسم أو الرقم ده");

  // بنرجع الاسم والـ uid واللون بس. رقم التليفون مش بيترجع أبداً
  const data = userSnap.data();
  return {
    username,
    uid: data.uid,
    avatarColor: data.avatarColor,
    displayName: data.displayName || username,
    photoURL: data.photoURL || null,
  };
}

// ====== رقم التليفون بتاعي (للإعدادات بس) ======
// الرقم مبقاش في مستند users (اللي أي مستخدم مسجّل بيقدر يقراه). بيتجاب من phones بالـ uid، والسيرفر بس
async function myPhone(req) {
  const decoded = await requireSignedIn(req);
  const snap = await db().collection("phones").where("uid", "==", decoded.uid).limit(1).get();
  return { phone: snap.empty ? null : snap.docs[0].id };
}

// ====== إشعارات الموبايل (FCM) ======
// بنبعت إشعار لصاحب بس لو الصداقة بينكم فعلاً بالحالة اللي الإشعار بيقولها.
// نص الإشعار مش بيحمل نص الرسالة، بس اسم اللي باعت (عشان كلام الشات ميبانش على الشاشة المقفولة)
const PUSH_KINDS = new Set(["message", "voice", "request", "accepted"]);
const DEAD_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);
const MAX_TOKENS = 20;

async function notifyFriend(req) {
  const decoded = await requireSignedIn(req);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const to = typeof body.to === "string" ? body.to : "";
  const kind = body.kind;
  if (!to || to === decoded.uid || !PUSH_KINDS.has(kind)) throw new HttpError(400, "الطلب مش صح");

  const store = db();
  const rel = await store.doc(`friendships/${[decoded.uid, to].sort().join("_")}`).get();
  if (!rel.exists) return { sent: 0 };
  const r = rel.data();
  const members = Array.isArray(r.members) ? r.members : [];
  if (!members.includes(decoded.uid) || !members.includes(to)) return { sent: 0 };

  // الإشعار لازم يطابق حالة الصداقة دلوقتي، عشان محدش يبعت إشعارات مزيفة
  const allowed =
    ((kind === "message" || kind === "voice") && r.status === "accepted") ||
    (kind === "request" && r.status === "pending" && r.requestedBy === decoded.uid) ||
    (kind === "accepted" && r.status === "accepted" && r.requestedBy === to);
  if (!allowed) return { sent: 0 };

  const senderUsername = r.names?.[decoded.uid];
  if (typeof senderUsername !== "string" || !USERNAME_RE.test(senderUsername)) return { sent: 0 };

  const [senderSnap, tokenSnap] = await Promise.all([
    store.doc(`users/${senderUsername}`).get(),
    store.doc(`pushTokens/${to}`).get(),
  ]);
  const tokens =
    tokenSnap.exists && Array.isArray(tokenSnap.data().tokens)
      ? tokenSnap.data().tokens.filter((t) => typeof t === "string" && t.length > 0).slice(0, MAX_TOKENS)
      : [];
  if (tokens.length === 0) return { sent: 0 };

  const name = (senderSnap.exists && senderSnap.data().displayName) || senderUsername;
  const text =
    kind === "message" ? `${name} بعتلك رسالة`
    : kind === "voice" ? `${name} بعتلك رسالة صوتية`
    : kind === "request" ? `${name} باعتلك طلب صداقة`
    : `${name} قبل طلب الصداقة بتاعك`;

  const response = await firebase().messaging().sendEachForMulticast({
    tokens,
    // data بس من غير notification، عشان الـ Service Worker هو اللي يعرض الإشعار
    data: {
      title: "الكيال شات",
      body: text,
      tag: `${kind}-${decoded.uid}`,
      url: kind === "request" ? "/chat.html" : `/chat.html?open=${encodeURIComponent(senderUsername)}`,
      username: kind === "request" ? "" : senderUsername,
    },
    webpush: { headers: { Urgency: "high", TTL: "86400" } },
  });

  // الأجهزة اللي بقت غلط (اتشالت أو الإشعارات اتقفلت) بنشيلها عشان متتبعتش ليها تاني
  const dead = tokens.filter((_, i) => {
    const res = response.responses[i];
    return !res.success && DEAD_TOKEN_CODES.has(res.error?.code);
  });
  if (dead.length > 0) {
    await store.doc(`pushTokens/${to}`).update({ tokens: FieldValue.arrayRemove(...dead) }).catch(() => {});
  }
  return { sent: response.successCount };
}

// ====== الدخول بالبصمة (Passkeys) ======
// التسجيل بيحتاج دخول حديث (آخر 10 دقايق)، عشان لو حد سرق جلسة ميقدرش يضيف بصمته
const PASSKEY_MAX = 5;
const PASSKEY_FRESH_SECONDS = 10 * 60;
const PASSKEY_CHALLENGE_MS = 5 * 60 * 1000;
const CRED_ID_RE = /^[A-Za-z0-9_-]{16,1024}$/;
const CHALLENGE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const PASSKEY_GENERIC_ERROR = "البصمة دي مش متعرفة. جرب تاني، أو ادخل بكلمة السر";

const bodyOf = (req) => (req.body && typeof req.body === "object" ? req.body : {});
const msOf = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : null);

// الـ rpId والـ origin بنحسبهم من دومين الموقع نفسه. البصمة بتتربط بالدومين ده
function siteInfo(req) {
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(host)) throw new HttpError(400, "الطلب مش صح");
  const rpId = host.replace(/:\d+$/, "");
  const local = rpId === "localhost";
  return { rpId, origin: `${local ? "http" : "https"}://${host}` };
}

// الجلسة بالبصمة مالهاش إيميل، فبنجيب اسم المستخدم من الـ uid
async function usernameForUid(uid) {
  const snap = await db().collection("users").where("uid", "==", uid).limit(1).get();
  return snap.empty ? null : snap.docs[0].id;
}

async function requirePasskeySession(req, { fresh }) {
  const decoded = await requireSignedIn(req);
  if (fresh) {
    const ageSeconds = Date.now() / 1000 - (decoded.auth_time || 0);
    if (ageSeconds > PASSKEY_FRESH_SECONDS) {
      throw new HttpError(403, "الدخول ده قديم. اضغط «خروج من الحساب»، وادخل بكلمة السر تاني، وبعدين فعّل البصمة");
    }
  }
  const username = await usernameForUid(decoded.uid);
  if (!username) throw new HttpError(403, "الحساب ده مش مكتمل");
  return { uid: decoded.uid, username };
}

// بناخد التحدي مرة واحدة بس (الـ transaction بتمسحه)، ولو خلص وقته أو مش للغرض ده بنرفض
async function takeChallenge(ref, purpose) {
  const record = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    tx.delete(ref);
    return snap.data();
  });
  if (!record || record.purpose !== purpose || (record.expiresAt?.toMillis?.() ?? 0) < Date.now()) {
    throw new HttpError(400, "الطلب انتهى، جرب تاني");
  }
  return record.challenge;
}

async function passkeyRegisterOptions(req) {
  const { uid, username } = await requirePasskeySession(req, { fresh: true });
  const { rpId } = siteInfo(req);
  const store = db();
  const existing = await store.collection("passkeys").where("uid", "==", uid).get();
  if (existing.size >= PASSKEY_MAX) {
    throw new HttpError(409, `وصلت للحد الأقصى (${PASSKEY_MAX} بصمات). امسح بصمة قديمة الأول`);
  }

  const challenge = newChallenge();
  await store.doc(`passkeyChallenges/reg_${uid}`).set({
    purpose: "register",
    challenge,
    // Timestamp عشان سياسة الـ TTL في Firestore تمسح التحديات المنتهية لوحدها
    expiresAt: Timestamp.fromMillis(Date.now() + PASSKEY_CHALLENGE_MS),
  });
  return {
    challenge,
    rpId,
    username,
    userId: b64uEncode(Buffer.from(uid, "utf8")),
    excludeCredentials: existing.docs.map((d) => d.id),
  };
}

async function passkeyRegisterVerify(req) {
  const { uid, username } = await requirePasskeySession(req, { fresh: true });
  const { rpId, origin } = siteInfo(req);
  const store = db();
  const challenge = await takeChallenge(store.doc(`passkeyChallenges/reg_${uid}`), "register");

  const existing = await store.collection("passkeys").where("uid", "==", uid).get();
  if (existing.size >= PASSKEY_MAX) {
    throw new HttpError(409, `وصلت للحد الأقصى (${PASSKEY_MAX} بصمات). امسح بصمة قديمة الأول`);
  }

  let result;
  try {
    result = verifyRegistration({ credential: bodyOf(req).credential, challenge, origin, rpId });
  } catch (error) {
    console.error("passkey register rejected:", error.message);
    throw new HttpError(400, "البصمة ما اتقبلتش، جرب تاني");
  }

  // رقم البصمة لازم يكون بالشكل اللي الدخول بيقرأه، غير كده البصمة هتتسجل ومش هتقدر تدخل بيها ولا تتمسح
  if (!CRED_ID_RE.test(result.credentialId)) {
    throw new HttpError(400, "البصمة ما اتقبلتش، جرب تاني");
  }

  try {
    // create بتفشل لو البصمة موجودة، فمفيش تكرار حتى لو الطلب اتبعت مرتين
    await store.doc(`passkeys/${result.credentialId}`).create({
      uid,
      username,
      x: result.x,
      y: result.y,
      counter: result.signCount,
      createdAt: FieldValue.serverTimestamp(),
      lastUsedAt: null,
    });
  } catch (error) {
    if (error?.code === 6 || error?.code === "already-exists") {
      throw new HttpError(409, "البصمة دي متسجلة قبل كده");
    }
    throw error;
  }
  return { ok: true, count: existing.size + 1 };
}

async function passkeyLoginOptions(req) {
  const { rpId } = siteInfo(req);
  const challengeId = crypto.randomBytes(16).toString("base64url");
  const challenge = newChallenge();
  await db().doc(`passkeyChallenges/login_${challengeId}`).set({
    purpose: "login",
    challenge,
    expiresAt: Timestamp.fromMillis(Date.now() + PASSKEY_CHALLENGE_MS),
  });
  return { challengeId, challenge, rpId };
}

async function passkeyLoginVerify(req) {
  const body = bodyOf(req);
  if (typeof body.challengeId !== "string" || !CHALLENGE_ID_RE.test(body.challengeId)) {
    throw new HttpError(400, "الطلب مش صح");
  }
  const credential = body.credential && typeof body.credential === "object" ? body.credential : {};
  const credId = typeof credential.id === "string" ? credential.id : "";
  if (!CRED_ID_RE.test(credId)) throw new HttpError(401, PASSKEY_GENERIC_ERROR);

  const { rpId, origin } = siteInfo(req);
  const challenge = await takeChallenge(db().doc(`passkeyChallenges/login_${body.challengeId}`), "login");

  const store = db();
  const ref = store.doc(`passkeys/${credId}`);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpError(401, PASSKEY_GENERIC_ERROR);
  const pk = snap.data();

  let result;
  try {
    result = verifyAssertion({
      credential,
      challenge,
      origin,
      rpId,
      stored: { x: pk.x, y: pk.y, counter: pk.counter },
      userHandle: b64uEncode(Buffer.from(pk.uid, "utf8")),
    });
  } catch (error) {
    console.error("passkey login rejected:", error.message);
    throw new HttpError(401, PASSKEY_GENERIC_ERROR);
  }

  // الحساب لازم يكون لسه موجود ومربوط بنفس الـ uid
  const userSnap = await store.doc(`users/${pk.username}`).get();
  if (!userSnap.exists || userSnap.data().uid !== pk.uid) throw new HttpError(403, "الحساب ده مش مكتمل");

  await ref.update({ counter: result.newCounter, lastUsedAt: FieldValue.serverTimestamp() });
  const token = await firebase().auth().createCustomToken(pk.uid);
  return { token };
}

async function passkeyList(req) {
  const decoded = await requireSignedIn(req);
  const snap = await db().collection("passkeys").where("uid", "==", decoded.uid).get();
  const passkeys = snap.docs
    .map((d) => ({ id: d.id, createdAt: msOf(d.data().createdAt), lastUsedAt: msOf(d.data().lastUsedAt) }))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return { passkeys };
}

async function passkeyRemove(req) {
  const decoded = await requireSignedIn(req);
  const id = bodyOf(req).id;
  if (typeof id !== "string" || !CRED_ID_RE.test(id)) throw new HttpError(400, "الطلب مش صح");

  // العد والمسح في transaction واحدة، عشان طلبين في نفس الوقت ميمسحوش آخر بصمتين مع بعض
  const store = db();
  const result = await store.runTransaction(async (tx) => {
    const snap = await tx.get(store.collection("passkeys").where("uid", "==", decoded.uid));
    if (!snap.docs.some((d) => d.id === id)) return { missing: true };
    if (snap.size <= 1) return { last: true };
    tx.delete(store.doc(`passkeys/${id}`));
    return { left: snap.size - 1 };
  });
  if (result.missing) throw new HttpError(404, "البصمة دي مش موجودة");
  if (result.last) {
    throw new HttpError(409, "لازم تفضل عندك بصمة واحدة على الأقل. ضيف بصمة جديدة الأول، وبعدين امسح القديمة");
  }
  return { ok: true, left: result.left };
}

// ====== الـ handler ======
const ROUTES = {
  "recovery-code": { GET: showRecoveryCode, POST: createRecoveryCode },
  "reset-password": { POST: resetPassword },
  "search-user": { GET: searchUser },
  "me/phone": { GET: myPhone },
  "notify": { POST: notifyFriend },
  "passkey/register/options": { POST: passkeyRegisterOptions },
  "passkey/register/verify": { POST: passkeyRegisterVerify },
  "passkey/login/options": { POST: passkeyLoginOptions },
  "passkey/login/verify": { POST: passkeyLoginVerify },
  "passkey/list": { POST: passkeyList },
  "passkey/remove": { POST: passkeyRemove },
};

// اسم المسار بناخده من الـ URL نفسه (/api/recovery-code)، ولو مش متعرف نرجع لـ req.query.slug
function routeName(req) {
  const path = new URL(req.url || "/", "http://localhost").pathname;
  const match = path.match(/^\/api\/([^/]+)\/?$/);
  if (match) return match[1];
  return [].concat(req.query?.slug || []).join("/");
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  try {
    const route = routeName(req);
    // hasOwn عشان مسار زي constructor ميرجعش حاجة من Object.prototype
    if (!Object.hasOwn(ROUTES, route)) {
      // بنسجّل المسار في Logs عشان نعرف الطلب وصل بشكل إيه (من غير أي بيانات حساسة)
      console.error(
        "API route not found:",
        req.method,
        new URL(req.url || "/", "http://localhost").pathname,
        "slug:",
        JSON.stringify(req.query?.slug ?? null)
      );
      return res.status(404).json({ error: `الطلب ده مش موجود (المسار: /api/${route || ""})` });
    }

    const methods = ROUTES[route];
    if (!Object.hasOwn(methods, req.method)) {
      return res.status(405).json({ error: "الطريقة دي مش مسموحة" });
    }
    const fn = methods[req.method];

    const result = await fn(req);
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof HttpError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("API error:", error);
    // التفاصيل بتتبعت للموقع عشان نعرف السبب. لو فيها مفتاح أو جزء منه بنخفيها
    const raw = String(error?.message || error || "");
    const detail = /BEGIN|PRIVATE|"private_key"/i.test(raw) ? "تفاصيل مخفية" : raw.slice(0, 300);
    const code = error?.code ? ` [${String(error.code).slice(0, 60)}]` : "";
    return res.status(500).json({ error: `حصلت مشكلة على السيرفر: ${detail}${code}` });
  }
}
