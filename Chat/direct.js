// المحادثات الفردية (المرحلة 2): رسايل لحظية بين الأصحاب، وحالة الرسالة (اتبعتت / اتسلّمت / اتقرت)،
// وعداد الرسايل غير المقروءة، و"بيكتب الآن"، وآخر ظهور، وتعديل ومسح ورد على الرسايل
import { db, avatarNode, friendlyError, notifyFriend } from "./firebase.js";
import {
  VOICE_LABEL, voiceSupported, startRecording, voicePayload, voiceNode, fmtDuration, stopVoicePlayback,
} from "./voice.js";
import {
  collection, doc, setDoc, updateDoc, query, where, orderBy, limit, onSnapshot,
  serverTimestamp, writeBatch, increment, arrayUnion, getDoc,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

const PAGE = 30; // كام رسالة بتتحمّل في الأول، وبتزيد 30 كل ما نضغط "تحميل الأقدم"
const MAX_LEN = 2000; // أقصى طول للرسالة
const SEND_GAP_MS = 1000; // مينفعش نبعت أسرع من رسالة في الثانية
const EDIT_WINDOW_MS = 15 * 60 * 1000; // التعديل مسموح خلال 15 دقيقة بس
const TYPING_MS = 5000; // "بيكتب الآن" بتفضل 5 ثواني من آخر كتابة
const ONLINE_MS = 2 * 60 * 1000; // "متصل الآن" لو آخر ظهور أقل من دقيقتين
const BEAT_MS = 60 * 1000; // بنحدّث "آخر ظهور" كل دقيقة وإحنا فاتحين
const STATUS_LABEL = { pending: "اتبعتت", delivered: "اتسلّمت", read: "اتقرت" };

const $ = (id) => document.getElementById(id);
const baseTitle = document.title;
let me = null; // { uid, username }
let started = false;
let active = null; // المحادثة المفتوحة دلوقتي
let menuMsg = null; // الرسالة اللي القايمة مفتوحة عليها
const chats = new Map(); // pairId -> بيانات المحادثة من قايمة المحادثات
const chatListeners = new Set();
let totalUnread = 0;
let firstChatSnapshot = true;
let audioCtx = null;
let recording = null; // التسجيل الجاري: { cur, rec }
let starting = false; // بنستنى إذن الميكروفون

// الـ ID ثابت لكل زوج: نفس الـ pairId بتاع الصداقة
const pairIdFor = (a, b) => [a, b].sort().join("_");
const msOf = (ts) => (ts && typeof ts.toMillis === "function" ? ts.toMillis() : 0);
// معاينة الرسالة: من غير أسطر جديدة، وأول 200 حرف (بنعد الحروف مش الـ bytes عشان الإيموجي)
const snippet = (text) => Array.from(text.replace(/\s+/g, " ").trim()).slice(0, 200).join("");

function dayLabel(date) {
  const now = new Date();
  const yesterday = new Date(now.getTime() - 86400000);
  if (date.toDateString() === now.toDateString()) return "النهارده";
  if (date.toDateString() === yesterday.toDateString()) return "امبارح";
  return date.toLocaleDateString("ar-EG", { day: "numeric", month: "long" });
}

const clockLabel = (date) => date.toLocaleTimeString("ar-EG", { hour: "numeric", minute: "2-digit" });

// الوقت اللي بيظهر جنب الصاحب في قايمة الأصحاب
export function chatTimeLabel(ms) {
  if (!ms) return "";
  const date = new Date(ms);
  return date.toDateString() === new Date().toDateString() ? clockLabel(date) : dayLabel(date);
}

// ====== قايمة المحادثات (للمعاينة والعدادات) ======

// بيانات المعاينة لصاحب معين: آخر رسالة، مين باعتها، وقتها، وعدد الرسايل غير المقروءة
export function chatInfo(pairId) {
  const chat = chats.get(pairId);
  if (!chat || !me) return null;
  return {
    lastText: chat.lastMessage?.text || "",
    lastMine: chat.lastMessage?.senderUid === me.uid,
    lastAt: msOf(chat.lastMessageAt) || msOf(chat.lastMessage?.at),
    unread: chat.unread?.[me.uid] || 0,
  };
}

export function activePairId() {
  return active?.id || null;
}

// قايمة الأصحاب بتسجّل هنا عشان تتحدّث لما المعاينات أو العدادات تتغير
export function onChatsChanged(fn) {
  chatListeners.add(fn);
}

function notifyChats() {
  for (const fn of chatListeners) fn();
}

export function startDirectChats(info) {
  if (started) return;
  started = true;
  me = info;
  wireComposer();
  startPresence();

  // كل المحادثات اللي أنا عضو فيها
  const q = query(collection(db, "chats"), where("members", "array-contains", me.uid));
  onSnapshot(
    q,
    (snap) => {
      chats.clear();
      snap.forEach((d) => chats.set(d.id, d.data()));
      const total = [...chats.values()].reduce((sum, c) => sum + (c.unread?.[me.uid] || 0), 0);
      // رسالة جديدة والتبويب مش ظاهر: صوت خفيف (من غير أول تحميل)
      if (!firstChatSnapshot && total > totalUnread && document.hidden) playBeep();
      firstChatSnapshot = false;
      totalUnread = total;
      updateTitle();
      notifyChats();
      maybeMarkRead();
    },
    () => {} // الأخطاء بتظهر في قايمة الأصحاب
  );
}

// ====== الصوت والعنوان ======
function updateTitle() {
  document.title = totalUnread > 0 && document.hidden ? `(${totalUnread}) ${baseTitle}` : baseTitle;
}

// المتصفح بيمنع الصوت غير بعد ضغطة من المستخدم، فبنفتح الصوت أول ما يضغط
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch {
    // المتصفح مش بيدعم الصوت، مفيش مشكلة
  }
}
document.addEventListener("pointerdown", unlockAudio, { once: true });

function playBeep() {
  try {
    if (!audioCtx) return;
    const t = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, t);
    osc.frequency.exponentialRampToValueAtTime(660, t + 0.15);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.08, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + 0.22);
  } catch {
    // لو الصوت اتقفل، مفيش مشكلة
  }
}

// ====== الحضور: آخر ظهور ======
function startPresence() {
  const beat = () => {
    if (document.hidden) return;
    updateDoc(doc(db, "users", me.username), { lastSeen: serverTimestamp() }).catch(() => {});
  };
  beat();
  setInterval(beat, BEAT_MS);
  document.addEventListener("visibilitychange", () => {
    updateTitle();
    if (!document.hidden) {
      beat();
      maybeMarkRead();
    }
  });
}

// ====== فتح المحادثة ======
export async function openChat(friend) {
  const id = pairIdFor(me.uid, friend.uid);
  if (active && active.id === id) {
    showChatView();
    return;
  }

  cancelRecording();
  closeSubscriptions();
  const cur = {
    id,
    friend,
    msgUnsub: null,
    unsubs: [],
    tick: null,
    liveLimit: PAGE,
    hasMore: false,
    messages: [],
    shown: new Set(),
    loaded: false,
    friendState: {},
    friendLastSeen: 0,
    editing: null,
    replyTo: null,
    lastSentAt: 0,
    lastTypingWrite: 0,
    markedAt: 0,
    readTimer: null,
    readIncomingMs: 0, // وقت آخر رسالة من صاحبي اتعلّمت مقروءة (بوقت السيرفر، فمفيش مشكلة ساعة الجهاز)
    older: false,
    draft: null, // الكلام اللي كان مكتوب قبل ما نبدأ تعديل، بيرجع بعد ما نخلص
    forceBottom: true,
    prevHeight: undefined,
  };
  active = cur;
  showChatView();
  setHeader();
  $("msg-input").value = "";
  $("send-error").textContent = "";
  $("chat-note").textContent = "";
  clearBar();
  autosize();
  notifyChats();

  try {
    await ensureChat(friend);
  } catch (error) {
    if (active === cur) $("send-error").textContent = friendlyError(error, "مش قادر أفتح المحادثة، جرب تاني");
    return;
  }
  if (active !== cur) return;

  subscribeMessages(cur);
  subscribeFriendState(cur);
  subscribePresence(cur);
  cur.tick = setInterval(renderStatus, 2000);
}

// المحادثة بتتعمل أول مرة بس، وبنشيكها قبل ما نسمع الرسايل
async function ensureChat(friend) {
  const id = pairIdFor(me.uid, friend.uid);
  const ref = doc(db, "chats", id);
  const snap = await getDoc(ref);
  if (snap.exists()) return;

  const members = [me.uid, friend.uid].sort();
  try {
    await setDoc(ref, {
      type: "direct",
      members,
      memberUsernames: members.map((uid) => (uid === me.uid ? me.username : friend.username)),
      createdBy: me.uid,
      createdAt: serverTimestamp(),
      lastMessage: null,
      lastMessageAt: null,
      unread: { [me.uid]: 0, [friend.uid]: 0 },
    });
  } catch (error) {
    // ممكن الصاحب يكون عمل المحادثة في نفس اللحظة: لو موجودة دلوقتي كده تمام
    const again = await getDoc(ref);
    if (!again.exists()) throw error;
  }
}

function closeSubscriptions() {
  // أي رسالة صوتية شغّالة بتقف لما نقفل المحادثة أو نفتح غيرها
  stopVoicePlayback();
  if (!active) return;
  active.msgUnsub?.();
  active.unsubs.forEach((unsub) => unsub());
  clearInterval(active.tick);
  clearTimeout(active.readTimer);
}

function closeChat() {
  cancelRecording();
  closeSubscriptions();
  active = null;
  closeMenu();
  clearBar();
  $("chat-view").classList.add("hidden");
  $("chat-empty").classList.remove("hidden");
  setLayoutOpen(false);
  notifyChats();
}

function showChatView() {
  $("chat-empty").classList.add("hidden");
  $("chat-view").classList.remove("hidden");
  setLayoutOpen(true);
}

// على الموبايل: القايمة بتتخبّي وتظهر المحادثة مكانها
function setLayoutOpen(open) {
  document.querySelector(".layout")?.classList.toggle("chat-open", open);
}

function setHeader() {
  const friend = active.friend;
  $("chat-name").textContent = friend.name;
  $("chat-avatar").replaceChildren(avatarNode(friend.name, friend.color, friend.photoURL));
}

// ====== الرسايل ======
function subscribeMessages(cur) {
  cur.msgUnsub?.();
  const q = query(
    collection(db, "chats", cur.id, "messages"),
    orderBy("createdAt", "desc"),
    limit(cur.liveLimit)
  );
  cur.msgUnsub = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snap) => {
      if (active !== cur) return;
      cur.hasMore = snap.size >= cur.liveLimit;
      cur.messages = snap.docs
        .map((d) => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }), pending: d.metadata.hasPendingWrites }))
        .reverse();
      renderMessages();
      cur.older = false;
      cur.loaded = true;
      maybeMarkRead();
    },
    (error) => {
      if (active === cur) $("chat-note").textContent = friendlyError(error, "مش قادر أحمّل الرسايل، جرب تاني");
    }
  );
}

function loadOlder() {
  const cur = active;
  if (!cur || !cur.hasMore) return;
  cur.liveLimit += PAGE;
  // الرسايل القديمة دي مش جديدة، فمتتعملهاش حركة الدخول
  cur.older = true;
  // بنفتكر ارتفاع الرسايل قبل التحميل عشان نفضل واقفين على نفس الرسالة
  cur.prevHeight = $("chat-messages").scrollHeight;
  subscribeMessages(cur);
}

function renderMessages() {
  const cur = active;
  if (!cur) return;
  const box = $("chat-messages");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  $("load-older").classList.toggle("hidden", !cur.hasMore);

  const visible = cur.messages.filter((m) => !(m.deletedFor || []).includes(me.uid));
  const nodes = [];
  if (visible.length === 0 && cur.loaded) {
    const empty = document.createElement("p");
    empty.className = "chat-note";
    empty.textContent = `ابدأ الكلام مع ${cur.friend.name}، أول رسالة هتظهر هنا`;
    nodes.push(empty);
  }

  let lastDay = "";
  for (const m of visible) {
    const day = dayLabel(m.createdAt?.toDate ? m.createdAt.toDate() : new Date());
    if (day !== lastDay) {
      const sep = document.createElement("div");
      sep.className = "day-sep";
      sep.textContent = day;
      nodes.push(sep);
      lastDay = day;
    }
    nodes.push(bubble(m, cur));
  }
  $("chat-list").replaceChildren(...nodes);

  if (cur.prevHeight !== undefined) {
    box.scrollTop += box.scrollHeight - cur.prevHeight;
    cur.prevHeight = undefined;
  } else if (atBottom || cur.forceBottom) {
    box.scrollTop = box.scrollHeight;
  }
  cur.forceBottom = false;
}

function bubble(m, cur) {
  const mine = m.senderUid === me.uid;
  const row = document.createElement("div");
  row.className = `msg-row ${mine ? "mine" : "theirs"}`;
  // الحركة بتتعمل للرسالة الجديدة بس، مش لكل الرسايل كل مرة
  if (cur.loaded && !cur.older && !cur.shown.has(m.id)) row.classList.add("enter");
  cur.shown.add(m.id);

  const box = document.createElement("div");
  box.className = m.deletedAll ? "msg deleted" : "msg";
  // الرسالة المتمسحة عند الجميع مفيش عليها قايمة
  if (!m.deletedAll) {
    box.tabIndex = 0;
    box.setAttribute("role", "button");
    box.addEventListener("click", () => openMenu(m));
    box.addEventListener("keydown", (e) => {
      // بس لو الفوكس على الرسالة نفسها، مش على زرار التشغيل جواها
      if (e.key === "Enter" && e.target === box) openMenu(m);
    });
  }

  if (m.replyTo) {
    const quote = document.createElement("div");
    quote.className = "reply-quote";
    const who = document.createElement("div");
    who.className = "who";
    who.textContent = m.replyTo.senderUid === me.uid ? "أنت" : cur.friend.name;
    const snip = document.createElement("div");
    snip.className = "snip";
    // لو الرسالة اللي اتردّ عليها اتمسحت عند الجميع، منعرضش نصها
    const orig = cur.messages.find((x) => x.id === m.replyTo.id);
    snip.textContent = orig?.deletedAll ? "الرسالة دي اتمسحت" : m.replyTo.text;
    quote.append(who, snip);
    box.append(quote);
  }

  const text = document.createElement("div");
  text.className = m.deletedAll ? "txt deleted-txt" : "txt";
  text.textContent = m.deletedAll ? "🚫 الرسالة دي اتمسحت" : m.text;

  const foot = document.createElement("div");
  foot.className = "foot";
  if (m.editedAt) {
    const edited = document.createElement("span");
    edited.textContent = "معدّلة";
    foot.append(edited);
  }
  const time = document.createElement("span");
  time.textContent = m.createdAt?.toDate ? clockLabel(m.createdAt.toDate()) : "";
  foot.append(time);
  if (mine) foot.append(tickNode(m, cur));

  // الرسالة الصوتية بتتعرض بمشغّل بدل النص
  const body = m.audio && !m.deletedAll ? voiceNode(m.id, m.audio, mine) : text;
  box.append(body, foot);
  row.append(box);
  return row;
}

// علامة الحالة على رسالتي: ✓ اتبعتت، ✓✓ اتسلّمت، ✓✓ ملونة اتقرت
function tickNode(m, cur) {
  const created = msOf(m.createdAt);
  const readAt = msOf(cur.friendState.lastReadAt);
  let status = "delivered";
  if (m.pending) status = "pending";
  else if (created && readAt >= created) status = "read";

  const tick = document.createElement("span");
  tick.className = `tick ${status}`;
  tick.textContent = status === "pending" ? "✓" : "✓✓";
  tick.title = STATUS_LABEL[status];
  tick.setAttribute("aria-label", STATUS_LABEL[status]);
  return tick;
}

// ====== حالة الصاحب: كتابة، وحضور، وقراءة ======
function subscribeFriendState(cur) {
  cur.unsubs.push(
    onSnapshot(
      doc(db, "chats", cur.id, "state", cur.friend.uid),
      (snap) => {
        if (active !== cur) return;
        cur.friendState = snap.exists() ? snap.data() : {};
        renderMessages();
        renderStatus();
      },
      () => {}
    )
  );
}

function subscribePresence(cur) {
  cur.unsubs.push(
    onSnapshot(
      doc(db, "users", cur.friend.username),
      (snap) => {
        if (active !== cur) return;
        const data = snap.data() || {};
        // الاسم والصورة بيتحدّثوا لو صاحبك غيّرهم
        cur.friend = {
          ...cur.friend,
          name: data.displayName || cur.friend.username,
          photoURL: data.photoURL || null,
          color: data.avatarColor || cur.friend.color,
        };
        cur.friendLastSeen = msOf(data.lastSeen);
        setHeader();
        renderStatus();
      },
      () => {}
    )
  );
}

function renderStatus() {
  const cur = active;
  if (!cur) return;
  const el = $("chat-status");
  const typingAt = msOf(cur.friendState.typingAt);
  if (typingAt && Date.now() - typingAt < TYPING_MS) {
    const dots = document.createElement("span");
    dots.className = "typing-dots";
    dots.innerHTML = "<i></i><i></i><i></i>";
    el.className = "sub typing";
    el.replaceChildren(document.createTextNode("بيكتب الآن"), dots);
  } else {
    el.className = "sub";
    el.textContent = presenceText(cur.friendLastSeen);
  }
}

function presenceText(ms) {
  if (!ms) return "";
  if (Date.now() - ms < ONLINE_MS) return "متصل الآن";
  const date = new Date(ms);
  return `آخر ظهور ${dayLabel(date)} ${clockLabel(date)}`;
}

// بنبعت إننا بنكتب، ونوقف الإشارة لما الخانة تفضى أو نبعت
function onTyping() {
  autosize();
  const cur = active;
  if (!cur) return;
  if (!$("msg-input").value.trim()) {
    stopTyping();
    return;
  }
  const now = Date.now();
  if (now - cur.lastTypingWrite > 2500) {
    cur.lastTypingWrite = now;
    setMyState({ typingAt: serverTimestamp() });
  }
}

function stopTyping() {
  const cur = active;
  if (!cur || !cur.lastTypingWrite) return;
  cur.lastTypingWrite = 0;
  setMyState({ typingAt: null });
}

// حالتي في المحادثة: آخر قراءة، وكتابة. بيتكتب بس في مستندي أنا
function setMyState(fields) {
  const cur = active;
  if (!cur) return;
  setDoc(doc(db, "chats", cur.id, "state", me.uid), fields, { merge: true }).catch(() => {});
}

// بنعلّم الرسايل مقروءة لو المحادثة ظاهرة ولسه فيها رسايل ما اتقريتش
function maybeMarkRead() {
  const cur = active;
  if (!cur || document.hidden || cur.messages.length === 0) return;

  const lastIncoming = [...cur.messages].reverse().find((m) => m.senderUid !== me.uid);
  const incomingMs = msOf(lastIncoming?.createdAt);
  const unread = chats.get(cur.id)?.unread?.[me.uid] || 0;
  if (!(unread > 0 || incomingMs > cur.readIncomingMs)) return;

  const now = Date.now();
  if (now - cur.markedAt < 1500) {
    // لو اتعلّمت قبل الوقت ده، بنستنى الباقي ونجرب تاني عشان الرسالة متفضلش غير مقروءة
    clearTimeout(cur.readTimer);
    cur.readTimer = setTimeout(maybeMarkRead, 1500 - (now - cur.markedAt));
    return;
  }
  cur.markedAt = now;
  cur.readIncomingMs = Math.max(cur.readIncomingMs, incomingMs);
  setMyState({ lastReadAt: serverTimestamp() });
  if (unread > 0) {
    updateDoc(doc(db, "chats", cur.id), { [`unread.${me.uid}`]: 0 }).catch(() => {});
  }
}

// ====== الكتابة والإرسال ======
function wireComposer() {
  const input = $("msg-input");
  $("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    sendOrSave();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendOrSave();
    }
  });
  input.addEventListener("input", onTyping);
  input.addEventListener("blur", stopTyping);

  $("chat-back").addEventListener("click", closeChat);
  $("mic-btn").classList.toggle("hidden", !voiceSupported());
  $("mic-btn").addEventListener("click", beginRecording);
  $("rec-send").addEventListener("click", () => finishRecording(true));
  $("rec-cancel").addEventListener("click", () => finishRecording(false));
  $("bar-cancel").addEventListener("click", clearBar);
  $("load-older").addEventListener("click", loadOlder);

  $("act-reply").addEventListener("click", () => {
    const m = menuMsg;
    closeMenu();
    if (m) startReply(m);
  });
  $("act-edit").addEventListener("click", () => {
    const m = menuMsg;
    closeMenu();
    if (m) startEdit(m);
  });
  $("act-delete").addEventListener("click", () => {
    const m = menuMsg;
    closeMenu();
    if (m) deleteForMe(m);
  });
  $("act-delete-all").addEventListener("click", () => {
    const m = menuMsg;
    closeMenu();
    if (m) deleteForAll(m);
  });
  $("act-close").addEventListener("click", closeMenu);
  $("msg-menu").addEventListener("click", (e) => {
    if (e.target.id === "msg-menu") closeMenu();
  });
}

// ====== الرسايل الصوتية ======
function previewOf(m) {
  return m.audio ? VOICE_LABEL : snippet(m.text);
}

function setRecording(on) {
  $("composer").classList.toggle("recording", on);
}

async function beginRecording() {
  const cur = active;
  if (!cur || recording || starting) return;
  if (cur.editing) {
    $("send-error").textContent = "خلّص التعديل الأول";
    return;
  }
  $("send-error").textContent = "";
  starting = true;
  try {
    const rec = await startRecording({
      onTick: (sec) => {
        $("rec-time").textContent = fmtDuration(sec);
      },
      onLimit: () => finishRecording(true),
    });
    // لو المحادثة اتقفلت وإحنا مستنيين إذن الميكروفون، بنلغي التسجيل فوراً
    if (active !== cur) {
      rec.cancel();
      return;
    }
    recording = { cur, rec };
    $("rec-time").textContent = "0:00";
    setRecording(true);
  } catch (error) {
    $("send-error").textContent = friendlyError(error, "مقدرتش أبدأ التسجيل، جرب تاني");
  } finally {
    starting = false;
  }
}

// بيوقف التسجيل. send=true بيبعته، وfalse بيلغيه
async function finishRecording(send) {
  const current = recording;
  if (!current) return;
  recording = null;
  setRecording(false);
  if (!send) {
    current.rec.cancel();
    return;
  }
  const { cur, rec } = current;
  try {
    const result = await rec.stop();
    if (active !== cur) return; // المحادثة اتقفلت أثناء التسجيل
    const audio = await voicePayload(result);
    if (active !== cur) return;
    sendNew(cur, "", audio);
  } catch (error) {
    if (active === cur) $("send-error").textContent = friendlyError(error, "الرسالة الصوتية مش راحت، جرب تاني");
  }
}

function cancelRecording() {
  if (recording) finishRecording(false);
}

function autosize() {
  const input = $("msg-input");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
}

function sendOrSave() {
  const cur = active;
  if (!cur) return;
  const err = $("send-error");
  const text = $("msg-input").value.trim();
  err.textContent = "";

  // منع الإرسال الفاضي
  if (!text) return;
  if (text.length > MAX_LEN) {
    err.textContent = `الرسالة طويلة، الحد ${MAX_LEN} حرف`;
    return;
  }
  // التعديل مالوش حكم الاستنى، بس الرسايل الجديدة لازم يكون بينها ثانية
  if (cur.editing) {
    saveEdit(cur, text);
    return;
  }
  const now = Date.now();
  if (now - cur.lastSentAt < SEND_GAP_MS) {
    err.textContent = "استنى ثانية قبل ما تبعت تاني";
    return;
  }
  cur.lastSentAt = now;
  sendNew(cur, text);
}

async function sendNew(cur, text, audio = null) {
  const input = $("msg-input");
  const replyTo = cur.replyTo;
  // الرسالة الصوتية مش بتمسح الكلام اللي متكتب في الخانة
  if (!audio) input.value = "";
  clearBar();
  autosize();
  stopTyping();
  cur.forceBottom = true;

  try {
    // الرسالة والعداد بيتكتبوا مع بعض: لو واحد فشل الاتنين يفشلوا
    const batch = writeBatch(db);
    const msgRef = doc(collection(db, "chats", cur.id, "messages"));
    batch.set(msgRef, {
      senderUid: me.uid,
      text,
      replyTo: replyTo ? { id: replyTo.id, text: replyTo.text, senderUid: replyTo.senderUid } : null,
      createdAt: serverTimestamp(),
      deletedFor: [],
      ...(audio ? { audio } : {}),
    });
    batch.update(doc(db, "chats", cur.id), {
      lastMessage: { id: msgRef.id, text: audio ? VOICE_LABEL : snippet(text), senderUid: me.uid, at: serverTimestamp() },
      lastMessageAt: serverTimestamp(),
      [`unread.${cur.friend.uid}`]: increment(1),
    });
    await batch.commit();
    notifyFriend(cur.friend.uid, audio ? "voice" : "message");
  } catch (error) {
    if (active === cur) {
      // نرجّع الكلام عشان ما يضيعش
      if (!input.value) input.value = text;
      if (replyTo) {
        cur.replyTo = replyTo;
        showBar(`رد على ${replyTo.senderUid === me.uid ? "نفسك" : cur.friend.name}`, replyTo.text);
      }
      autosize();
      $("send-error").textContent = friendlyError(error, "الرسالة مش راحت، جرب تاني");
    }
  }
}

async function saveEdit(cur, text) {
  const m = cur.editing;
  if (!m) return;
  // الكلام زي ما هو: مفيش داعي نحفظ
  if (text === m.text || Date.now() - (msOf(m.createdAt) || Date.now()) > EDIT_WINDOW_MS) {
    if (text !== m.text) $("send-error").textContent = "انتهت مهلة التعديل (15 دقيقة)";
    clearBar();
    return;
  }

  stopTyping();
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "chats", cur.id, "messages", m.id), { text, editedAt: serverTimestamp() });
    // لو دي آخر رسالة، المعاينة في قايمة الأصحاب بتتحدّث كمان
    if (isLastMessage(cur, m)) batch.update(doc(db, "chats", cur.id), { "lastMessage.text": snippet(text) });
    await batch.commit();
    // clearBar بترجّع الكلام اللي كان مكتوب قبل التعديل
    if (active === cur) clearBar();
  } catch (error) {
    $("send-error").textContent = friendlyError(error, "التعديل مش اتحفظ، جرب تاني");
  }
}

// ====== قايمة الرسالة: رد، تعديل، مسح لنفسي ======
function openMenu(m) {
  if (!active || m.deletedAll) return;
  menuMsg = m;
  const mine = m.senderUid === me.uid;
  const created = msOf(m.createdAt) || Date.now();
  // الرسالة الصوتية مالهاش تعديل (تتمسح بس)
  const canEdit = mine && !m.pending && !m.audio && Date.now() - created <= EDIT_WINDOW_MS;
  $("act-edit").classList.toggle("hidden", !canEdit);
  $("act-delete").classList.toggle("hidden", !!m.pending);
  // "امسحها عند الجميع" لرسايلي بس
  $("act-delete-all").classList.toggle("hidden", !(mine && !m.pending));
  $("msg-menu").classList.remove("hidden");
}

function closeMenu() {
  menuMsg = null;
  $("msg-menu").classList.add("hidden");
}

function startReply(m) {
  const cur = active;
  if (!cur) return;
  endEdit(cur); // لو كنا بنعدّل، الكلام ده ميتبعتش كرد
  cur.replyTo = { id: m.id, text: previewOf(m), senderUid: m.senderUid };
  showBar(`رد على ${m.senderUid === me.uid ? "نفسك" : cur.friend.name}`, cur.replyTo.text);
  $("msg-input").focus();
}

function startEdit(m) {
  const cur = active;
  if (!cur) return;
  // الكلام اللي كان مكتوب قبل التعديل بنحفظه عشان يرجع بعد ما نخلص
  if (!cur.editing) cur.draft = $("msg-input").value;
  cur.replyTo = null;
  cur.editing = m;
  const input = $("msg-input");
  input.value = m.text;
  autosize();
  showBar("بتعدّل رسالتك", snippet(m.text));
  input.focus();
}

async function deleteForMe(m) {
  const cur = active;
  if (!cur) return;
  if (!confirm("تمسح الرسالة دي عندك بس؟")) return;
  try {
    await updateDoc(doc(db, "chats", cur.id, "messages", m.id), { deletedFor: arrayUnion(me.uid) });
  } catch (error) {
    $("send-error").textContent = friendlyError(error, "مش قادر أمسح الرسالة، جرب تاني");
  }
}

// امسحها عند الجميع: النص بيتفضّى والرسالة بتفضل مكانها بعلامة "اتمسحت" عند الطرفين
async function deleteForAll(m) {
  const cur = active;
  if (!cur) return;
  if (!confirm("تمسحها عند الجميع؟ صاحبك هيشوف إنها اتمسحت")) return;
  try {
    const batch = writeBatch(db);
    // الصوت بيتشال مع الرسالة عشان ميفضلش مخزّن
    batch.update(
      doc(db, "chats", cur.id, "messages", m.id),
      m.audio ? { deletedAll: true, text: "", audio: null } : { deletedAll: true, text: "" }
    );
    if (isLastMessage(cur, m)) batch.update(doc(db, "chats", cur.id), { "lastMessage.text": "" });
    await batch.commit();
  } catch (error) {
    $("send-error").textContent = friendlyError(error, "مش قادر أمسح الرسالة دي عند الجميع، جرب تاني");
  }
}

// هل الرسالة دي آخر رسالة في المحادثة (عشان المعاينة تفضل مطابقة)
function isLastMessage(cur, m) {
  const last = chats.get(cur.id)?.lastMessage;
  if (!last) return false;
  // الرسايل القديمة متخزنش id، فبنقارن بالمرسل والنص
  return last.id ? last.id === m.id : last.senderUid === m.senderUid && last.text === m.text;
}

function showBar(label, text) {
  $("bar-label").textContent = label;
  $("bar-text").textContent = text;
  $("bar").classList.remove("hidden");
}

// بنخرج من وضع التعديل، ونرجّع الكلام اللي كان مكتوب قبله
function endEdit(cur) {
  if (!cur.editing) return;
  $("msg-input").value = cur.draft || "";
  cur.draft = null;
  cur.editing = null;
  autosize();
}

// بتلغي الرد أو التعديل الجاري
function clearBar() {
  const cur = active;
  if (cur) {
    endEdit(cur);
    cur.replyTo = null;
  }
  $("bar").classList.add("hidden");
  $("bar-label").textContent = "";
  $("bar-text").textContent = "";
}
