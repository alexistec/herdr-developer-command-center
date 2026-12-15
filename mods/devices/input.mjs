// Devices, Control mode (M2): what a click, a drag, the wheel or a key in the panel becomes on the
// phone. No side effects; used by the mod (QuickJS: mapping, the queue) and by the helper (Node:
// checking what the mod sent, and encoding it as scrcpy 3.3.4 control messages).
//
// Only these events exist. The mod writes them, the helper checks every field again and refuses
// anything else, so a file in the session folder can't make the phone do more than this:
//   {t: "touch", a: "down" | "move" | "up", x, y, w, h}      one finger; w×h = the picture's size
//   {t: "scroll", x, y, w, h, dx, dy}                         dx, dy in "notches", -16..16
//   {t: "key", k: <a name in KEYS>}                           pressed and released
//   {t: "text", s: <up to 300 bytes of UTF-8, no control characters>}

// scrcpy 3.3.4 control message types (ControlMessage.java), and the Android values used here.
export const MSG = { KEYCODE: 0, TEXT: 1, TOUCH: 2, SCROLL: 3 };
const KEY_DOWN = 0, KEY_UP = 1;
const TOUCH = { down: 0, up: 1, move: 2 };
const GENERIC_FINGER = 0xfffffffffffffffen; // -2: a plain finger on the touchscreen
export const TEXT_MAX = 300; // bytes; the server doesn't check, scrcpy's own client truncates

/** The only keys the phone can receive from the panel (Android KeyEvent codes). No power, no volume. */
export const KEYS = {
  back: 4, home: 3, recents: 187, enter: 66, del: 67, fdel: 112, tab: 61, esc: 111,
  up: 19, down: 20, left: 21, right: 22, pgup: 92, pgdn: 93, mhome: 122, mend: 123,
};

// GPUI key names -> KEYS. Anything not here types its character (key_char) or is left to Herdr.
const NAMED = {
  enter: "enter", backspace: "del", delete: "fdel", tab: "tab", escape: "esc",
  up: "up", down: "down", left: "left", right: "right", pageup: "pgup", pagedown: "pgdn", home: "mhome", end: "mend",
};

/**
 * A key pressed while Control has the keyboard -> an event for the phone, or null to leave it to
 * Herdr. Every chord with Cmd or Ctrl stays Herdr's (all of Herdr's shortcuts use one of them, or a
 * function key), and so do the function keys: no shortcut is taken away.
 */
export function keyEvent(e) {
  const m = e?.modifiers ?? {};
  if (m.platform || m.control || m.function) return null;
  const key = String(e?.key ?? "");
  if (/^f\d{1,2}$/.test(key)) return null;
  if (key === "tab" && m.shift) return null;
  if (NAMED[key]) return { t: "key", k: NAMED[key] };
  const s = typeof e?.key_char === "string" ? e.key_char : key === "space" ? " " : "";
  return cleanText(s) ? { t: "text", s: cleanText(s) } : null;
}

/** Text without control characters, cut to TEXT_MAX bytes of UTF-8 at a character boundary. */
export function cleanText(s) {
  let out = "", bytes = 0;
  for (const ch of String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "")) {
    const n = utf8Length(ch);
    if (bytes + n > TEXT_MAX) break;
    out += ch; bytes += n;
  }
  return out;
}
function utf8Length(ch) {
  const c = ch.codePointAt(0);
  return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
}

/**
 * A point in the drawn picture (element-relative, logical pixels) -> the phone's picture pixels.
 * `box`: the drawn size; `frame`: the picture's real size (what the phone sends). Outside -> null,
 * unless `clamp` (a drag that left the picture keeps going along its edge).
 */
export function toFrame(local, box, frame, clamp = false) {
  if (!(box?.width > 0 && box?.height > 0 && frame?.width > 0 && frame?.height > 0) || !local) return null;
  let { x, y } = local;
  if (!(Number.isFinite(x) && Number.isFinite(y))) return null;
  if (!clamp && (x < 0 || y < 0 || x >= box.width || y >= box.height)) return null;
  x = Math.min(Math.max(x, 0), box.width - 1e-9);
  y = Math.min(Math.max(y, 0), box.height - 1e-9);
  return {
    x: Math.min(frame.width - 1, Math.floor((x * frame.width) / box.width)),
    y: Math.min(frame.height - 1, Math.floor((y * frame.height) / box.height)),
    w: frame.width, h: frame.height,
  };
}

/** Wheel or trackpad -> notches (positive: towards the top / the left, as on Android). */
export function scrollNotches(e, pxPerNotch = 40) {
  const lines = e?.delta_lines, px = e?.delta ?? { x: 0, y: 0 };
  const dx = lines ? lines.x : px.x / pxPerNotch, dy = lines ? lines.y : px.y / pxPerNotch;
  const c = (v) => Math.max(-16, Math.min(16, Number.isFinite(v) ? v : 0));
  return { dx: c(dx), dy: c(dy) };
}

/**
 * What the mod has yet to hand to the helper. Moves of one drag are merged into the latest, and
 * scrolls at one point add up, so a slow write never builds a backlog; nothing else is merged.
 */
export class InputQueue {
  constructor(limit = 200) { this.items = []; this.limit = limit; this.seq = 0; }
  push(e) {
    const last = this.items[this.items.length - 1];
    if (last && e.t === "touch" && e.a === "move" && last.t === "touch" && last.a === "move") { this.items[this.items.length - 1] = e; return; }
    if (last && e.t === "scroll" && last.t === "scroll" && last.x === e.x && last.y === e.y && last.w === e.w && last.h === e.h) {
      last.dx = Math.max(-16, Math.min(16, last.dx + e.dx)); last.dy = Math.max(-16, Math.min(16, last.dy + e.dy)); return;
    }
    this.items.push(e);
    // A stuck queue (the helper gone): keep the newest, never grow without end.
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
  }
  take() { const out = this.items; this.items = []; return out; }
  clear() { this.items = []; }
  get size() { return this.items.length; }
}

const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/**
 * The helper's check of one event from the mod. `frame`: the size of the picture the phone is
 * sending now; a position for any other size is refused (the phone turned meanwhile), as the
 * server would refuse it too.
 */
export function validEvent(e, frame) {
  if (!e || typeof e !== "object") return false;
  const pos = () => Boolean(frame) && e.w === frame.width && e.h === frame.height && int(e.x, 0, e.w - 1) && int(e.y, 0, e.h - 1) && int(e.w, 1, 65535) && int(e.h, 1, 65535);
  if (e.t === "touch") return Object.keys(e).length === 6 && e.a in TOUCH && pos();
  if (e.t === "scroll") return Object.keys(e).length === 7 && pos() && [e.dx, e.dy].every((v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 16);
  if (e.t === "key") return Object.keys(e).length === 2 && Object.hasOwn(KEYS, e.k);
  if (e.t === "text") return Object.keys(e).length === 2 && typeof e.s === "string" && e.s.length > 0 && cleanText(e.s) === e.s;
  return false;
}

// --- scrcpy 3.3.4 control messages (ControlMessageReader.java), big-endian ---------------------------

function position(v, o, e) {
  v.setInt32(o, e.x); v.setInt32(o + 4, e.y); v.setUint16(o + 8, e.w); v.setUint16(o + 10, e.h);
}
const i16fp = (f) => Math.max(-32768, Math.min(32767, Math.round(f * 32768))); // Binary.i16FixedPointToFloat

/** One valid event -> the bytes for the control socket (a key is a press and a release). */
export function encode(e) {
  if (e.t === "touch") {
    const b = new Uint8Array(32), v = new DataView(b.buffer);
    v.setUint8(0, MSG.TOUCH); v.setUint8(1, TOUCH[e.a]); v.setBigUint64(2, GENERIC_FINGER);
    position(v, 10, e);
    v.setUint16(22, e.a === "up" ? 0 : 0xffff); // pressure 1.0 while down
    v.setInt32(24, 0); v.setInt32(28, 0); // no buttons: a finger, not a mouse
    return b;
  }
  if (e.t === "scroll") {
    const b = new Uint8Array(21), v = new DataView(b.buffer);
    v.setUint8(0, MSG.SCROLL); position(v, 1, e);
    v.setInt16(13, i16fp(e.dx / 16)); v.setInt16(15, i16fp(e.dy / 16)); v.setInt32(17, 0);
    return b;
  }
  if (e.t === "key") {
    const one = (action) => {
      const b = new Uint8Array(14), v = new DataView(b.buffer);
      v.setUint8(0, MSG.KEYCODE); v.setUint8(1, action); v.setInt32(2, KEYS[e.k]); v.setInt32(6, 0); v.setInt32(10, 0);
      return b;
    };
    const a = one(KEY_DOWN), z = one(KEY_UP), b = new Uint8Array(28);
    b.set(a, 0); b.set(z, 14);
    return b;
  }
  if (e.t === "text") {
    const s = new TextEncoder().encode(e.s), b = new Uint8Array(5 + s.length), v = new DataView(b.buffer);
    v.setUint8(0, MSG.TEXT); v.setUint32(1, s.length); b.set(s, 5);
    return b;
  }
  throw new Error("not an input event");
}

/**
 * What the phone sends back on the control socket (DeviceMessageWriter): with no clipboard
 * request ever sent, nothing is expected; anything that comes is read and dropped, never logged.
 * Returns how many bytes of `buf` are complete messages, or -1 for something unknown.
 */
export function deviceMessagesLength(buf) {
  let o = 0;
  for (;;) {
    if (o >= buf.length) return o;
    const type = buf[o];
    const need = (n) => (o + n <= buf.length ? n : null);
    let n = null;
    if (type === 0) { if (need(5) === null) return o; n = 5 + new DataView(buf.buffer, buf.byteOffset + o + 1, 4).getUint32(0); } // clipboard
    else if (type === 1) n = 9; // ack clipboard
    else if (type === 2) { if (need(5) === null) return o; n = 5 + new DataView(buf.buffer, buf.byteOffset + o + 3, 2).getUint16(0); } // uhid output
    else return -1;
    if (o + n > buf.length) return o;
    o += n;
  }
}
