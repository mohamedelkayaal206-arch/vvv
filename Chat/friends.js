// الأصحاب وطلبات الصداقة: بحث، إرسال، قبول، رفض، وإعادة الإرسال بعد الرفض
// بيعرض الاسم المعروض وصورة البروفايل، وبيتحدّث لحظياً لو صاحبك غيّرهم
import { auth, db, api, friendlyError, setBusy, avatarNode, AppError, notifyFriend } from "./firebase.js";
import { openChat, chatInfo, chatTimeLabel, activePairId, onChatsChanged } from "./direct.js";
import {
  collection, doc, getDoc, setDoc, updateDoc, query, where, onSnapshot, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const $ = (id) => document.getElementById(id);
const relations = new Map(); // pairId -> العلاقة (طلب أو صداقة)
const profiles = new Map(); // username -> بيانات البروفايل
const watchedProfiles = new Set();
let me = null; // { uid, username }
let started = false;
let lastTarget = null; // آخر شخص بحثنا عنه، عشان نحدّث النتيجة لما العلاقة تتغير
let relationsReady = false;
// اسم صاحب لازم نفتح شاته أول ما القايمة تتحمّل (جاي من إشعار)
let pendingOpen = null;
// القوايم متتعرضش قبل ما الصداقات تتحمّل، عشان ميبانش "مفيش أصحاب" بالغلط (relationsReady في render)

// الـ ID ثابت لكل زوج، عشان ميتكررش نفس العلاقة
const pairIdFor = (a, b) => [a, b].sort().join("_");
const otherUid = (rel) => rel.members.find((uid) => uid !== me.uid);
const usernameOf = (rel) => rel.names?.[otherUid(rel)] || "";

// الاسم اللي بيظهر: الاسم المعروض لو موجود، وإلا اسم المستخدم
function infoOf(username) {
  const p = profiles.get(username) || {};
  return {
    username,
    name: p.displayName || username,
    photoURL: p.photoURL || null,
    color: p.avatarColor,
  };
}

// بنسمع بروفايل كل صاحب لحظياً
function watchProfile(username) {
  if (!username || watchedProfiles.has(username)) return;
  watchedProfiles.add(username);
  onSnapshot(
    doc(db, "users", username),
    (snap) => {
      if (snap.exists()) {
        profiles.set(username, snap.data());
        render();
      }
    },
    () => {}
  );
}

// ====== بدء الموديول ======
export function startFriends(info) {
  if (started) return;
  started = true;
  me = info;
  wireEvents();
  // أي تغيير في المحادثات (رسالة جديدة، عداد غير مقروء) بيحدّث القايمة
  onChatsChanged(render);

  // كل العلاقات اللي أنا طرف فيها (طلبات + أصحاب)
  const q = query(collection(db, "friendships"), where("members", "array-contains", me.uid));
  onSnapshot(
    q,
    (snap) => {
      relations.clear();
      snap.forEach((d) => relations.set(d.id, { id: d.id, ...d.data() }));
      relationsReady = true;
      for (const rel of relations.values()) watchProfile(usernameOf(rel));
      render();
      tryPendingOpen();
      // لو نتيجة البحث لسه ظاهرة، نحدّثها عشان تعكس الحالة الجديدة (قبول / رفض / طلب)
      if (lastTarget && !$("search-result").classList.contains("hidden")) renderResult(lastTarget);
    },
    (error) => {
      $("friends-error").textContent = friendlyError(error, "مش قادر أحمّل الأصحاب، اتأكد من قواعد Firestore");
    }
  );
}

// الإشعار بيفتح شات صاحب معين. لو القايمة لسه متحمّلتش بنستنى، ولو اللي اتقال مش صاحبنا بنتجاهله
export function openFriendLater(username) {
  if (!username) return;
  pendingOpen = username;
  tryPendingOpen();
}

function tryPendingOpen() {
  if (!pendingOpen || !relationsReady) return;
  const username = pendingOpen;
  pendingOpen = null;
  const rel = [...relations.values()].find((r) => r.status === "accepted" && usernameOf(r) === username);
  if (!rel) return;
  const info = infoOf(username);
  openChat({ uid: otherUid(rel), username, name: info.name, photoURL: info.photoURL, color: info.color });
}

function wireEvents() {
  document.querySelectorAll(".tab-btn").forEach((tab) =>
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((t) => t.classList.toggle("active", t === tab));
      document.querySelectorAll(".list-panel").forEach((list) =>
        list.classList.toggle("hidden", list.id !== tab.dataset.list)
      );
    })
  );
  $("search-form").addEventListener("submit", onSearch);
}

// ====== القوايم ======
// ترتيب بالاسم
const byName = (a, b) => infoOf(usernameOf(a)).name.localeCompare(infoOf(usernameOf(b)).name);
// ترتيب الأصحاب: الأحدث كلام في الأول، وبعدين بالاسم
const byActivity = (a, b) =>
  (chatInfo(b.id)?.lastAt || 0) - (chatInfo(a.id)?.lastAt || 0) || byName(a, b);

function render() {
  if (!relationsReady) return;
  const all = [...relations.values()];
  const friends = all.filter((r) => r.status === "accepted");
  const incoming = all.filter((r) => r.status === "pending" && r.requestedBy !== me.uid);
  const sent = all.filter(
    (r) => r.requestedBy === me.uid && (r.status === "pending" || r.status === "rejected")
  );

  fillList("list-friends", friends, friendItem, "لا يوجد أصدقاء حتى الآن", byActivity);
  fillList("list-incoming", incoming, incomingItem, "مفيش طلبات صداقة جديدة");
  fillList("list-sent", sent, sentItem, "مفيش طلبات بعتّها");

  const count = $("incoming-count");
  count.textContent = incoming.length;
  count.classList.toggle("hidden", incoming.length === 0);
}

function fillList(listId, items, build, emptyText, sort = byName) {
  const list = $(listId);
  if (items.length === 0) {
    const li = document.createElement("li");
    li.className = "empty-note";
    li.textContent = emptyText;
    list.replaceChildren(li);
    return;
  }
  // الحركة الدخول بتتعمل أول مرة بس، عشان التحديثات اللحظية متعملش وميض
  const firstRender = !list.dataset.ready;
  list.dataset.ready = "1";
  list.replaceChildren(
    ...[...items].sort(sort).map((item, i) => {
      const el = build(item);
      if (firstRender) {
        el.classList.add("enter");
        el.style.setProperty("--i", i);
      }
      return el;
    })
  );
}

// ====== عناصر الواجهة ======
function meta(title, subText = "", subClass = "") {
  const wrap = document.createElement("div");
  wrap.className = "meta";

  const name = document.createElement("div");
  name.className = "name";
  name.textContent = title;
  wrap.append(name);

  if (subText) {
    const sub = document.createElement("div");
    sub.className = `sub ${subClass}`.trim();
    sub.textContent = subText;
    wrap.append(sub);
  }
  return wrap;
}

function button(label, className, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `btn small ${className}`.trim();
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

// صف الصاحب: آخر رسالة، ووقتها، وعداد الرسايل غير المقروءة
function friendItem(rel) {
  const info = infoOf(usernameOf(rel));
  const chat = chatInfo(rel.id);
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "list-item friend-item";
  if (activePairId() === rel.id) btn.classList.add("active");

  const text = document.createElement("div");
  text.className = "meta";
  const name = document.createElement("div");
  name.className = "name";
  name.textContent = info.name;
  const sub = document.createElement("div");
  sub.className = "sub";
  if (chat?.lastText) {
    sub.textContent = `${chat.lastMine ? "أنت: " : ""}${chat.lastText}`;
  } else {
    sub.textContent = `@${info.username}`;
  }
  text.append(name, sub);

  const side = document.createElement("div");
  side.className = "side";
  if (chat?.lastAt) {
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = chatTimeLabel(chat.lastAt);
    side.append(time);
  }
  if (chat?.unread > 0) {
    const badge = document.createElement("span");
    badge.className = "badge unread";
    badge.textContent = chat.unread > 99 ? "99+" : String(chat.unread);
    side.append(badge);
  }

  btn.append(avatarNode(info.name, info.color, info.photoURL), text, side);
  btn.addEventListener("click", () => {
    openChat({
      uid: otherUid(rel),
      username: info.username,
      name: info.name,
      photoURL: info.photoURL,
      color: info.color,
    });
  });

  const li = document.createElement("li");
  li.append(btn);
  return li;
}

function incomingItem(rel) {
  const info = infoOf(usernameOf(rel));
  const actions = document.createElement("div");
  actions.className = "list-actions";
  actions.append(
    button("قبول", "", () => respond(rel.id, "accepted", actions)),
    button("رفض", "ghost", () => respond(rel.id, "rejected", actions))
  );

  const li = document.createElement("li");
  li.className = "list-item";
  li.append(
    avatarNode(info.name, info.color, info.photoURL),
    meta(info.name, "باعتلك طلب صداقة"),
    actions
  );
  return li;
}

function sentItem(rel) {
  const info = infoOf(usernameOf(rel));
  const rejected = rel.status === "rejected";

  const li = document.createElement("li");
  li.className = "list-item";
  li.append(
    avatarNode(info.name, info.color, info.photoURL),
    meta(info.name, rejected ? "اترفض الطلب" : "مستني الرد", rejected ? "bad" : "")
  );

  if (rejected) {
    const actions = document.createElement("div");
    actions.className = "list-actions";
    const target = { uid: otherUid(rel), username: info.username };
    actions.append(
      button("ابعت تاني", "", (e) => sendFromButton(target, e.currentTarget, $("friends-error")))
    );
    li.append(actions);
  }
  return li;
}

// ====== البحث ======
async function onSearch(e) {
  e.preventDefault();
  const q = $("search-input").value.trim();
  const err = $("search-error");
  err.textContent = "";
  $("search-result").classList.add("hidden");

  if (!q) {
    err.textContent = "اكتب اسم المستخدم أو رقم التليفون";
    return;
  }

  setBusy($("search-btn"), true);
  try {
    const token = await auth.currentUser.getIdToken();
    const target = await api(`/api/search-user?q=${encodeURIComponent(q)}`, { token });
    lastTarget = target;
    renderResult(target);
  } catch (error) {
    err.textContent = friendlyError(error);
  } finally {
    setBusy($("search-btn"), false);
  }
}

function renderResult(target) {
  const box = $("search-result");
  box.replaceChildren();
  box.classList.remove("hidden");

  const shownName = target.displayName || target.username;
  const row = document.createElement("div");
  row.className = "result-row";
  row.append(
    avatarNode(shownName, target.avatarColor, target.photoURL),
    meta(shownName, `@${target.username}`)
  );

  const info = document.createElement("div");
  info.className = "result-action";
  box.append(row, info);

  if (target.uid === me.uid) {
    info.textContent = "ده حسابك";
    return;
  }

  const rel = relations.get(pairIdFor(me.uid, target.uid));
  const sendLabel = () => {
    info.textContent = "اتبعت الطلب، مستني الرد";
  };

  if (!rel || rel.status === "rejected") {
    // مفيش علاقة، أو اترفض قبل كده: نقدر نبعت طلب
    info.append(
      button(rel ? "ابعت طلب تاني" : "ابعت طلب صداقة", "", (e) =>
        sendFromButton(target, e.currentTarget, $("search-error"), sendLabel)
      )
    );
  } else if (rel.status === "accepted") {
    info.textContent = "إنتو أصحاب بالفعل";
  } else if (rel.requestedBy === me.uid) {
    info.textContent = "مستني ردّه على طلبك";
  } else {
    // صاحبك باعتلك طلب قبل كده
    info.textContent = "باعتلك طلب صداقة";
    info.append(button("قبول الطلب", "", () => respond(rel.id, "accepted", info)));
  }
}

// ====== الإجراءات ======
async function sendFromButton(target, btn, errorEl, onDone) {
  errorEl.textContent = "";
  setBusy(btn, true);
  try {
    await sendRequest(target);
    if (onDone) onDone();
  } catch (error) {
    errorEl.textContent = friendlyError(error);
    setBusy(btn, false);
  }
}

// بنقرا الحالة الحالية الأول، عشان نرد بالرسالة الصح لكل حالة
async function sendRequest(target) {
  const ref = doc(db, "friendships", pairIdFor(me.uid, target.uid));
  const snap = await getDoc(ref);

  if (!snap.exists()) {
    await setDoc(ref, {
      members: [me.uid, target.uid].sort(),
      names: { [me.uid]: me.username, [target.uid]: target.username },
      requestedBy: me.uid,
      status: "pending",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    notifyFriend(target.uid, "request");
    return;
  }

  const rel = snap.data();
  if (rel.status === "rejected") {
    // اترفض قبل كده: نبعت طلب جديد باسمنا
    await updateDoc(ref, { requestedBy: me.uid, status: "pending", updatedAt: serverTimestamp() });
    notifyFriend(target.uid, "request");
    return;
  }
  if (rel.status === "accepted") throw new AppError("إنتو أصحاب بالفعل");
  if (rel.requestedBy === me.uid) throw new AppError("الطلب متبعت قبل كده، مستني الرد");
  throw new AppError("صحبك باعتلك طلب قبل كده، اقبله من قايمة قبول الأصدقاء");
}

async function respond(pairId, status, actionsEl) {
  const buttons = [...actionsEl.querySelectorAll("button")];
  $("friends-error").textContent = "";
  buttons.forEach((b) => (b.disabled = true));
  try {
    await updateDoc(doc(db, "friendships", pairId), { status, updatedAt: serverTimestamp() });
    // اللي باعت الطلب بيعرف إنه اتقبل
    const rel = relations.get(pairId);
    if (status === "accepted" && rel) notifyFriend(rel.requestedBy, "accepted");
    // الـ onSnapshot بيشيل الطلب من القايمة لوحده
  } catch (error) {
    buttons.forEach((b) => (b.disabled = false));
    $("friends-error").textContent = friendlyError(error);
  }
}
