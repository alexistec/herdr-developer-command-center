// Flutter (M4.1, M4.2a): the `flutter run --machine` protocol (flutter_tools/doc/daemon.md), the
// run arguments, and what may be logged. No side effects.
//
//   to Flutter    one line: [{"id":N,"method":"app.restart","params":{…}}]
//   from Flutter  one line: [{"event":"app.progress","params":{…}}] or [{"id":N,"result":…}];
//                 any other line is plain text: logged, never obeyed.
//
// What Flutter 3.41 really sends (checked in flutter_tools and in a real session): with --machine
// its logger is MachineOutputLogger, which passes printStatus/printError through as plain text on
// stdout/stderr. So the app's print() output, device log lines (on iOS, whatever its log stream
// predicate lets through: Maestro's XCTest driver too), pub and "Reloaded N of M libraries" all
// arrive as plain text with nothing saying where they came from. They are kept as they are and
// marked "unattributed"; nothing is guessed from their wording.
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
// Credentials whose shape is unmistakable (an extra guard: an app may print anything, so the
// logs stay private files anyway). Only the secret part is replaced.
const SECRETS = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/g, "$1 ‹redacted›"],
  [/\b(authorization|proxy-authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|passwd)(["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic)\s|‹)[^\s"'&,;]{4,}/gi, "$1$2‹redacted›"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "‹redacted›"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "‹redacted›"],
  [/\b(gh[pousr]_[A-Za-z0-9]{30,}|xox[abpr]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,})\b/g, "‹redacted›"],
];
export function redact(text) {
  let s = String(text ?? "").replace(TOKEN, "$1‹token›").replace(TOKEN_ENC, "$1‹token›");
  for (const [re, to] of SECRETS) s = s.replace(re, to);
  return s;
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

/**
 * A short, human text for a protocol event, or null to skip (the log keeps the rest).
 * `kind` is the M4.1 field (kept for old readers); `level` comes only from the event's own
 * fields (error: true, level: "warning"…), never from its words. Every event is Flutter's tool
 * speaking: source "flutter-tool", except app.log, where Flutter itself says it is the app's.
 */
export function describe(ev) {
  const p = ev.params ?? {};
  const tool = (kind, text, level = kind === "error" ? "error" : kind === "warning" ? "warning" : "info") => ({ kind, text, source: "flutter-tool", level });
  switch (ev.event) {
    case "daemon.connected": return tool("tool", `Flutter tool connected (protocol ${p.version ?? "?"})`);
    case "app.start": return tool("tool", `Starting on ${p.deviceId ?? "?"} (${p.mode ?? "?"})`);
    case "app.debugPort": return null; // the address carries the token: state only
    case "app.devTools": case "app.dtd": return null;
    case "app.started": return tool("tool", "App started");
    case "app.progress": return p.finished ? null : tool("build", redact(p.message ?? ""), "info");
    case "app.log": return { kind: p.error ? "error" : "app", text: redact(p.log ?? ""), source: "app", level: p.error ? "error" : "info" };
    case "app.warning": return tool("warning", redact(p.warning ?? ""));
    case "daemon.logMessage": return tool(p.level === "error" ? "error" : p.level === "warning" ? "warning" : "tool", redact(`${p.message ?? ""}${p.stackTrace ? `\n${p.stackTrace}` : ""}`));
    case "daemon.log": return tool(p.error ? "error" : "tool", redact(p.log ?? ""));
    case "daemon.showMessage": return tool(p.level === "error" ? "error" : "tool", redact(`${p.title ?? ""}: ${p.message ?? ""}`));
    case "app.stop": return tool(p.error ? "error" : "tool", p.error ? `App stopped: ${redact(p.error)}` : "App stopped");
    default: return null;
  }
}

// --- the log model (M4.2a) ---------------------------------------------------------------------------
// Entry: {seq, t, kind, text, source, stream, level, phase}
//   stream  how it reached the supervisor: "protocol" | "stdout" | "stderr" | "supervisor" (a fact)
//   source  who said it, only when certain: "flutter-tool", "app" (Flutter's app.log),
//           "supervisor"; otherwise "unattributed"
//   level   "error" | "warning" | "info" from explicit fields, or null when unknown (stderr is
//           errors and warnings mixed: null)
//   phase   the session's phase when it arrived (starting, building, running, reloading…)
export const LOG_MODEL = 2;
export const SOURCES = new Set(["flutter-tool", "app", "supervisor", "unattributed"]);
export const LEVELS = new Set(["error", "warning", "problem"]);
export const BUILD_PHASES = new Set(["starting", "building"]);

/**
 * An entry of a session started before M4.2a (only seq, t, kind, text): the fields its kind
 * proves, nothing more. "tool" and "error" were written both by the supervisor and for
 * protocol events, so their source stays unattributed.
 */
export function normalize(e) {
  if (!e || typeof e !== "object") return null;
  if (e.stream) return e;
  const known = { output: ["stdout", "unattributed"], stderr: ["stderr", "unattributed"], build: ["protocol", "flutter-tool"], app: ["protocol", "app"], warning: ["protocol", "flutter-tool"] }[e.kind];
  return { ...e, source: known?.[1] ?? "unattributed", stream: known?.[0] ?? null, level: e.kind === "error" ? "error" : e.kind === "warning" ? "warning" : null, phase: null, legacy: true };
}

/** errors / warnings / stderr: what M4.1's --errors returned, and the panel's "Problems". */
export const isProblem = (e) => e.level === "error" || e.level === "warning" || e.stream === "stderr" || e.kind === "stderr";

/** One filter for the CLI and the panel. Never changes an entry. */
export function matcher({ sources = null, level = null, grep = null, phase = null } = {}) {
  const g = grep ? String(grep).toLowerCase() : null;
  return (e) => (!sources || sources.has(e.source))
    && (!level || (level === "problem" ? isProblem(e) : e.level === level))
    && (!phase || (phase === "build" ? BUILD_PHASES.has(e.phase) : e.phase === phase))
    && (!g || String(e.text ?? "").toLowerCase().includes(g));
}

/** Session ids: 8 hex characters, as Devices'. */
export const SID = /^[0-9a-f]{8}$/;

/** A file-system-safe name for a device lock (simulator UDIDs and adb serials, incl. host:port). */
export const lockName = (device) => `dev-${String(device).replace(/[^A-Za-z0-9._-]/g, "_")}`;

/**
 * A logs request, checked: {q} or {error}. M4.1's {tail, since, errors} keeps its meaning (the
 * last `tail` entries after `since`); `cursor` pages from the oldest after it.
 */
export function logQuery(req, { pageMax = 1000 } = {}) {
  const sources = req.source == null ? null : Array.isArray(req.source) ? req.source : [req.source];
  if (sources && (!sources.length || sources.some((x) => !SOURCES.has(x)))) return { error: `source is one of: ${[...SOURCES].join(", ")}` };
  if (req.level != null && !LEVELS.has(req.level)) return { error: `level is one of: ${[...LEVELS].join(", ")}` };
  if (req.grep != null && (typeof req.grep !== "string" || !req.grep.length || req.grep.length > 200)) return { error: "grep is 1 to 200 characters" };
  if (req.phase != null && !/^[a-z]{3,12}$/.test(req.phase)) return { error: "bad phase" };
  for (const k of ["since", "cursor", "tail", "wait"]) if (req[k] != null && !(Number.isSafeInteger(Number(req[k])) && Number(req[k]) >= 0)) return { error: `${k} is a whole number` };
  const paging = req.cursor != null;
  return { q: {
    paging, from: Number(paging ? req.cursor : req.since) || 0,
    limit: Math.max(1, Math.min(paging ? pageMax : 500, Number(req.tail) || 100)),
    match: matcher({ sources: sources ? new Set(sources) : null, level: req.level ?? (req.errors ? "problem" : null), grep: req.grep ?? null, phase: req.phase ?? null }),
  } };
}

/**
 * The answer to a logs query over what is held (oldest first): {seq, first, next, more, gap,
 * entries}. `next` is the cursor for the next call; `gap` says which entries after the cursor
 * are no longer held (rotated out), instead of skipping them in silence.
 */
export function pickLogs(held, seq, { paging, from, limit, match }, logFile) {
  const first = held[0]?.seq ?? seq + 1;
  const all = held.filter((e) => e.seq > from && match(e));
  const entries = paging ? all.slice(0, limit) : all.slice(-limit);
  const more = paging && all.length > limit;
  const next = more ? entries[entries.length - 1].seq : seq;
  const gap = from + 1 < first && (from > 0 || paging) ? { from: from + 1, to: first - 1, lost: first - 1 - from, inFile: logFile ?? null } : null;
  return { seq, first, next, more, gap, entries };
}
