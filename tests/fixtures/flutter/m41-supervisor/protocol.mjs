// Flutter (M4.1): the `flutter run --machine` protocol (flutter_tools/doc/daemon.md), the run
// arguments, and what may be logged. No side effects.
//
//   to Flutter    one line: [{"id":N,"method":"app.restart","params":{…}}]
//   from Flutter  one line: [{"event":"app.log","params":{…}}] or [{"id":N,"result":…}]; any
//                 other line is stray output (build tools, pub): logged, never obeyed.
import { DEVICE_ID } from "./discover.mjs";

/** The only methods the supervisor ever sends. No callServiceExtension, nothing else. */
export const METHODS = new Set(["app.restart", "app.stop", "app.detach", "daemon.shutdown", "daemon.version"]);

export function encode(id, method, params) {
  if (!METHODS.has(method)) throw new Error(`method not allowed: ${method}`);
  if (!Number.isSafeInteger(id) || id < 0) throw new Error("bad id");
  return `${JSON.stringify([params === undefined ? { id, method } : { id, method, params }])}\n`;
}

/** One line from Flutter: {messages:[…]} (protocol) or {text} (anything else). */
export function decodeLine(line) {
  const s = String(line ?? "").replace(/\r$/, "");
  const t = s.trim();
  if (t.startsWith("[{") && t.endsWith("}]")) {
    try {
      const v = JSON.parse(t);
      if (Array.isArray(v) && v.every((m) => m && typeof m === "object" && !Array.isArray(m))) return { messages: v };
    } catch { /* stray text that looks like JSON */ }
  }
  return { text: s };
}

/** Splits a byte stream into lines; a line longer than `max` is cut (and marked), never kept whole. */
export class Lines {
  constructor(onLine, max = 1 << 20) { this.onLine = onLine; this.max = max; this.buf = ""; this.cut = false; }
  push(chunk) {
    this.buf += String(chunk);
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (this.cut) { this.cut = false; continue; }
      this.onLine(line);
    }
    if (this.buf.length > this.max) { this.onLine(`${this.buf.slice(0, 2000)}… (line cut)`); this.buf = ""; this.cut = true; }
  }
  end() { if (this.buf && !this.cut) this.onLine(this.buf); this.buf = ""; }
}

// VM service and DevTools addresses carry an authentication code in their path
// (http://127.0.0.1:63563/AbCdEf12345=/), also percent-encoded inside DevTools links: it lets
// anyone run code in the app, so it is never written to a log or a reply.
const TOKEN = /((?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?\/)[A-Za-z0-9_\-+=]{4,}(?=\/)/gi;
const TOKEN_ENC = /((?:https?|wss?)%3A%2F%2F(?:127\.0\.0\.1|localhost|%5B%3A%3A1%5D)(?:%3A\d+)?%2F)[A-Za-z0-9_\-+%]{4,}?(?=%2F)/gi;
export function redact(text) {
  return String(text ?? "").replace(TOKEN, "$1‹token›").replace(TOKEN_ENC, "$1‹token›");
}

/** Debug only in M4.1 (hot reload needs it). */
export const MODES = new Set(["debug"]);
const TARGET = /^lib\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.dart$/;
const FLAVOR = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Checks a run request; returns an error text or null. */
export function checkRun({ device, mode, target, flavor }) {
  if (typeof device !== "string" || !DEVICE_ID.test(device)) return "bad device id";
  if (!MODES.has(mode)) return "only debug runs are offered";
  if (typeof target !== "string" || !TARGET.test(target) || target.includes("..")) return "the target must be a file in lib/";
  if (flavor != null && (typeof flavor !== "string" || !FLAVOR.test(flavor))) return "bad flavor";
  return null;
}

/** The arguments of `flutter`, after checkRun. Never through a shell. */
export function runArgs({ device, mode, target, flavor }) {
  const bad = checkRun({ device, mode, target, flavor });
  if (bad) throw new Error(bad);
  return ["run", "--machine", "-d", device, `--${mode}`, "-t", target, ...(flavor ? ["--flavor", flavor] : [])];
}

/** A short, human text for a protocol event, or null to skip (the log keeps the rest). */
export function describe(ev) {
  const p = ev.params ?? {};
  switch (ev.event) {
    case "daemon.connected": return { kind: "tool", text: `Flutter tool connected (protocol ${p.version ?? "?"})` };
    case "app.start": return { kind: "tool", text: `Starting on ${p.deviceId ?? "?"} (${p.mode ?? "?"})` };
    case "app.debugPort": return null; // the address carries the token: state only
    case "app.devTools": case "app.dtd": return null;
    case "app.started": return { kind: "tool", text: "App started" };
    case "app.progress": return p.finished ? null : { kind: "build", text: redact(p.message ?? "") };
    case "app.log": return { kind: p.error ? "error" : "app", text: redact(p.log ?? "") };
    case "app.warning": return { kind: "warning", text: redact(p.warning ?? "") };
    case "daemon.logMessage": return { kind: p.level === "error" ? "error" : p.level === "warning" ? "warning" : "tool", text: redact(`${p.message ?? ""}${p.stackTrace ? `\n${p.stackTrace}` : ""}`) };
    case "daemon.log": return { kind: p.error ? "error" : "tool", text: redact(p.log ?? "") };
    case "daemon.showMessage": return { kind: p.level === "error" ? "error" : "tool", text: redact(`${p.title ?? ""}: ${p.message ?? ""}`) };
    case "app.stop": return { kind: p.error ? "error" : "tool", text: p.error ? `App stopped: ${redact(p.error)}` : "App stopped" };
    default: return null;
  }
}

/** Session ids: 8 hex characters, as Devices'. */
export const SID = /^[0-9a-f]{8}$/;

/** A file-system-safe name for a device lock (simulator UDIDs and adb serials, incl. host:port). */
export const lockName = (device) => `dev-${String(device).replace(/[^A-Za-z0-9._-]/g, "_")}`;
