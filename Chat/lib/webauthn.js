// التحقق من البصمة (WebAuthn / Passkeys) على السيرفر، من غير مكتبات خارجية.
// بنستخدم Node crypto بس. بنقبل:
//   - التسجيل بصيغة "none" (الجهاز بيسجّل مفتاح، من غير شهادة من المصنّع)
//   - الدخول بتوقيع ES256 (P-256) على authenticatorData + hash(clientDataJSON)
// أي حاجة تانية بنرفضها بدل ما نخمّن.
import crypto from "node:crypto";

const MAX_CBOR_DEPTH = 8;
const MAX_CBOR_ITEMS = 64;

const SPKI_P256_PREFIX = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");

export const newChallenge = () => crypto.randomBytes(32).toString("base64url");

const sha256 = (data) => crypto.createHash("sha256").update(data).digest();

// base64url لازم يكون نظيف (حروف و- و_ بس) ومش أطول من الحد اللي بنحدده
export function b64uDecode(str, maxChars = 4096) {
  if (typeof str !== "string" || str.length === 0 || str.length > maxChars || !/^[A-Za-z0-9_-]+$/.test(str)) {
    throw new Error("base64url غلط");
  }
  return Buffer.from(str, "base64url");
}

export const b64uEncode = (buf) => Buffer.from(buf).toString("base64url");

// ====== CBOR (فك بس، بحدود واضحة) ======
function readBytes(buf, pos, n) {
  if (pos + n > buf.length) throw new Error("البيانات ناقصة");
  return buf.subarray(pos, pos + n);
}

// بترجّع { value, end }. الـ map بتتحوّل لـ Map عشان مفاتيح COSE أرقام
export function decodeCbor(buf, start = 0, depth = 0) {
  if (depth > MAX_CBOR_DEPTH) throw new Error("CBOR أعمق من المسموح");
  if (start >= buf.length) throw new Error("CBOR ناقص");

  const first = buf[start];
  const major = first >> 5;
  const info = first & 0x1f;
  let pos = start + 1;
  let arg;
  if (info < 24) {
    arg = info;
  } else if (info === 24) {
    arg = readBytes(buf, pos, 1).readUInt8(0);
    pos += 1;
  } else if (info === 25) {
    arg = readBytes(buf, pos, 2).readUInt16BE(0);
    pos += 2;
  } else if (info === 26) {
    arg = readBytes(buf, pos, 4).readUInt32BE(0);
    pos += 4;
  } else {
    throw new Error("CBOR مش مدعوم");
  }

  switch (major) {
    case 0:
      return { value: arg, end: pos };
    case 1:
      return { value: -1 - arg, end: pos };
    case 2:
      return { value: Buffer.from(readBytes(buf, pos, arg)), end: pos + arg };
    case 3:
      return { value: readBytes(buf, pos, arg).toString("utf8"), end: pos + arg };
    case 4: {
      if (arg > MAX_CBOR_ITEMS) throw new Error("CBOR فيه عناصر كتير");
      const items = [];
      let p = pos;
      for (let i = 0; i < arg; i++) {
        const item = decodeCbor(buf, p, depth + 1);
        items.push(item.value);
        p = item.end;
      }
      return { value: items, end: p };
    }
    case 5: {
      if (arg > MAX_CBOR_ITEMS) throw new Error("CBOR فيه عناصر كتير");
      const map = new Map();
      let p = pos;
      for (let i = 0; i < arg; i++) {
        const key = decodeCbor(buf, p, depth + 1);
        const val = decodeCbor(buf, key.end, depth + 1);
        if (map.has(key.value)) throw new Error("CBOR فيه مفتاح مكرر");
        map.set(key.value, val.value);
        p = val.end;
      }
      return { value: map, end: p };
    }
    case 7:
      if (arg === 20) return { value: false, end: pos };
      if (arg === 21) return { value: true, end: pos };
      if (arg === 22) return { value: null, end: pos };
      throw new Error("CBOR مش مدعوم");
    default:
      throw new Error("CBOR مش مدعوم");
  }
}

// ====== authenticatorData ======
export function parseAuthData(buf) {
  if (buf.length < 37) throw new Error("authData قصير");
  const flags = buf[32];
  const out = {
    rpIdHash: buf.subarray(0, 32),
    flags: { up: !!(flags & 0x01), uv: !!(flags & 0x04), at: !!(flags & 0x40) },
    signCount: buf.readUInt32BE(33),
    credentialId: null,
    publicKey: null,
  };
  if (out.flags.at) {
    // 37..52 = AAGUID، بعده طول الـ credential ID، وبعده المفتاح العام
    if (buf.length < 55) throw new Error("authData ناقص");
    const credLen = buf.readUInt16BE(53);
    if (credLen < 1 || credLen > 1023) throw new Error("طول البصمة غلط");
    const credStart = 55;
    out.credentialId = Buffer.from(readBytes(buf, credStart, credLen));
    out.publicKey = decodeCbor(buf, credStart + credLen).value;
  }
  return out;
}

// ====== المفتاح العام (COSE EC2 / P-256 / ES256) ======
function xyFromCose(map) {
  if (!(map instanceof Map)) throw new Error("المفتاح مش صح");
  if (map.get(1) !== 2 || map.get(3) !== -7 || map.get(-1) !== 1) {
    throw new Error("نوع المفتاح مش مدعوم");
  }
  const x = map.get(-2);
  const y = map.get(-3);
  if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
    throw new Error("المفتاح مش صح");
  }
  return { x, y };
}

function spkiFromXY(x, y) {
  return Buffer.concat([SPKI_P256_PREFIX, Buffer.from([0x04]), x, y]);
}

// ====== clientDataJSON ======
// بترجّع الـ hash بتاع البيانات الخام (هو اللي بيتوقّع عليه)
function checkClientData(b64, { type, challenge, origin }) {
  const raw = b64uDecode(b64, 8192);
  let data;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("clientDataJSON غلط");
  }
  if (!data || data.type !== type) throw new Error("نوع العملية مش مطابق");
  if (data.challenge !== challenge) throw new Error("التحدي مش مطابق");
  if (data.origin !== origin) throw new Error("الموقع مش مطابق");
  if (data.crossOrigin === true) throw new Error("الطلب من موقع تاني");
  return sha256(raw);
}

const rpIdHashOf = (rpId) => sha256(Buffer.from(rpId, "utf8"));

// ====== التسجيل ======
// بيرجّع { credentialId, x, y, signCount } بصيغة base64url (x و y) عشان نخزنهم
export function verifyRegistration({ credential, challenge, origin, rpId }) {
  if (!credential || typeof credential !== "object") throw new Error("البيانات ناقصة");
  const response = credential.response || {};
  checkClientData(response.clientDataJSON, { type: "webauthn.create", challenge, origin });

  const att = decodeCbor(b64uDecode(response.attestationObject, 16384)).value;
  if (!(att instanceof Map) || att.get("fmt") !== "none") throw new Error("نوع الشهادة مش مدعوم");
  const attStmt = att.get("attStmt");
  if (!(attStmt instanceof Map) || attStmt.size !== 0) throw new Error("نوع الشهادة مش مدعوم");
  const authData = att.get("authData");
  if (!Buffer.isBuffer(authData)) throw new Error("authData ناقص");

  const auth = parseAuthData(authData);
  if (!auth.rpIdHash.equals(rpIdHashOf(rpId))) throw new Error("الموقع مش مطابق للبصمة");
  if (!auth.flags.up || !auth.flags.uv || !auth.flags.at || !auth.credentialId) {
    throw new Error("البصمة مش متأكدة من صاحبها");
  }

  const credentialId = b64uEncode(auth.credentialId);
  if (credential.id !== credentialId || credential.rawId !== credentialId) {
    throw new Error("رقم البصمة مش مطابق");
  }
  const { x, y } = xyFromCose(auth.publicKey);
  return { credentialId, x: b64uEncode(x), y: b64uEncode(y), signCount: auth.signCount };
}

// ====== الدخول ======
// stored = { x, y, counter } من السيرفر. userHandle = المتوقع (uid مشفّر)
// بترجّع { newCounter } لو كله تمام، وبترمي خطأ لو فيه أي حاجة غلط
export function verifyAssertion({ credential, challenge, origin, rpId, stored, userHandle }) {
  if (!credential || typeof credential !== "object") throw new Error("البيانات ناقصة");
  if (credential.rawId !== credential.id) throw new Error("رقم البصمة مش مطابق");
  const response = credential.response || {};

  const clientDataHash = checkClientData(response.clientDataJSON, { type: "webauthn.get", challenge, origin });

  const authDataRaw = b64uDecode(response.authenticatorData, 2048);
  const auth = parseAuthData(authDataRaw);
  if (!auth.rpIdHash.equals(rpIdHashOf(rpId))) throw new Error("الموقع مش مطابق للبصمة");
  if (!auth.flags.up || !auth.flags.uv) throw new Error("البصمة مش متأكدة من صاحبها");

  if (response.userHandle !== undefined && response.userHandle !== null && response.userHandle !== "") {
    if (response.userHandle !== userHandle) throw new Error("الحساب مش مطابق للبصمة");
  }

  const signature = b64uDecode(response.signature, 256);
  const x = b64uDecode(stored.x, 64);
  const y = b64uDecode(stored.y, 64);
  if (x.length !== 32 || y.length !== 32) throw new Error("المفتاح المخزن غلط");
  const key = crypto.createPublicKey({ key: spkiFromXY(x, y), format: "der", type: "spki" });
  const valid = crypto.verify("sha256", Buffer.concat([authDataRaw, clientDataHash]), key, signature);
  if (!valid) throw new Error("التوقيع مش صح");

  // العداد لازم يزيد. لو رجع لورا يبقى البصمة اتنسخت (بس الأجهزة اللي بتبعت صفر ماشي)
  const storedCounter = Number(stored.counter || 0);
  const newCounter = auth.signCount;
  if ((newCounter !== 0 || storedCounter !== 0) && newCounter <= storedCounter) {
    throw new Error("العداد مش متزايد، البصمة ممكن تكون اتنسخت");
  }
  return { newCounter };
}
