// سكربت مرة واحدة: بينقل رقم كل حساب من users/{username} لـ phones/{phone} (لو مش موجود فيها)،
// وبعدين بيشيل حقل phone من مستند المستخدم.
// ليه: أي مستخدم مسجّل كان يقدر يقرا الأرقام من مستندات users. بعد التشغيل مبقاش فيه رقم في users.
//
// التشغيل من جهازك (مش على Vercel). المفتاح بيتقري من متغير البيئة بس، ومينفعش يتكتب هنا:
//   FIREBASE_SERVICE_ACCOUNT="$(cat ./service-account.json)" node scripts/remove-phone-from-users.mjs --dry-run
//   (شيل --dry-run عشان يكتب فعلاً)
// بعد ما تخلص، امسح ملف المفتاح من جهازك.
import admin from "firebase-admin";

const PROJECT_ID = "elkayal-chat";
const DRY_RUN = process.argv.includes("--dry-run");

const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
if (!raw) {
  console.error("FIREBASE_SERVICE_ACCOUNT مش متظبط في المتغيرات");
  process.exit(1);
}
const serviceAccount = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
if (serviceAccount.project_id !== PROJECT_ID) {
  console.error(`لازم المفتاح يكون من مشروع ${PROJECT_ID}، والموجود ${serviceAccount.project_id}`);
  process.exit(1);
}

admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const store = admin.firestore();

const users = await store.collection("users").get();
let moved = 0;
let conflicts = 0;
let skipped = 0;

for (const userDoc of users.docs) {
  const data = userDoc.data();
  if (!("phone" in data)) continue;

  const phone = String(data.phone || "");
  if (!/^01[0125]\d{8}$/.test(phone)) {
    skipped++;
    console.warn(`تخطّيت ${userDoc.id}: الرقم مش بالشكل الصح`);
    continue;
  }

  const phoneRef = store.doc(`phones/${phone}`);
  const phoneSnap = await phoneRef.get();
  if (phoneSnap.exists && phoneSnap.data().uid !== data.uid) {
    conflicts++;
    console.warn(`تعارض: الرقم بتاع ${userDoc.id} مربوط بحساب تاني، سيبته زي ما هو`);
    continue;
  }

  if (!DRY_RUN) {
    if (!phoneSnap.exists) await phoneRef.set({ username: userDoc.id, uid: data.uid });
    await userDoc.ref.update({ phone: admin.firestore.FieldValue.delete() });
  }
  moved++;
}

console.log(`${DRY_RUN ? "[تجربة - ماتكتبش حاجة] " : ""}اتنقل: ${moved} | تعارض: ${conflicts} | اتخطى: ${skipped}`);
