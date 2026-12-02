// الرسايل الصوتية: تسجيل من الميكروفون، ومشغّل جوه الرسالة.
// الصوت بيتخزن جوه مستند الرسالة نفسها (base64)، فمحتاجين بس Firestore (من غير Storage).
import { AppError } from "./firebase.js";

export const VOICE_LABEL = "🎤 رسالة صوتية";
export const VOICE_MAX_SEC = 120; // دقيقتين بالكتير
const VOICE_MIN_SEC = 1;
const BITRATE = 24000; // كلام واضح بحجم صغير
const MAX_B64 = 600000; // حد آمن تحت حد Firestore (1MB للمستند كله). القواعد بتتأكد منه برضه
const MIME_OPTIONS = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

export const voiceSupported = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

export function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// بيبدأ التسجيل. onTick بتتنده كل ربع ثانية، وonLimit بتتنده مرة واحدة لما نوصل للحد
export async function startRecording({ onTick, onLimit }) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    throw new AppError("لازم تسمح للموقع يستخدم الميكروفون عشان تسجّل");
  }

  const mime = MIME_OPTIONS.find((t) => MediaRecorder.isTypeSupported(t)) || "";
  let recorder;
  try {
    recorder = new MediaRecorder(stream, {
      audioBitsPerSecond: BITRATE,
      ...(mime ? { mimeType: mime } : {}),
    });
  } catch {
    stream.getTracks().forEach((t) => t.stop()); // نقفل الميكروفون عشان ميفضلش شغال
    throw new AppError("المتصفح ده مش بيسجّل صوت، جرب متصفح تاني");
  }
  const chunks = [];
  recorder.addEventListener("dataavailable", (e) => {
    if (e.data.size) chunks.push(e.data);
  });
  const startedAt = Date.now();
  recorder.start(1000);

  let limitHit = false;
  const timer = setInterval(() => {
    const sec = (Date.now() - startedAt) / 1000;
    onTick?.(sec);
    if (sec >= VOICE_MAX_SEC && !limitHit) {
      limitHit = true;
      onLimit?.();
    }
  }, 250);

  const release = () => {
    clearInterval(timer);
    stream.getTracks().forEach((t) => t.stop());
  };

  return {
    // بيوقف التسجيل ويرجّع الصوت: { blob, mime, duration }
    stop() {
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return; // ممكن يتنده مرتين (stop وبعدها error)
          done = true;
          release();
          const type = recorder.mimeType || mime || "audio/webm";
          resolve({
            blob: new Blob(chunks, { type }),
            mime: type,
            duration: Math.round((Date.now() - startedAt) / 1000),
          });
        };
        if (recorder.state === "inactive") {
          finish();
        } else {
          // لو المسجّل وقع وهو بيقفل، الزرار مينفعش يفضل مستني للأبد
          recorder.addEventListener("error", finish, { once: true });
          recorder.addEventListener("stop", finish, { once: true });
          recorder.stop();
        }
      });
    },
    // بيوقف التسجيل ويرميه من غير ما يتبعت
    cancel() {
      release();
      if (recorder.state !== "inactive") recorder.stop();
    },
  };
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new AppError("مقدرتش أجهز التسجيل، جرب تاني"));
    reader.readAsDataURL(blob);
  });
}

// بيجهّز التسجيل للإرسال، ويرمي خطأ بالعربي لو مش مناسب
export async function voicePayload({ blob, mime, duration }) {
  if (duration < VOICE_MIN_SEC) throw new AppError("التسجيل قصير أوي، سجّل تاني وخلّيه أطول شوية");
  const data = await blobToBase64(blob);
  if (!data) throw new AppError("التسجيل فاضي، جرب تاني");
  if (data.length > MAX_B64) throw new AppError("التسجيل طويل أوي، سجّل أقصر");
  return { mime, data, duration: Math.min(duration, VOICE_MAX_SEC) };
}

// ====== المشغّل ======
// حالة كل رسالة صوتية بالـ id بتاعها. كده التشغيل بيفضل ماشي لما الشات يتعاد رسمه
// (كل تحديث من Firestore بيعمل عناصر جديدة للرسايل)
const states = new Map(); // id -> { id, audio, player, playing, failed, pos, ui }
let playingId = null; // الرسالة اللي شغّالة دلوقتي (واحدة بس في نفس الوقت)

function stateOf(id, audio) {
  let st = states.get(id);
  if (!st) {
    st = { id, audio, player: null, playing: false, failed: false, pos: 0, ui: null };
    states.set(id, st);
  }
  return st;
}

// بترسم الزرار والشريط والمدة من الحالة
function paint(st) {
  const ui = st.ui;
  if (!ui) return;
  ui.btn.textContent = st.playing ? "❚❚" : "▶";
  ui.btn.setAttribute("aria-label", st.playing ? "وقّف الرسالة الصوتية" : "شغّل الرسالة الصوتية");
  const total = st.audio.duration || 1;
  ui.fill.style.width = `${Math.min(100, (st.pos / total) * 100)}%`;
  ui.time.textContent = st.failed ? "مقدرتش أشغّلها" : fmtDuration(st.pos > 0 ? st.pos : st.audio.duration);
}

// بيوقف التشغيل ويرجّع الحالة لوقفة
function halt(st) {
  st.player?.pause();
  st.playing = false;
  if (playingId === st.id) playingId = null;
  paint(st);
}

function makePlayer(st) {
  const player = new Audio(`data:${st.audio.mime};base64,${st.audio.data}`);
  player.addEventListener("timeupdate", () => {
    st.pos = player.currentTime;
    paint(st);
  });
  player.addEventListener("ended", () => {
    st.pos = 0;
    halt(st);
  });
  player.addEventListener("error", () => {
    st.player = null; // الضغطة الجاية بتعمل مشغّل جديد
    st.failed = true;
    halt(st);
  });
  return player;
}

function toggle(st) {
  if (st.playing) {
    halt(st);
    return;
  }
  // واحدة بس شغّالة: لو فيه غيرها بتقف
  if (playingId && playingId !== st.id) {
    const other = states.get(playingId);
    if (other) halt(other);
  }
  if (!st.player) st.player = makePlayer(st);
  st.failed = false;
  st.playing = true;
  playingId = st.id;
  paint(st);
  st.player.play().catch((error) => {
    if (error?.name === "AbortError") return; // وقّفناه قبل ما يبدأ، ده مش خطأ
    st.failed = true;
    st.player = null;
    halt(st);
  });
}

// بيوقف أي تشغيل شغّال ويفضّي الحالات (بنناديها لما المحادثة تتقفل أو تتفتح محادثة تانية)
export function stopVoicePlayback() {
  const st = playingId ? states.get(playingId) : null;
  if (st) halt(st);
  states.clear();
  playingId = null;
}

// الرسالة الصوتية: زرار تشغيل، وشريط تقدّم، والمدة
export function voiceNode(id, audio, mine) {
  const st = stateOf(id, audio);
  const wrap = document.createElement("div");
  wrap.className = mine ? "voice mine" : "voice";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "voice-btn";

  const track = document.createElement("div");
  track.className = "voice-track";
  const fill = document.createElement("div");
  fill.className = "voice-fill";
  track.append(fill);

  const time = document.createElement("span");
  time.className = "voice-time";
  wrap.append(btn, track, time);

  // العنصر ده هو اللي بيتعرض دلوقتي، فالحالة بتتحدّث عليه
  st.ui = { btn, fill, time };
  paint(st);

  btn.addEventListener("click", (e) => {
    e.stopPropagation(); // الضغطة دي للتشغيل بس، مش لفتح قايمة الرسالة
    toggle(st);
  });
  return wrap;
}
