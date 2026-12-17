// React Native (M5.2): Metro observer. Strictly read-only: it lists local TCP listeners, reads process
// metadata (pid, parent, start time, command name, redacted arguments, working folder) and sends at
// most one `GET /status` per candidate port to the loopback address, with a short timeout and a
// bounded answer. It never signals or ends a process, never reloads, never opens a websocket, never
// attaches a debugger, never changes configuration and never runs project code. Process
// environments are never read.
//
//   observe({project, hints, herdrPids}, sys) → {v, state, project, expectedPorts, servers[], diagnostics}
//
// Identity: `/status` answering `packager-status:running` says "a Metro-compatible dev server";
// the internal header X-React-Native-Project-Root (React Native CLI and Expo CLI send it) is
// supporting evidence of its project root, cross-checked with the listening process's working
// folder. Neither is authentication: a server is said to belong to a project only when the header
// names that project and nothing contradicts it; otherwise "unknown", "other" or "conflict".

export const V = 1;
export const KNOWN_PORTS = Object.freeze([8081, 8082, 8083, 19000, 19001, 19002]);
export const LIMITS = Object.freeze({ maxProbes: 12, maxListeners: 4000, timeoutMs: 1500, maxBody: 4096, maxHeader: 1024, concurrency: 4, startingMs: 60000 });
const RUNTIMES = new Set(["node", "bun", "nodejs"]);
const STATUS_BODY = "packager-status:running";
const HEADER = "x-react-native-project-root";

const inside = (child, dir) => child === dir || child.startsWith(dir.endsWith("/") ? dir : dir + "/");
const portOk = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;
const pathOk = (p) => typeof p === "string" && p.startsWith("/") && p.length <= LIMITS.maxHeader && !/[\0-\x1f\x7f]/.test(p);

// --- redaction ---------------------------------------------------------------------------------------
const SECRET_KEY = /(token|secret|passw(or)?d|pwd|api[-_]?key|auth|bearer|credential|session|cookie|private[-_]?key|access[-_]?key)/i;
/** Arguments as shown: secrets, env-style assignments, credentials in URLs and long opaque strings
 *  are replaced; the home folder becomes ~; bounded length. */
export function redactArgs(args, home = null) {
  if (typeof args !== "string") return null;
  const toks = args.slice(0, 2000).split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    let t = toks[i];
    const eq = t.match(/^(-{0,2}[A-Za-z_][\w.-]*)=(.*)$/);
    if (eq && (SECRET_KEY.test(eq[1]) || /^[A-Z][A-Z0-9_]*$/.test(eq[1]))) t = `${eq[1]}=‹redacted›`;
    else if (/^-{1,2}[\w.-]+$/.test(t) && SECRET_KEY.test(t) && i + 1 < toks.length) { out.push(t); i++; t = "‹redacted›"; }
    t = t.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1‹redacted›@");
    t = t.replace(/\b(Bearer)\s*\S+/gi, "$1 ‹redacted›");
    if (/^[A-Za-z0-9+/_=-]{32,}$/.test(t) && !t.includes("/")) t = "‹redacted›";
    if (home && t.startsWith(home)) t = "~" + t.slice(home.length);
    out.push(t);
  }
  const s = out.join(" ");
  return s.length > 300 ? s.slice(0, 300) + "…" : s;
}

// --- parsing -----------------------------------------------------------------------------------------
/** `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` → [{pid, command, address, port, binding}] */
export function parseListeners(text, max = LIMITS.maxListeners) {
  const out = [];
  let pid = null, command = null, n = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (++n > max) break;
    const k = line[0], v = line.slice(1);
    if (k === "p") { pid = /^\d{1,7}$/.test(v) ? Number(v) : null; command = null; }
    else if (k === "c") command = v.slice(0, 64);
    else if (k === "n" && pid) {
      const m = v.match(/^(\*|\[[0-9a-fA-F:.]+\]|[0-9.]+|localhost):(\d{1,5})$/);
      if (!m || !portOk(Number(m[2]))) continue;
      const a = m[1];
      const binding = a === "*" || a === "[::]" || a === "0.0.0.0" ? "all-interfaces" : a === "127.0.0.1" || a === "[::1]" || a === "localhost" ? "loopback" : "specific-address";
      out.push({ pid, command, address: a, port: Number(m[2]), binding });
    }
  }
  return out;
}
/** `ps -o pid=,ppid=,lstart=,comm=` → Map pid → {pid, ppid, start, comm} */
export function parsePs(text) {
  const m = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const x = line.trim().match(/^(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/);
    if (x) m.set(Number(x[1]), { pid: Number(x[1]), ppid: Number(x[2]), start: x[3].replace(/\s+/g, " "), comm: x[4].slice(0, 200) });
  }
  return m;
}
/** `ps -ww -o pid=,args=` → Map pid → args (raw; redact before showing) */
export function parseArgs(text) {
  const m = new Map();
  for (const line of String(text ?? "").split("\n")) { const x = line.match(/^\s*(\d+)\s(.*)$/); if (x) m.set(Number(x[1]), x[2]); }
  return m;
}
/** `lsof -a -d cwd -Fpn -p …` → Map pid → cwd */
export function parseCwds(text) {
  const m = new Map();
  let pid = null;
  for (const line of String(text ?? "").split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1)) || null;
    else if (line[0] === "n" && pid && pathOk(line.slice(1))) m.set(pid, line.slice(1));
  }
  return m;
}
/** A curl -D - answer (headers then body). */
export function parseHttp(text, maxBody = LIMITS.maxBody) {
  const s = String(text ?? "");
  const cut = s.indexOf("\r\n\r\n");
  if (!/^HTTP\/[\d.]+ \d{3}/.test(s) || cut < 0) return { error: "malformed" };
  const head = s.slice(0, cut).split("\r\n");
  const status = Number(head[0].match(/^HTTP\/[\d.]+ (\d{3})/)[1]);
  const headers = {};
  for (const h of head.slice(1)) { const i = h.indexOf(":"); if (i > 0) headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim().slice(0, LIMITS.maxHeader); }
  const body = s.slice(cut + 4);
  return { status, headers, body: body.slice(0, maxBody), truncated: body.length > maxBody };
}
/** Header value → canonical-looking absolute path or null (Expo URI-encodes it). */
export function headerRoot(v) {
  if (typeof v !== "string" || !v) return null;
  let p = v;
  if (/%[0-9A-Fa-f]{2}/.test(p)) { try { p = decodeURI(p); } catch { return null; } }
  return pathOk(p) ? p.replace(/\/+$/, "") || "/" : null;
}
const bodyKind = (r) => (!r || r.error ? null : r.body.trim() === STATUS_BODY ? "metro-status" : !r.body.trim() ? "empty" : /^\s*</.test(r.body) ? "html" : /[\0-\x08\x0e-\x1f]/.test(r.body) ? "binary" : "other-text");

/** Static port hints of a project (text only; scripts are never run): package.json scripts with
 *  --port N or RCT_METRO_PORT=N, metro.config.json server.port. */
export async function portHints(dir, read) {
  const hints = [];
  const pkg = await read(`${dir}/package.json`);
  if (typeof pkg === "string") {
    try {
      const j = JSON.parse(pkg);
      for (const [name, cmd] of Object.entries(j?.scripts ?? {})) {
        if (typeof cmd !== "string" || cmd.length > 2000) continue;
        for (const m of cmd.matchAll(/(?:--port[= ]|RCT_METRO_PORT=)(\d{2,5})\b/g)) if (portOk(Number(m[1]))) hints.push({ port: Number(m[1]), source: `package.json scripts.${name}`.slice(0, 80) });
      }
    } catch { /* malformed: no hints */ }
  }
  const mc = await read(`${dir}/metro.config.json`);
  if (typeof mc === "string") { try { const p = JSON.parse(mc)?.server?.port; if (portOk(p)) hints.push({ port: p, source: "metro.config.json server.port" }); } catch { /* none */ } }
  return hints;
}

const toolOf = (args) => {
  const a = String(args ?? "");
  if (/\b(rspack|webpack|repack)\b/.test(a)) return "repack";
  if (/\bexpo(\/build\/bin\/cli|\/bin\/cli)?\b[^\n]*\bstart\b|@expo\/cli|expo start/.test(a)) return "expo";
  if (/react-native(\/cli\.js)?\s+start|rnc-cli\s+start|@react-native-community\/cli\S*\s+start|community-cli-plugin/.test(a)) return "react-native-cli";
  if (/\bmetro\b/.test(a)) return "metro";
  return "unknown";
};

/** Run async jobs with bounded concurrency. */
async function pool(items, n, f) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await f(items[k], k); } }));
  return out;
}

/**
 * sys: { listeners() → text | null, ps(pids) → text, args(pids) → text, cwds(pids) → text,
 *        http(host, port) → {status, headers, body, truncated} | {error: "timeout"|"refused"|"malformed"|"too-large"|"failed"},
 *        realpath(p) → path | null, home → string, now() → ms }
 * input: { project: ProjectInfo | null (M5.1), hints: [{port, source}], herdrPids: Set (servers Herdr manages; none in M5.2) }
 */
export async function observe(input, sys, lim = {}) {
  const limits = { ...LIMITS, ...lim };
  const t0 = sys.now();
  const diag = { listeners: 0, candidates: 0, probes: 0, truncated: false, skipped: [], errors: [], ms: 0 };
  const P = input?.project?.dir ?? null;
  const hints = (input?.hints ?? []).filter((h) => portOk(h?.port));
  const expected = [...new Set([...hints.map((h) => h.port), ...(P ? [8081] : [])])];

  const raw = await sys.listeners();
  if (raw == null) { diag.errors.push("listeners-unavailable"); diag.ms = sys.now() - t0; return { v: V, state: "unknown", reason: "listeners-unavailable", project: P, expectedPorts: expected, servers: [], diagnostics: diag }; }
  const ls = parseListeners(raw);
  diag.listeners = ls.length;

  // Candidate ports: owned by a JavaScript runtime, a known Metro/Expo port, or a static hint.
  const byPort = new Map();
  for (const l of ls) { const e = byPort.get(l.port) ?? { port: l.port, owners: [] }; e.owners.push(l); byPort.set(l.port, e); }
  const wanted = (e) => e.owners.some((o) => RUNTIMES.has(String(o.command).toLowerCase())) || KNOWN_PORTS.includes(e.port) || expected.includes(e.port);
  let cands = [...byPort.values()].filter(wanted).sort((a, b) => (expected.includes(b.port) - expected.includes(a.port)) || (KNOWN_PORTS.includes(b.port) - KNOWN_PORTS.includes(a.port)) || a.port - b.port);
  if (cands.length > limits.maxProbes) { diag.truncated = true; diag.skipped = cands.slice(limits.maxProbes).map((c) => c.port); cands = cands.slice(0, limits.maxProbes); }
  diag.candidates = cands.length;

  const pids = [...new Set(cands.flatMap((c) => c.owners.map((o) => o.pid)))];
  const before = pids.length ? parsePs(await sys.ps(pids)) : new Map();
  const argv = pids.length ? parseArgs(await sys.args(pids)) : new Map();
  const cwdRaw = pids.length ? parseCwds(await sys.cwds(pids)) : new Map();
  const cwd = new Map();
  for (const [pid, c] of cwdRaw) cwd.set(pid, (await sys.realpath(c)) ?? c);

  const servers = await pool(cands, limits.concurrency, async (c) => {
    const owner = c.owners[0];
    const pids1 = [...new Set(c.owners.map((o) => o.pid))];
    const bindings = [...new Set(c.owners.map((o) => o.binding))];
    const loop = c.owners.find((o) => o.binding !== "specific-address");
    const s = {
      port: c.port, pid: pids1.length === 1 ? owner.pid : null, pids: pids1, command: owner.command, binding: bindings.length === 1 ? bindings[0] : "mixed", addresses: c.owners.map((o) => o.address),
      start: before.get(owner.pid)?.start ?? null, ppid: before.get(owner.pid)?.ppid ?? null, args: redactArgs(argv.get(owner.pid) ?? null, sys.home), tool: toolOf(argv.get(owner.pid)),
      cwd: cwd.get(owner.pid) ?? null, status: null, http: null, headerRoot: null, headerRootCanonical: null, ownership: input?.herdrPids?.has?.(owner.pid) ? "herdr" : "external",
      compatibility: "n/a", confidence: "none", evidence: [], notes: [],
    };
    if (pids1.length > 1) s.notes.push("several processes listen on this port");
    if (!loop) { s.status = "not-probed"; s.notes.push("bound to a specific address only: not probed (loopback only)"); return s; }
    const host = loop.address === "[::1]" ? "[::1]" : "127.0.0.1";
    diag.probes++;
    const r = await sys.http(host, c.port);
    s.http = r?.error ? { error: r.error } : { status: r.status, body: bodyKind(r), truncated: Boolean(r.truncated) };
    if (r?.error === "timeout") s.status = "unresponsive";
    else if (r?.error === "refused") s.status = "not-ready";
    else if (r?.error) s.status = r.error === "too-large" ? "not-metro" : "malformed";
    else if (r.status === 200 && bodyKind(r) === "metro-status") s.status = "running";
    else s.status = "not-metro";
    if (s.status === "running") {
      const h = headerRoot(r.headers?.[HEADER]);
      s.headerRoot = h;
      if (h) s.headerRootCanonical = (await sys.realpath(h)) ?? null;
      if (r.headers?.[HEADER] && !h) s.notes.push("project-root header present but not a valid path");
    }
    // The process must be the same one after the probe (ended, or its pid reused meanwhile?).
    const after = parsePs(await sys.ps([owner.pid])).get(owner.pid);
    if (!after) { s.status = "gone"; s.notes.push("the process ended during observation"); }
    else if (s.start && after.start !== s.start) { s.status = "gone"; s.notes.push("the pid now belongs to another process (reused)"); }
    judge(s, P, input?.project, limits, sys.now());
    return s;
  });

  const state = overall(servers, P, expected);
  diag.ms = sys.now() - t0;
  return { v: V, ...state, project: P, expectedPorts: expected, servers, diagnostics: diag };
}

/** Ownership is not compatibility: compatibility is "does this server serve the selected project". */
function judge(s, P, project, limits) {
  const ev = s.evidence;
  const hr = s.headerRootCanonical ?? s.headerRoot;
  if (s.headerRoot) ev.push(`status header: ${s.headerRoot}`);
  if (s.cwd) ev.push(`process folder: ${s.cwd}`);
  if (s.status !== "running") {
    if (P && s.cwd === P && (s.status === "not-ready" || s.status === "unresponsive")) { s.compatibility = "possible"; s.confidence = "low"; }
    return;
  }
  if (project?.bundler?.type === "repack") s.notes.push("the selected project uses Re.Pack: a Metro-compatible status alone does not identify its bundler");
  if (!P) { s.compatibility = "unknown"; s.confidence = hr ? "medium" : "none"; return; }
  if (hr) {
    if (s.headerRoot && !s.headerRootCanonical) s.notes.push("the folder named by the header does not exist (moved or renamed?)");
    const cwdAgrees = !s.cwd || s.cwd === hr || inside(s.cwd, hr) || inside(hr, s.cwd);
    if (hr === P) {
      if (!s.cwd) { s.compatibility = "match"; s.confidence = "medium"; }
      else if (s.cwd === P) { s.compatibility = "match"; s.confidence = "high"; }
      else if (cwdAgrees) { s.compatibility = "match"; s.confidence = "medium"; s.notes.push("started from a related folder (monorepo root or subfolder)"); }
      else { s.compatibility = "conflict"; s.confidence = "none"; s.notes.push("the header names this project but the process runs elsewhere"); }
    } else if (s.cwd === P) { s.compatibility = "conflict"; s.confidence = "none"; s.notes.push("the process runs in this project but the header names another"); }
    else { s.compatibility = "other"; s.confidence = cwdAgrees && s.cwd ? "high" : "medium"; }
    return;
  }
  // No usable header: never "match".
  s.compatibility = "unknown";
  s.confidence = s.cwd === P ? "low" : "none";
  if (s.cwd === P) s.notes.push("runs in this project's folder, but the server does not say its project: unverified");
}

function overall(servers, P, expected) {
  const running = servers.filter((s) => s.status === "running");
  const match = running.filter((s) => s.compatibility === "match");
  if (!P) return { state: running.length ? "servers-only" : "none", reason: "no-project" };
  if (match.length > 1) return { state: "multiple-compatible", reason: `${match.length} servers name this project` };
  if (match.length === 1) return { state: "compatible", reason: `port ${match[0].port}, confidence ${match[0].confidence}`, server: match[0].port };
  if (servers.some((s) => s.compatibility === "conflict")) return { state: "conflict", reason: "contradictory evidence about this project" };
  if (servers.some((s) => s.compatibility === "possible" && s.status === "not-ready")) return { state: "starting", reason: "a process in this project listens but does not answer yet" };
  if (servers.some((s) => (s.compatibility === "possible" || expected.includes(s.port)) && s.status === "unresponsive")) return { state: "unresponsive", reason: "a server does not answer within the time limit" };
  if (running.some((s) => s.compatibility === "unknown")) return { state: "unknown-identity", reason: "a Metro-compatible server does not say its project" };
  const occupied = servers.find((s) => expected.includes(s.port) && ["not-metro", "malformed", "not-ready", "unresponsive", "not-probed"].includes(s.status));
  if (occupied) return { state: "port-occupied", reason: `port ${occupied.port} is used by a process that is not a Metro server for this project`, port: occupied.port };
  if (running.some((s) => s.compatibility === "other")) return { state: "other-project", reason: "Metro runs for another project" };
  return { state: "none", reason: "no Metro server detected" };
}

// --- sys adapters ------------------------------------------------------------------------------------
const PIDS = (pids) => pids.filter((p) => Number.isInteger(p) && p > 0 && p < 1e7).slice(0, 64).join(",");

/** Herdr's host: absolute system tools, no shell, short timeouts. curl: -q ignores ~/.curlrc, no proxy,
 *  http only, no redirects (default), bounded time and size. */
export function herdrSys({ exec, readTextFile, home }) {
  const run = (cmd, args, timeout = 3000) => exec(cmd, args, { timeout }).catch(() => ({ code: -1, stdout: "", stderr: "" }));
  return {
    home,
    now: () => Date.now(),
    listeners: async () => { const r = await run("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]); return r.code === 0 || (r.code === 1 && !r.stderr) ? r.stdout : null; },
    // lstart in the C locale, whatever the user's (parsePs reads "Wed Dec 16 …", not a day-first "Wed 16 Dec …").
    // Herdr's exec takes no environment: /usr/bin/env sets LC_ALL for this one ps call only.
    ps: async (pids) => (PIDS(pids) ? (await run("/usr/bin/env", ["LC_ALL=C", "/bin/ps", "-o", "pid=,ppid=,lstart=,comm=", "-p", PIDS(pids)])).stdout : ""),
    args: async (pids) => (PIDS(pids) ? (await run("/bin/ps", ["-ww", "-o", "pid=,args=", "-p", PIDS(pids)])).stdout : ""),
    cwds: async (pids) => (PIDS(pids) ? (await run("/usr/sbin/lsof", ["-a", "-d", "cwd", "-Fpn", "-p", PIDS(pids)])).stdout : ""),
    realpath: async (p) => { if (!pathOk(p)) return null; const r = await run("/bin/realpath", [p]); const o = (r.stdout ?? "").trim(); return r.code === 0 && pathOk(o) ? o : null; },
    http: async (host, port) => {
      if (!portOk(port) || !["127.0.0.1", "[::1]"].includes(host)) return { error: "failed" };
      const r = await run("/usr/bin/curl", ["-q", "-sS", "--noproxy", "*", "--proto", "=http", "--connect-timeout", "1", "--max-time", String(LIMITS.timeoutMs / 1000), "--max-filesize", String(LIMITS.maxBody * 4),
        "-H", "Accept: text/plain", "-D", "-", "-o", "-", `http://${host}:${port}/status`], LIMITS.timeoutMs + 1500);
      if (r.code === 28) return { error: "timeout" };
      if (r.code === 7) return { error: "refused" };
      if (r.code === 63) return { error: "too-large" };
      if (r.code !== 0) return { error: [1, 8, 52, 56].includes(r.code) ? "malformed" : "failed" };
      return parseHttp(r.stdout);
    },
    read: async (f) => (pathOk(f) ? readTextFile(f).catch(() => null) : null),
  };
}
