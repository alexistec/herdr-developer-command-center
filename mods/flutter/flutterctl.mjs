#!/usr/bin/env node
// flutterctl (M4.1, M4.2a): the Flutter sessions started from Herdr's Flutter panel, for agents
// and terminals. One JSON object out; exit 0 when ok, 1 when refused or failed, 64 for bad usage.
//
//   node ~/.config/herdr-app/mods/flutter/flutterctl.mjs list
//   node … status   --session <id> [--project <folder>] [--device <id>]
//   node … reload   --session <id> [--project <folder>] [--device <id>]
//   node … restart  --session <id> [--project <folder>] [--device <id>]
//   node … logs     --session <id> [--tail 100] [--since <seq> | --cursor <seq>] [--errors]
//                   [--source app,flutter-tool,supervisor,unattributed] [--level error|warning|problem]
//                   [--grep <text>] [--phase <phase>|build] [--wait <seconds, ≤ 25>]
//   node … errors   --session <id> [--tail 50] [--since <seq> | --cursor <seq>]
//   node … diagnose --session <id>                         (read-only)
//   node … sdk      [--session <id>] [--project <folder>]  (never runs flutter)
//   node … stop     --session <id> --key <panel key>      (the panel only; see below)
//
// There is no run here: only a person starts an app, with the panel's ▶ Run.
// `stop` exists only for the panel's ■ Stop button: it needs --key, the panel's per-session key
// (panel.key, 0600). It is not an agent command. What the key does and does not guarantee:
// it keeps agents that follow this tool, scripts and typos from stopping a session. It is NOT a
// security boundary against a program running as the same macOS user: such a program can read
// panel.key, signal the supervisor or kill its processes, as it can anything else of that user.
// A session is always named: no default, no guess. An id that is not a session, or one that has
// ended, is refused for reload and restart. --project and --device, when given, must match it.
// Nothing returned carries the VM service's token.
//
// Logs (model 2): every entry keeps M4.1's {seq, t, kind, text} and adds source, stream, level
// and phase. Plain text from flutter is "unattributed": Flutter 3.41 sends the app's prints, the
// device log and its own messages alike, so nothing is guessed from wording. Sessions started
// before M4.2a answer in the old way: their entries are normalized here (legacy: true) and the
// filters, cursor and wait are done here too. A cursor older than what is held gives `gap`.
//
// Which sessions live (M4.3): launchd says whether a session's job runs and its pid; the process
// table says which process is its supervisor (by command line). A pid in state.json is never
// trusted alone. Every session carries `managedBy` ("launchd", or "process" for one started before
// M4.3) and `recovery`: running · inconsistent · legacy · crashed · lost · system (a macOS restart,
// shutdown or logout ended it) · finished · unknown. `list` adds `responsive` for live sessions
// and `orphanJobs` (launchd jobs of this folder whose session is gone). When launchd or ps cannot
// be asked (a sandbox), the answer is "sandboxed": a session is never called ended unless known.
//   node … stop --session <id> --key <panel key> --force   the panel's forced Stop of a session
//                   that does not answer: through launchd (its pid checked first); the panel only
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { SID, normalize, logQuery, pickLogs, isProblem, LOG_MODEL } from "./protocol.mjs";
import { parseVersion, sdkCandidates, parsePubspec } from "./discover.mjs";
import { snapshot, classify, labelOf, domain, launchctl, jobsDir, supervisorsOf } from "./jobs.mjs";

const OPS = new Set(["list", "status", "reload", "restart", "logs", "errors", "diagnose", "sdk", "stop"]);
const TIMEOUT = { status: 5000, logs: 5000, stop: 5000, reload: 130000, restart: 130000 };
const VALUED = ["--session", "--project", "--device", "--tail", "--since", "--cursor", "--source", "--level", "--grep", "--phase", "--wait", "--base", "--key"];
const WAIT_MAX_S = 25, LEGACY_POLL_MS = 500;
const USAGE = "use: list | status | reload | restart | logs | errors | diagnose | sdk  (--session <id>); stop is the Flutter panel's button";

// Exits once the answer is written: a pipe takes 64 KB at a time, and exiting earlier cuts it.
let answered = false;
const out = (v, code) => { if (answered) return; answered = true; process.exitCode = code; process.stdout.write(`${JSON.stringify(v)}\n`, () => process.exit(code)); };
const fail = (op, session, code, message, exit = 1, extra) => out({ ok: false, op, session: session ?? null, error: { code, message, ...(extra ?? {}) } }, exit);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parse(argv) {
  const [op, ...rest] = argv;
  const o = { op };
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (k === "--errors") { o.errors = true; continue; }
    if (k === "--force") { o.force = true; continue; }
    if (!VALUED.includes(k)) throw new Error(`unknown option ${k}`);
    const v = rest[++i];
    if (v === undefined) throw new Error(`${k} needs a value`);
    if (v.length > 4096 || /[\u0000-\u001f]/.test(v)) throw new Error(`${k}: bad value`);
    o[k.slice(2)] = v;
  }
  for (const k of ["tail", "since", "cursor", "wait"]) if (o[k] !== undefined && !/^\d{1,15}$/.test(o[k])) throw new Error(`--${k} is a whole number`);
  if (o.since !== undefined && o.cursor !== undefined) throw new Error("use --since or --cursor, not both");
  if (o.wait !== undefined && Number(o.wait) > WAIT_MAX_S) throw new Error(`--wait is at most ${WAIT_MAX_S} seconds`);
  return o;
}

const base = (o) => o.base ?? `${process.env.HERDR_APP_HOME ?? `${os.homedir()}/.config/herdr-app`}/mods/flutter-runs`;
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const psCommand = (pid) => execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
// What a session is (jobs.mjs): launchd and the process table, read once per call. alive is true /
// false, or null when it cannot be known: a sandbox (Codex's, for one) may forbid ps or launchctl.
// "Cannot see" must never read as "ended".
let SNAP = null;
const snap = () => (SNAP ??= snapshot());
const classOf = (st, root) => classify(st.sid, root, st, snap());
const SANDBOXED = "flutterctl cannot see processes or reach the session from here (a sandbox blocks ps and local sockets). Run the same command outside the sandbox; it only talks to a local Unix socket, never the network";
// What is shown of a session: its state, minus nothing secret (state.json never holds the token).
const shown = (st, alive, c = null) => ({ session: st.sid, alive, phase: alive ? st.phase : (["stopped", "ended", "failed"].includes(st.phase) ? st.phase : "gone"), project: st.project, projectName: st.projectName,
  device: st.device, deviceName: st.deviceName, mode: st.mode, target: st.target, startedAt: st.startedAt, runningAt: st.runningAt ?? null, progress: st.progress?.message ?? null,
  last: st.last ?? null, reason: st.reason ?? null, counts: st.counts ?? null, log: null,
  managedBy: c?.managedBy ?? st.managedBy ?? "process", recovery: c?.kind ?? null, endedBy: st.endedBy ?? null, node: st.node ?? null, privacy: Boolean(st.privacy) });
// A session started before M4.2a: no log model in its state.
const legacyOf = (st) => !(st?.logModel >= 2 && Array.isArray(st.caps) && st.caps.includes("logs-v2"));

function request(sockPath, req, ms) {
  return new Promise((resolve) => {
    const s = net.createConnection(sockPath);
    let buf = "";
    const timer = setTimeout(() => { s.destroy(); resolve({ ok: false, error: { code: "timeout", message: `no answer in ${Math.round(ms / 1000)} s` } }); }, ms);
    s.on("connect", () => s.write(`${JSON.stringify(req)}\n`));
    s.on("data", (c) => { buf += c; if (buf.length > 16 << 20) s.destroy(); });
    s.on("end", () => { clearTimeout(timer); try { resolve(JSON.parse(buf.trim())); } catch { resolve({ ok: false, error: { code: "bad-answer", message: "the supervisor's answer was not understood" } }); } });
    s.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: ["EPERM", "EACCES"].includes(e.code) ? { code: "sandboxed", message: SANDBOXED } : { code: "unreachable", message: e.code === "ENOENT" ? "the session is not running" : String(e.message) } }); });
  });
}

// --- logs -------------------------------------------------------------------------------------------

/** The logs request flutterctl's options make (the supervisor's own shape). */
function logsReq(o, op) {
  const r = { tail: Number(o.tail) || (op === "errors" ? 50 : 100) };
  if (o.cursor !== undefined) r.cursor = Number(o.cursor); else r.since = Number(o.since) || 0;
  if (op === "errors") r.level = "problem";
  else {
    if (o.errors) r.errors = true;
    if (o.level !== undefined) r.level = o.level;
  }
  if (o.source !== undefined) r.source = o.source.split(",").map((x) => x.trim()).filter(Boolean);
  if (o.grep !== undefined) r.grep = o.grep;
  if (o.phase !== undefined) r.phase = o.phase;
  if (o.wait !== undefined) r.wait = Number(o.wait) * 1000;
  return r;
}

/**
 * Logs of a session: from its supervisor (model 2), from an older supervisor (normalized and
 * filtered here), or from tail.json when it has ended. Always the same fields.
 */
async function readLogs(o, op, st, alive, run) {
  const req = logsReq(o, op);
  const { q, error } = logQuery(req);
  if (error) return { error: { code: "usage", message: error } };
  const logFile = `${run}/run.log`;
  if (alive && !legacyOf(st)) {
    const r = await request(`${run}/ctl.sock`, { sid: st.sid, op: "logs", ...req }, TIMEOUT.logs + (req.wait ?? 0));
    if (!r.ok) return { error: r.error?.code === "bad-request" ? { code: "usage", message: r.error.message } : r.error };
    return { result: { alive: true, ...r.result, legacy: false, log: logFile } };
  }
  // An older supervisor asked only what it understands (M4.1's tail, since, errors): it filters
  // its whole ring itself, as before.
  const plainOld = alive && req.cursor === undefined && !req.source && !req.grep && !req.phase && !req.wait && (req.level === undefined || req.level === "problem");
  if (plainOld) {
    const r = await request(`${run}/ctl.sock`, { sid: st.sid, op: "logs", tail: q.limit, since: q.from, errors: req.level === "problem" || Boolean(req.errors) }, TIMEOUT.logs);
    if (!r.ok) return { error: r.error };
    const entries = (r.result.entries ?? []).map(normalize).filter(Boolean);
    return { result: { alive, seq: r.result.seq ?? 0, first: null, next: r.result.seq ?? 0, more: false, gap: null, entries, model: LOG_MODEL, legacy: true, log: logFile } };
  }
  // What is held: an older supervisor's last 500 after the cursor, or tail.json.
  const held = async () => {
    if (!alive) {
      const t = readJson(`${run}/tail.json`);
      const entries = (t?.entries ?? []).map(normalize).filter(Boolean);
      return { entries, seq: t?.seq ?? 0 };
    }
    const r = await request(`${run}/ctl.sock`, { sid: st.sid, op: "logs", tail: 500, since: q.from }, TIMEOUT.logs);
    if (!r.ok) return { error: r.error };
    // An older supervisor answers with the last 500 after the cursor: when there were more, the
    // ones between are out of reach, and pickLogs reports them as a gap.
    return { entries: (r.result.entries ?? []).map(normalize).filter(Boolean), seq: r.result.seq ?? 0 };
  };
  let h = await held();
  if (h.error) return { error: h.error };
  let r = pickLogs(h.entries, h.seq, q, logFile);
  if (req.wait && alive && !r.entries.length && !r.gap) {
    const t0 = Date.now();
    while (Date.now() - t0 < req.wait && !r.entries.length) {
      await sleep(LEGACY_POLL_MS);
      h = await held();
      if (h.error) return { error: h.error };
      r = pickLogs(h.entries, h.seq, q, logFile);
    }
    r = { ...r, waited: Date.now() - t0, timedOut: !r.entries.length };
  }
  return { result: { alive, ...r, model: LOG_MODEL, legacy: legacyOf(st), log: logFile } };
}

// --- sdk --------------------------------------------------------------------------------------------

/** One SDK folder, checked from its files only: nothing in it is run. */
function sdkCheck(dir, how) {
  const c = { dir, how, ok: false };
  if (typeof dir !== "string" || !dir.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(dir)) return { ...c, error: "not an absolute folder" };
  let real;
  try { real = realpathSync(dir); } catch { return { ...c, error: "not found" }; }
  c.dir = real;
  const flutter = `${real}/bin/flutter`, dart = `${real}/bin/dart`;
  try { accessSync(flutter, constants.X_OK); } catch { return { ...c, error: "no executable bin/flutter" }; }
  try { accessSync(dart, constants.X_OK); } catch { return { ...c, error: "no executable bin/dart" }; }
  const me = process.getuid();
  for (const p of [real, `${real}/bin`, flutter, dart]) {
    const s = statSync(p);
    if (s.uid !== me && s.uid !== 0) return { ...c, error: "the SDK is not yours (or root's)" };
    if (s.mode & 0o022) return { ...c, error: "others can write into the SDK" };
  }
  const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
  const v = parseVersion(read(`${real}/bin/cache/flutter.version.json`), read(`${real}/version`));
  if (!v) return { ...c, error: "its version is unknown (it has never run: a person runs `flutter --version` once)" };
  return { ...c, ok: true, flutter, dart, version: v.version, channel: v.channel, dartVersion: v.dart };
}

/** The SDK a session runs with: state.json (M4.2a), or its (verified) supervisor's --sdk argument. */
function sessionSdk(st, root) {
  if (typeof st?.sdk === "string") return { dir: st.sdk, how: "session" };
  const pid = classOf(st, root).pid;
  if (!(pid > 1)) return null;
  try {
    const c = psCommand(pid);
    if (!c.includes("/supervisor.mjs ") || !c.includes(`--sid ${st.sid} `)) return null;
    const m = / --sdk (\/.+?) --project /.exec(c);
    return m ? { dir: m[1], how: "session (its supervisor's --sdk)" } : null;
  } catch (e) { return typeof e.status === "number" ? null : { sandboxed: true }; }
}

function fvmSdk(project) {
  const configured = existsSync(`${project}/.fvmrc`) || existsSync(`${project}/.fvm/fvm_config.json`);
  if (existsSync(`${project}/.fvm/flutter_sdk`)) return { dir: `${project}/.fvm/flutter_sdk`, how: "fvm (.fvm/flutter_sdk)" };
  return configured ? { missing: true } : null;
}

/** `flutter` in this process's PATH (looked up here: no shell is started). */
function inPath() {
  for (const d of (process.env.PATH ?? "").split(":")) {
    if (!d.startsWith("/")) continue;
    try { accessSync(`${d}/flutter`, constants.X_OK); return realpathSync(`${d}/flutter`).replace(/\/bin\/flutter$/, ""); } catch { /* next */ }
  }
  return null;
}

function sdk(o, root) {
  const problems = [], candidates = [];
  let st = null, project = null;
  if (o.session !== undefined) {
    if (!SID.test(o.session)) return fail("sdk", o.session, "invalid-session", "a session id is 8 hexadecimal characters");
    st = readJson(`${root}/${o.session}/state.json`);
    if (!st || st.sid !== o.session) return fail("sdk", o.session, "unknown-session", "no such Flutter session");
    project = st.project;
  }
  if (o.project !== undefined) {
    let p;
    try { p = realpathSync(o.project); } catch { return fail("sdk", o.session ?? null, "usage", `no such folder: ${o.project}`, 64); }
    if (project && p !== project) return fail("sdk", o.session, "mismatch", `the session runs ${project}, not ${o.project}`);
    project = p;
  }
  if (project && !existsSync(`${project}/pubspec.yaml`)) return fail("sdk", o.session ?? null, "usage", "the project folder has no pubspec.yaml", 64);
  if (project) {
    let pub = null;
    try { pub = parsePubspec(readFileSync(`${project}/pubspec.yaml`, "utf8")); } catch { /* checked above */ }
    if (pub && !pub.flutter) problems.push("pubspec.yaml does not depend on the Flutter SDK: this may be a Dart-only package");
  }
  const add = (dir, how, extra = {}) => { if (dir) candidates.push({ ...sdkCheck(dir, how), ...extra }); };

  // 1. The session's own SDK: what really runs the app.
  if (st) {
    const s = sessionSdk(st, root);
    if (s?.sandboxed) problems.push("the session's SDK could not be read (a sandbox blocks ps): run outside the sandbox for it");
    else if (s) add(s.dir, s.how, { decisive: true });
  }
  // 2. The project's own configuration (FVM), and its other running sessions.
  if (project) {
    const f = fvmSdk(project);
    if (f?.missing) problems.push("FVM is configured (.fvmrc) but .fvm/flutter_sdk is missing: ask the person (no SDK is installed here)");
    else if (f) add(f.dir, f.how, { decisive: true });
    if (!st) {
      let names = [];
      try { names = readdirSync(root).filter((n) => SID.test(n)); } catch { /* none */ }
      for (const n of names) {
        const s = readJson(`${root}/${n}/state.json`);
        if (s?.project !== project || classOf(s, root).alive !== true) continue;
        const ss = sessionSdk(s, root);
        if (ss?.dir) add(ss.dir, `running session ${n}`, { decisive: true });
      }
    }
  }
  // 3. General places: FLUTTER_ROOT, this process's PATH, the usual places.
  if (process.env.FLUTTER_ROOT) add(process.env.FLUTTER_ROOT, "FLUTTER_ROOT");
  add(inPath(), "PATH");
  for (const d of sdkCandidates(os.homedir())) if (existsSync(d)) add(d, "usual place");

  // One entry per real folder, its most specific reason kept.
  const seen = new Map();
  for (const c of candidates) { if (!seen.has(c.dir)) seen.set(c.dir, c); else if (c.decisive) seen.get(c.dir).decisive = true; }
  const list = [...seen.values()];
  const decisive = list.filter((c) => c.decisive && c.ok);
  const bySession = decisive.find((c) => c.how.startsWith("session"));
  let chosen = null, ambiguous = false;
  if (bySession) {
    chosen = bySession;
    if (decisive.length > 1) problems.push(`the session runs with ${bySession.dir}, but the project is also set for ${decisive.filter((c) => c !== bySession).map((c) => c.dir).join(", ")}: the session's is used`);
  } else if (decisive.length > 1) ambiguous = true;
  else chosen = decisive[0] ?? list.find((c) => c.ok) ?? null;
  for (const c of list) if (c.decisive && !c.ok) problems.push(`${c.how}: ${c.dir}: ${c.error}`);
  const others = [...new Set(list.filter((c) => c.ok && c !== chosen).map((c) => c.version))];
  if (chosen && !chosen.decisive && others.some((v) => v !== chosen.version)) problems.push(`several SDK versions are installed (${[chosen.version, ...others].join(", ")}) and none is set for this project: ${chosen.how} is used`);

  const view = (c) => ({ dir: c.dir, how: c.how, ok: c.ok, ...(c.ok ? { version: c.version } : { error: c.error }) });
  if (ambiguous) return fail("sdk", o.session ?? null, "ambiguous-sdk", "this project is set for more than one Flutter SDK: ask the person which one", 1, { candidates: list.map(view), problems });
  if (!chosen) return fail("sdk", o.session ?? null, "no-sdk", "no usable Flutter SDK found: ask the person (none is installed here)", 1, { candidates: list.map(view), problems });
  return out({ ok: true, op: "sdk", session: o.session ?? null, result: {
    sdk: chosen.dir, flutter: chosen.flutter, dart: chosen.dart, version: chosen.version, channel: chosen.channel, dartVersion: chosen.dartVersion,
    how: chosen.how, project, problems, candidates: list.map(view),
    commands: project ? { cwd: project, test: [chosen.flutter, "test", "--no-pub"], analyze: [chosen.flutter, "analyze", "--no-pub"], format: [chosen.dart, "format", "<changed .dart files>"] } : null,
  } }, 0);
}

// --- diagnose ---------------------------------------------------------------------------------------

/** Read-only: state, processes, log statistics, recent problems and hints. Asks nothing to change. */
async function diagnose(st, alive, run, c) {
  const legacy = legacyOf(st);
  let live = null, reach = null;
  if (alive) {
    const r = await request(`${run}/ctl.sock`, { sid: st.sid, op: "status" }, TIMEOUT.status);
    if (r.ok) live = r.result; else reach = r.error;
  }
  const state = live ?? st;
  let flutter = null;
  if (state.flutterPid > 1) {
    try { const c = psCommand(state.flutterPid); flutter = /(?:flutter_tools\.snapshot|\/bin\/flutter) run /.test(c) && c.includes(` -d ${state.device} `); } catch (e) { flutter = typeof e.status === "number" ? false : null; }
  } else if (alive) flutter = false;
  const lg = await readLogs({ tail: "500" }, "logs", st, alive && !reach, run);
  const entries = lg.result?.entries ?? [];
  const bySource = {}, byStream = {};
  for (const e of entries) { bySource[e.source] = (bySource[e.source] ?? 0) + 1; byStream[e.stream ?? "unknown"] = (byStream[e.stream ?? "unknown"] ?? 0) + 1; }
  const size = (p) => { try { return statSync(p).size; } catch { return null; } };
  const hints = [];
  if (reach) hints.push(`the supervisor did not answer (${reach.code}): check status again`);
  if (legacy) hints.push("this session started before M4.2a: its entries carry only kind, so only build, app and warning entries have a known source and the rest stay unattributed; filters, cursor and wait run in flutterctl");
  if (bySource.unattributed) hints.push(`${bySource.unattributed} of the last ${entries.length} entries are unattributed: Flutter sends app prints, device log lines (on iOS, test drivers such as XCTest/Maestro too) and tool output as the same plain text`);
  if (state.counts?.dropped) hints.push(`${state.counts.dropped} lines were dropped (more than 500 plain-text lines a second)`);
  if (alive && state.phase === "running" && flutter === false) hints.push("the state says running but its flutter process is gone");
  if (c.kind === "inconsistent") hints.push("launchd and the process table disagree about its supervisor: it is treated as running and never cleaned up; the panel offers a forced Stop");
  if (c.kind === "crashed" || c.kind === "lost") hints.push("its supervisor is gone without ending the session: Clean up in the panel (it ends only its own orphaned Flutter process)");
  if (c.kind === "system") hints.push("a macOS restart, shutdown or logout ended it: it never restarts by itself; Run again in the panel");
  if (c.kind === "legacy") hints.push("started before M4.3 (setsid, not launchd): it survives agents and the panel, not a Force Quit of Herdr");
  if (st.privacy) hints.push("macOS privacy settings kept Node from opening the project: a person allows it in System Settings > Privacy & Security > Files and Folders");
  if (state.progress?.since && Date.now() - state.progress.since > 300000) hints.push(`"${state.progress.message}" has taken more than 5 minutes`);
  return out({ ok: true, op: "diagnose", session: st.sid, result: {
    ...shown(state, alive, c), log: `${run}/run.log`, legacy, launchd: c.managedBy === "launchd" ? { label: labelOf(st.sid), pid: c.jobPid ?? c.pid ?? null } : null, logModel: legacy ? 1 : state.logModel, caps: legacy ? [] : state.caps,
    processes: { supervisor: alive, flutter, reachable: alive ? !reach : false },
    logs: { seq: lg.result?.seq ?? null, first: lg.result?.first ?? null, held: entries.length, bySource, byStream, dropped: state.counts?.dropped ?? 0,
      files: { "run.log": size(`${run}/run.log`), "run.log.1": size(`${run}/run.log.1`) }, recentProblems: entries.filter(isProblem).slice(-5) },
    hints,
  } }, 0);
}

// --- main -------------------------------------------------------------------------------------------

async function main() {
  let o;
  try { o = parse(process.argv.slice(2)); } catch (e) { return fail(process.argv[2] ?? null, null, "usage", e.message, 64); }
  if (!OPS.has(o.op)) return fail(o.op ?? null, null, "usage", USAGE, 64);
  const root = base(o);

  if (o.op === "list") {
    let names = [];
    try { names = readdirSync(root).filter((n) => SID.test(n)); } catch { /* none yet */ }
    const states = names.map((n) => readJson(`${root}/${n}/state.json`)).filter((st) => st?.sid && SID.test(st.sid) && names.includes(st.sid));
    const cls = states.map((st) => classOf(st, root));
    if (cls.some((c) => c.alive === null)) return fail("list", null, "sandboxed", SANDBOXED);
    // A live session answers its socket within 2 s, or is "unresponsive" (the panel offers a forced Stop).
    const pings = await Promise.all(states.map((st, i) => (cls[i].alive ? request(`${root}/${st.sid}/ctl.sock`, { sid: st.sid, op: "status" }, 2000) : null)));
    const sessions = states.map((st, i) => ({ ...shown(st, cls[i].alive, cls[i]), responsive: cls[i].alive ? Boolean(pings[i]?.ok) : null })).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    // launchd jobs of this folder whose session (its state) is gone.
    const orphanJobs = [];
    let files = [];
    try { files = readdirSync(jobsDir(root)); } catch { /* none */ }
    for (const f of files) {
      const m = /^dev\.herdr\.flutter\.([0-9a-f]{8})\.plist$/.exec(f);
      if (!m || states.some((st) => st.sid === m[1])) continue;
      const job = snap().jobs.get(labelOf(m[1]));
      orphanJobs.push({ session: m[1], label: labelOf(m[1]), registered: Boolean(job), running: Boolean(job?.pid), supervisor: job?.pid ? supervisorsOf(m[1], root, snap().table).includes(job.pid) : false });
    }
    return out({ ok: true, op: "list", result: { sessions, orphanJobs } }, 0);
  }
  if (o.op === "sdk") return sdk(o, root);

  // Everything else names one session.
  if (o.session === undefined) return fail(o.op, null, "no-session", "name the session: --session <id> (see `list`)");
  if (!SID.test(o.session)) return fail(o.op, o.session, "invalid-session", "a session id is 8 hexadecimal characters");
  const run = `${root}/${o.session}`, st = readJson(`${run}/state.json`);
  if (!st || st.sid !== o.session) return fail(o.op, o.session, "unknown-session", "no such Flutter session");
  if (o.project !== undefined) {
    let p = o.project;
    try { p = realpathSync(o.project); } catch { /* compared as given */ }
    if (p.replace(/\/+$/, "") !== st.project) return fail(o.op, o.session, "mismatch", `the session runs ${st.project}, not ${o.project}`);
  }
  if (o.device !== undefined && o.device !== st.device) return fail(o.op, o.session, "mismatch", `the session runs on ${st.device}, not ${o.device}`);
  // Stop is the panel's: without its key it is refused here, before anything is asked.
  if (o.op === "stop" && !/^[0-9a-f]{32}$/.test(o.key ?? "")) return fail("stop", o.session, "not-allowed", "stopping a session is done by a person, with ■ Stop in the Flutter panel");
  const c = classOf(st, root);
  const alive = c.alive;
  if (alive === null) return fail(o.op, o.session, "sandboxed", SANDBOXED);

  // logs answers with the same fields whether the session is running or has ended.
  if (o.op === "logs" || o.op === "errors") {
    const r = await readLogs(o, o.op, st, alive, run);
    if (r.error) return fail(o.op, o.session, r.error.code, r.error.message, r.error.code === "usage" ? 64 : 1);
    let result = r.result;
    if (o.op === "errors") {
      const e = result.entries;
      result = { ...result, count: e.length, summary: { error: e.filter((x) => x.level === "error").length, warning: e.filter((x) => x.level === "warning").length, unleveled: e.filter((x) => !x.level).length } };
    }
    return out({ ok: true, op: o.op, session: o.session, result }, 0);
  }
  if (o.op === "diagnose") return diagnose(st, alive, run, c);

  if (!alive) {
    if (o.op === "status") return out({ ok: true, op: "status", session: o.session, result: { ...shown(st, false, c), log: `${run}/run.log` } }, 0);
    return fail(o.op, o.session, "stale-session", c.kind === "system" ? "a macOS restart, shutdown or logout ended it: a person runs it again from the Flutter panel" : ["stopped", "ended", "failed"].includes(st.phase) ? `the session has ended (${st.phase})` : "its supervisor is gone: clean the session up in the Flutter panel", 1, { recovery: c.kind });
  }
  // The panel's forced Stop (a session that does not answer): through launchd, its pid checked.
  if (o.op === "stop" && o.force) return forceStop(o, st, run, c, root);

  const req = { sid: o.session, op: o.op };
  if (o.op === "stop") req.key = o.key;
  const r = await request(`${run}/ctl.sock`, req, TIMEOUT[o.op]);
  if (r.ok && o.op === "status") r.result = { ...shown(r.result, true, c), log: `${run}/run.log` };
  if (!r.ok && ["timeout", "unreachable", "bad-answer"].includes(r.error?.code)) r.error = { ...r.error, recovery: "unresponsive", hint: "it runs but does not answer: wait, or a person uses the forced Stop in the Flutter panel" };
  return out({ ok: Boolean(r.ok), op: o.op, session: o.session, ...(r.ok ? { result: r.result } : { error: r.error }) }, r.ok ? 0 : 1);
}

/**
 * Forced Stop: only with the panel's key, only for a session known to run. A launchd session is
 * booted out (launchd sends SIGTERM, then SIGKILL after its ExitTimeOut); an older one gets
 * SIGTERM. Either way only after its pid is confirmed by launchd AND the process table.
 */
function forceStop(o, st, run, c, root) {
  let key = null;
  try { key = readFileSync(`${run}/panel.key`, "utf8").trim(); } catch { /* gone */ }
  if (!key || key !== o.key) return fail("stop", o.session, "not-allowed", "stopping a session is done by a person, with ■ Stop in the Flutter panel");
  if (c.managedBy === "launchd" && c.jobPid && supervisorsOf(o.session, root, snap().table).includes(c.jobPid)) {
    const r = launchctl(["bootout", `${domain()}/${labelOf(o.session)}`], 40000);
    return r.code === 0 ? out({ ok: true, op: "stop", session: o.session, result: { forced: true, via: "launchd" } }, 0) : fail("stop", o.session, "launchd", `launchd did not stop it (${r.code})`);
  }
  if (c.managedBy === "process" && c.pid) {
    try { process.kill(c.pid, "SIGTERM"); } catch { return fail("stop", o.session, "stale-session", "it ended meanwhile"); }
    return out({ ok: true, op: "stop", session: o.session, result: { forced: true, via: "signal" } }, 0);
  }
  return fail("stop", o.session, "inconsistent", "its supervisor could not be confirmed (launchd and the process table disagree): nothing was stopped; check `diagnose`", 1, { recovery: c.kind });
}

main();
