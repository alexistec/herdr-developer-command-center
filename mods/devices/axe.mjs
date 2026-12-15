// Devices — the optional "Live (AXe)" iOS backend (M3.4) and iOS control (M3.5). No side effects;
// used by the mod (QuickJS: gestures from the pointer) and by the helper (Node: checking what the
// mod sent, and the exact AXe command lines).
//
// AXe v2.2.0 only (axe-manifest.json: every file's SHA-256, the signing team), from a private
// folder, always under axe-nonet.sb (no IP networking). Only these AXe commands are ever run:
//   stream-video --format raw --fps 5|8 --scale 0.5     the picture (length-prefixed JPEGs)
//   tap / swipe / touch --down --up / button home       the four gestures, from the events below
//   describe-ui                                          read-only: is the app on show landscape?
// Nothing else: no clipboard, no typing, no batch, no remote, no agent, no recording, no lock.
//
// Events the mod writes (each checked again by the helper, anything else refused):
//   {t: "tap",   x, y, w, h, g}                 x, y in the upright picture's pixels; w×h its size
//   {t: "press", x, y, w, h, g, ms}             long press, ms 500..5000
//   {t: "swipe", x, y, x2, y2, w, h, g, ms}     ms 100..2000
//   {t: "button", b: "home", g}
//   {t: "rotate", g}                            the next orientation (Apple's devicectl, Xcode 27)
// g = the picture's geometry generation: it changes with the orientation, so a gesture aimed at
// the picture before a turn is refused instead of landing somewhere else.

export const AXE_VERSION = "v2.2.0";
export const AXE_TEAM = "BR6WD3M6ZD";
// Under ~/Library/Application Support (install-axe.sh puts it there, 0700). Not on PATH.
export const AXE_SUBDIR = "Library/Application Support/herdr-devices/axe/v2.2.0";
export const IOS_RATES = [5, 8];       // what AXe's screenshot-based stream can keep up with
export const IOS_SCALE = 0.5;          // half resolution: a third of the memory, same frame rate
export const GESTURES_PENDING = 8;     // at most this many gestures wait; more are refused
export const TAP_SLOP_PT = 10;         // moved less than this: a tap or a long press, not a swipe
export const PRESS_MS = 500;           // held at least this long without moving: a long press

const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** Device orientation (devicectl) and whether the app on show is landscape -> how the picture turns. */
export function interfaceOrientation(device, appLandscape, current = "portrait") {
  if (!appLandscape) return "portrait";
  if (device === "landscapeLeft" || device === "landscapeRight") return device;
  // Device upright, app still landscape: the app has yet to turn back (keep what is shown), or it
  // is landscape-only, which iOS shows as with the device turned left (UI landscapeRight).
  return current !== "portrait" ? current : "landscapeLeft";
}
/** FFmpeg's transpose for an upright picture: 2 = 90° counterclockwise, 1 = 90° clockwise. */
export const TRANSPOSE = { portrait: null, landscapeLeft: 2, landscapeRight: 1 };
export const NEXT_ORIENTATION = { portrait: "landscapeLeft", landscapeLeft: "landscapeRight", landscapeRight: "portrait" };

/** The size in points of the screen as the app sees it, from AXe's portrait size. */
export function pointsFor(orientation, portrait) {
  if (!(portrait?.width > 0 && portrait?.height > 0)) return null;
  return orientation === "portrait" ? { width: portrait.width, height: portrait.height } : { width: portrait.height, height: portrait.width };
}

/** `axe displays` -> the main display's size in points, portrait: {width, height, scale}. */
export function parseDisplays(text) {
  const m = /(\d+(?:\.\d+)?)\s*[×x]\s*(\d+(?:\.\d+)?)\s*pt\s*@(\d)x/.exec(String(text ?? ""));
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  return { width: Math.min(a, b), height: Math.max(a, b), scale: Number(m[3]) };
}

/** `axe describe-ui` -> is the application on show landscape (its frame wider than tall)? */
export function appIsLandscape(text) {
  let d = null;
  try { d = JSON.parse(text); } catch { return null; }
  const root = Array.isArray(d) ? d[0] : d;
  const f = root?.frame;
  return f && f.width > 0 && f.height > 0 ? f.width > f.height : null;
}

/**
 * A finished pointer gesture in the picture -> one event. `down`, `up`: {x, y} picture pixels;
 * `frame`: the picture's size; `pts`: the screen in points as shown; `ms`: how long it was held.
 */
export function gestureFrom(down, up, ms, frame, pts, g) {
  if (!down || !up || !(frame?.width > 0) || !(pts?.width > 0)) return null;
  const k = pts.width / frame.width;
  const dist = Math.hypot((up.x - down.x) * k, (up.y - down.y) * k);
  const base = { x: down.x, y: down.y, w: frame.width, h: frame.height, g };
  if (dist < TAP_SLOP_PT) return ms >= PRESS_MS ? { t: "press", ...base, ms: Math.min(5000, Math.round(ms)) } : { t: "tap", ...base };
  return { t: "swipe", ...base, x2: up.x, y2: up.y, ms: Math.max(100, Math.min(2000, Math.round(ms))) };
}

/** The helper's check of one event: the picture's size now and its geometry generation. */
export function validIosEvent(e, frame, g) {
  if (!e || typeof e !== "object" || e.g !== g || !int(g, 0, 1e9)) return false;
  const keys = Object.keys(e).length;
  const pos = (x, y) => Boolean(frame) && e.w === frame.width && e.h === frame.height && int(x, 0, e.w - 1) && int(y, 0, e.h - 1);
  if (e.t === "tap") return keys === 6 && pos(e.x, e.y);
  if (e.t === "press") return keys === 7 && pos(e.x, e.y) && int(e.ms, 500, 5000);
  if (e.t === "swipe") return keys === 9 && pos(e.x, e.y) && pos(e.x2, e.y2) && int(e.ms, 100, 2000);
  if (e.t === "button") return keys === 3 && e.b === "home";
  if (e.t === "rotate") return keys === 2;
  return false;
}

/** A valid gesture -> AXe's arguments (after the binary), positions in points, two decimals. */
export function axeArgs(e, frame, pts, udid) {
  const k = pts.width / frame.width;
  const p = (v) => String(Math.round((v + 0.5) * k * 100) / 100); // the pixel's centre
  if (e.t === "tap") return ["tap", "-x", p(e.x), "-y", p(e.y), "--udid", udid];
  if (e.t === "press") return ["touch", "-x", p(e.x), "-y", p(e.y), "--down", "--up", "--delay", String(e.ms / 1000), "--udid", udid];
  if (e.t === "swipe") return ["swipe", "--start-x", p(e.x), "--start-y", p(e.y), "--end-x", p(e.x2), "--end-y", p(e.y2), "--duration", String(e.ms / 1000), "--udid", udid];
  if (e.t === "button") return ["button", "home", "--udid", udid];
  return null;
}

/** AXe's raw video: each picture is a 4-byte big-endian length, then that many bytes of JPEG. */
export class RawFrames {
  constructor(max = 16 << 20) { this.buf = new Uint8Array(0); this.max = max; }
  feed(chunk) {
    const b = new Uint8Array(this.buf.length + chunk.length);
    b.set(this.buf, 0); b.set(chunk, this.buf.length);
    const out = [];
    let o = 0;
    while (b.length - o >= 4) {
      const n = ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
      if (n < 4 || n > this.max) throw new Error(`bad frame length ${n}`);
      if (b.length - o - 4 < n) break;
      const j = b.subarray(o + 4, o + 4 + n);
      if (j[0] !== 0xff || j[1] !== 0xd8) throw new Error("not a JPEG frame");
      out.push(j);
      o += 4 + n;
    }
    this.buf = b.slice(o);
    return out;
  }
}
