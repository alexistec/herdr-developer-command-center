// React Native panel. M5.2: it shows which React Native app this space is about (discovery.mjs) and
// which Metro dev servers run locally and whether one serves that app (observer.mjs); external
// servers are only observed, never stopped or changed. M5.3: a person can Start and Stop a Metro that
// Herdr manages (metro-supervisor.mjs: a launchd job of the user, loopback only), with its logs and
// failure diagnostics. Stop asks for confirmation. M5.4 (ios-panel.mjs, ios-supervisor.mjs): prebuild, pods,
// build, install, run and stop of the iOS app on a chosen simulator, each a confirmed click; no Reload here.
//
// Polling: one observation every POLL_MS while the panel is open and the window visible; never two
// at once (a refresh asked during one runs once after it); none after close().

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, theme, home, appHome, readTextFile, checking, focused, spaces, panes, window, run } from "herdr";
import { resolveRnContext, herdrIo } from "./discovery.mjs";
import { observe, herdrSys, portHints } from "./observer.mjs";
import { iosInit, iosCycle, renderIos } from "./ios-panel.mjs";

const POLL_MS = 5000;
const newSid = () => Array.from({ length: 8 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
const FIND_NODE = 'p=$(command -v node) || p=-; echo "$p"';
const MANAGED_TEXT = { starting: "Starting", ready: "Ready", unresponsive: "Unresponsive", stopping: "Stopping", failed: "Failed", stopped: "Stopped", ended: "Stopped",
  "port-conflict": "Port conflict", external: "External server", unknown: "Unknown ownership", orphan: "Orphaned (its supervisor stopped)" };
const REASON_TEXT = {
  "panel-error": "The panel could not complete this action:",
  "expo-go-not-managed": "Expo Go projects are observed only: Herdr manages Metro for Expo development builds and React Native CLI apps.",
  "bundler-repack": "Re.Pack projects are observed only (not managed yet).",
  "loopback-not-supported": "This CLI version cannot be limited to loopback: Herdr does not start it (D-RN10).",
  "custom-start-script": "This project starts Metro with a custom command: Herdr does not guess it.",
  "dependencies-not-installed": "Dependencies are not installed: install them yourself first (Herdr never installs them).",
  "external-compatible": "A Metro server of this app already runs outside Herdr: use it (read-only).",
  "port-in-use": "The port is in use: choose another one.",
};
const STATE_TEXT = {
  none: "No Metro server detected", compatible: "Metro running for this app", "other-project": "Metro running for another project",
  "port-occupied": "Port used by something that is not this app's Metro", starting: "A server in this app is starting (not answering yet)",
  unresponsive: "A server does not answer", "unknown-identity": "Metro-compatible server of unknown project", "multiple-compatible": "Several servers name this app",
  conflict: "Contradictory evidence about this app's server", "servers-only": "Servers found (no app selected)", unknown: "Cannot list local servers",
};

export default class ReactNative extends View {
  init(_props, cx) {
    this.closed = false; this.busy = null; this.again = false; this.pick = null;
    this.ctx = null; this.obs = null; this.error = null; this.at = null; this.cycles = 0;
    this.home = home();
    this.app = appHome?.() ?? `${this.home}/.config/herdr-app`;
    this.dir = `${this.app}/mods/react-native`; this.base = `${this.app}/mods/react-native-runs`;
    this.sessions = []; this.planRes = null; this.planKey = null; this.port = null; this.portFor = null;
    this.acting = null; this.result = null; this.confirm = null; this.logsOpen = false; this.tail = null; this.node = undefined;
    iosInit(this); // M5.4: the iOS app on a simulator (its own supervisor and folder)
    if (checking()) return; // herdr-app check: no process, no polling
    this.io = herdrIo({ exec, readTextFile });
    this.sys = herdrSys({ exec, readTextFile, home: this.home });
    this.refresh(cx);
    cx.spawn(async (cx) => {
      while (!this.closed) {
        await cx.sleep(POLL_MS);
        if (this.closed) break;
        if (window()?.visible === false) continue; // hidden window: no polling
        this.refresh(cx);
      }
    });
  }

  close() { this.closed = true; }

  /** One observation at a time: a request during one is merged into one more run afterwards. */
  refresh(cx) {
    if (this.closed) return null;
    if (this.busy) { this.again = true; return this.busy; }
    this.busy = (async () => {
      do { this.again = false; await this.cycle(cx); } while (this.again && !this.closed);
    })().finally(() => { this.busy = null; cx.notify?.(); });
    return this.busy;
  }

  sources() {
    const f = focused();
    const sp = spaces().find((s) => s.id === f?.space) ?? null;
    const tabs = new Set((sp?.tabs ?? []).map((t) => t.id));
    const terms = panes().filter((p) => p.terminal && tabs.has(p.tab) && typeof p.cwd === "string").map((p) => p.cwd);
    return { home: this.home, space: sp ? { id: sp.id, folder: sp.folder ?? null } : null, project: this.pick, focusedCwd: f?.terminal ? f.cwd : null, terminalCwds: terms };
  }

  /** node: the PATH's, else the login shell's (a fixed command, no input in it); null if none. */
  async findNode() {
    if (this.node !== undefined) return this.node;
    const ok = (p) => (typeof p === "string" && /^\/[^\0\n]+\/node$/.test(p) ? p : null);
    let n = ok((await exec("/bin/sh", ["-c", FIND_NODE], { timeout: 5000 }).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").pop());
    if (!n) {
      const shell = (await exec("/bin/sh", ["-c", 'printf %s "${SHELL:-/bin/zsh}"']).catch(() => ({ stdout: "" }))).stdout || "/bin/zsh";
      if (/^\/(bin|usr\/bin|usr\/local\/bin|opt\/homebrew\/bin)\/(zsh|bash|sh|fish)$/.test(shell)) n = ok((await exec(shell, ["-lic", FIND_NODE], { timeout: 15000 }).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").pop());
    }
    this.node = n;
    return n;
  }

  /** The supervisor, by absolute paths, with validated arguments; its one JSON answer, or null. */
  async sup(args, timeout = 20000, script = "metro-supervisor.mjs") {
    const node = await this.findNode();
    if (!node) return null;
    if (script !== "metro-supervisor.mjs" && script !== "ios-supervisor.mjs") return null;
    const r = await exec(node, [`${this.dir}/${script}`, ...args], { timeout }).catch(() => null);
    try { return JSON.parse(String(r?.stdout ?? "").trim().split("\n").pop()); } catch { return null; }
  }

  /** This app's managed session: the live one, else the latest. */
  current() {
    const p = this.ctx?.project;
    if (!p) return null;
    const mine = this.sessions.filter((s) => s.project === p.dir);
    return mine.find((s) => s.alive !== false) ?? mine[0] ?? null;
  }

  async cycle(cx) {
    try {
      const ctx = await resolveRnContext(this.sources(), this.io);
      if (this.closed) return;
      const p = ctx.project;
      const hints = p ? await portHints(p.dir, this.sys.read) : [];
      if (p && this.portFor !== p.dir) { this.port = hints[0]?.port ?? 8081; this.portFor = p.dir; this.confirm = null; this.result = null; }
      const list = await this.sup(["--list", "--base", this.base]);
      this.sessions = list?.ok ? list.sessions : [];
      this.listUnknown = !list?.ok || list.unknown;
      const herdrPids = new Set(this.sessions.flatMap((s) => s.metroPids ?? []));
      const obs = await observe({ project: p, hints: this.port ? [{ port: this.port, source: "chosen" }, ...hints] : hints, herdrPids }, this.sys);
      if (this.closed) return;
      this.ctx = ctx; this.obs = obs;
      const cur = this.current();
      // What Start would do (and whether it may), when nothing of ours runs for this app.
      if (p && !(cur && cur.alive !== false)) {
        const r = await this.sup(["--plan", "--base", this.base, "--project", p.dir, "--port", String(this.port)]);
        this.planRes = r ?? { ok: false, reason: "supervisor-unavailable", detail: this.node === null ? "node was not found" : "no answer" };
      } else this.planRes = null;
      // Its logs: the tail the supervisor keeps (bounded; already redacted).
      if (cur) { try { this.tail = JSON.parse(await readTextFile(`${this.base}/${cur.sid}/tail.json`)); } catch { this.tail = null; } } else this.tail = null;
      await iosCycle(this, p, { exec, readTextFile });
      this.error = null; this.at = Date.now(); this.cycles++;
    } catch (e) { this.error = String(e?.message ?? e).slice(0, 200); }
    cx.notify?.();
  }

  /** Start: a person's click. One at a time; the supervisor checks everything again. */
  /** A click's work (M5.3.3). Herdr's Context is valid only during the call that handed it over; a click's
   *  work that continues after an await runs in cx.spawn, whose AsyncContext stays valid across awaits (and
   *  whose rejection Herdr reports). The body starts synchronously, still inside the click. */
  task(cx, f) { return cx.spawn(async (acx) => f(acx)); }

  /** start/stop with an AsyncContext: the action state is cleared whatever happens; failures are shown. */
  async act(cx, what, args, timeout) {
    this.acting = what; this.result = null;
    try {
      cx.notify?.();
      const r = await this.sup(args, timeout);
      this.result = r ?? { ok: false, reason: "supervisor-unavailable", detail: "no answer from the supervisor" };
    } catch (e) {
      this.result = { ok: false, reason: "panel-error", detail: `${what === "starting" ? "Start" : "Stop"} was not sent (${String(e?.message ?? e).slice(0, 160)}). Press ⟳ Refresh and try again.` };
    } finally {
      this.acting = null;
    }
    await this.refresh(cx);
  }

  async start(cx) {
    const p = this.ctx?.project;
    if (!p || this.acting || this.closed) return;
    await this.act(cx, "starting", ["--launch", "--base", this.base, "--sid", newSid(), "--project", p.dir, "--port", String(this.port)], 30000);
  }

  /** Stop: only after the person confirmed it; only a session of this folder, verified by the supervisor. */
  async stop(cx, s, orphan = false) {
    if (!s || this.acting || this.closed) return;
    this.confirm = null;
    await this.act(cx, "stopping", ["--stop", "--base", this.base, "--sid", s.sid, ...(orphan ? ["--orphan"] : [])], 45000);
  }

  /** The managed status shown, from the session (if any), the plan and the observation. */
  managedState() {
    const cur = this.current();
    if (cur?.alive) {
      if (cur.kind === "orphan") return "orphan";
      if (cur.kind !== "running") return "unknown";
      return cur.phase === "starting" || cur.phase === "ready" || cur.phase === "unresponsive" || cur.phase === "stopping" ? cur.phase : "unknown";
    }
    if (cur?.alive === null) return "unknown";
    if (this.planRes?.reason === "external-compatible") return "external";
    if (this.planRes?.reason === "port-in-use") return "port-conflict";
    if (cur && cur.phase === "failed" && (!this.result || this.result.ok)) return "failed";
    return "stopped";
  }

  render(cx) {
    const t = theme();
    const short = (p) => (typeof p === "string" && p.startsWith(this.home) ? "~" + p.slice(this.home.length) : p ?? "—");
    const note = (text, tone = t.dim) => div().text_size(11).text_color(tone).child(text);
    const kv = (k, v, tone = t.foreground) => h_flex().gap(8).child(div().w(120).text_size(11).text_color(t.dim).child(k)).child(div().flex_1().text_size(12).text_color(tone).child(String(v ?? "—")));
    const chip = (id, label, on, active = false) => div().id(id).px(8).py(1).rounded(6).border(1).text_size(11).border_color(active ? t.accent : t.border).bg(active ? t.selected : t.surface).text_color(t.foreground)
      .cursor_pointer().hover((x) => x.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation?.(); on(cx); }).child(label);
    const ver = (v) => (!v ? "—" : `${v.declared.spec ?? v.declared.peer ?? "?"}${v.declared.resolved ? ` (${v.declared.resolved})` : ""} · installed ${v.installed ?? "no"}`);

    let root = v_flex().id("rn-root").size_full().p(12).gap(10).bg(t.background)
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(14).text_color(t.foreground).child("React Native"))
        .child(note("Metro · external servers read-only"))
        .child(div().flex_1())
        .child(note(this.busy ? "observing…" : this.at ? `updated ${new Date(this.at).toLocaleTimeString()}` : ""))
        .child(chip("rn-refresh", "⟳ Refresh", (cx) => this.task(cx, (acx) => this.refresh(acx)))));

    const c = this.ctx, p = c?.project;
    if (this.error) root = root.child(note(`Observation failed: ${this.error}`, t.blocked));
    if (!c) return root.child(note(checking() ? "React Native observer" : "Looking…"));

    // The app.
    let app = v_flex().id("rn-app").gap(4).p(8).rounded(6).border(1).border_color(t.border);
    if (p) {
      app = app.child(h_flex().gap(8).child(div().text_size(13).text_color(t.foreground).child(p.label ?? p.name)).child(note(c.reason)).child(div().flex_1())
        .when(Boolean(this.pick), (el) => el.child(chip("rn-auto", "Auto", (cx) => { this.pick = null; this.task(cx, (acx) => this.refresh(acx)); }))))
        .child(kv("Folder", short(p.dir)))
        .child(kv("Framework", `${p.framework ?? "—"} · ${p.runtime ?? "—"}${p.devClient.declared ? ` · dev client declared${p.devClient.installed ? ", installed" : ", not installed"} (build on device: unknown)` : ""}`))
        .child(kv("React Native", ver(p.versions["react-native"])))
        .child(kv("Expo", ver(p.versions.expo)))
        .child(kv("Packages", p.packageManager.name))
        .child(kv("Bundler", `${p.bundler.type ?? "—"}${p.bundler.implicit ? " (framework default)" : ""}`))
        .child(kv("iOS", p.platforms.ios.status + (p.platforms.ios.schemes?.length ? ` · schemes ${p.platforms.ios.schemes.join(", ")}` : "")))
        .child(kv("Android", p.platforms.android.status + (p.platforms.android.applicationId && typeof p.platforms.android.applicationId === "string" ? ` · ${p.platforms.android.applicationId}` : "")))
        .children([...p.diagnostics, ...p.ambiguities.map((a) => ({ code: `ambiguous ${a.what}`, detail: a.note }))].slice(0, 6).map((d) => note(`• ${d.code}${d.detail ? `: ${d.detail}` : ""}`, t.working)));
    } else if (c.status === "choose") {
      app = app.child(note(`Several apps (${c.reason}): choose one`)).children(c.candidates.slice(0, 12).map((x, i) => chip(`rn-app-${i}`, `${x.label}  ${short(x.dir)}`, (cx) => { this.pick = x.dir; this.task(cx, (acx) => this.refresh(acx)); })));
    } else app = app.child(note(c.reason === "collection-not-scanned" ? "This space's folder holds many projects: open a terminal in your app" : "No React Native app here"));
    root = root.child(app);
    if (p) root = root.child(this.renderManaged(cx, { t, note, kv, chip, short }));
    if (p) root = root.child(renderIos(this, cx, { t, note, kv, chip, short, stopChip: (...a) => this.stopChip(...a) }, { focused, panes, run }));

    // Metro.
    const o = this.obs;
    if (o) {
      const tone = { compatible: t.done, conflict: t.blocked, "port-occupied": t.blocked, unresponsive: t.working, starting: t.working, "unknown-identity": t.working, "multiple-compatible": t.working }[o.state] ?? t.dim;
      let m = v_flex().id("rn-metro").gap(4).p(8).rounded(6).border(1).border_color(t.border)
        .child(h_flex().gap(8).child(div().text_size(13).text_color(tone).child(STATE_TEXT[o.state] ?? o.state)).when(Boolean(o.reason) && o.reason.toLowerCase() !== String(STATE_TEXT[o.state]).toLowerCase(), (el) => el.child(note(o.reason))))
        .child(note(`Looked at ${o.diagnostics.candidates} of ${o.diagnostics.listeners} local listeners${o.expectedPorts.length ? ` · expected port ${o.expectedPorts.join(", ")}` : ""}${o.diagnostics.truncated ? " · truncated" : ""} · ${o.diagnostics.ms} ms`));
      for (const s of o.servers.filter((s) => s.status === "running" || s.compatibility !== "n/a" || o.expectedPorts.includes(s.port))) {
        m = m.child(v_flex().id(`rn-server-${s.port}`).gap(2).p(6).rounded(4).bg(t.surface)
          .child(h_flex().gap(8).child(div().text_size(12).text_color(t.foreground).child(`:${s.port}`)).child(note(`${s.status} · ${s.binding} · ${s.ownership === "herdr" ? "managed by Herdr" : `${s.ownership} (read-only)`}`)).child(div().flex_1()).child(note(`${s.compatibility} · confidence ${s.confidence}`)))
          .child(note(`pid ${s.pid ?? "several"} · ${s.tool} · ${short(s.cwd)}`))
          .when(Boolean(s.headerRoot), (el) => el.child(note(`project root (status header): ${short(s.headerRoot)}`)))
          .children(s.notes.slice(0, 3).map((n) => note(`• ${n}`, t.working))));
      }
      root = root.child(m);
    }
    return root.child(note("Herdr starts and stops only the Metro it manages, when you ask. External servers are never stopped or changed. iOS: prebuild, pods and build run only when you confirm them, and the app only on the simulator you choose."));
  }

  /** Managed Metro: status, Start, Stop (distinct, confirmed), port choice, diagnostics, logs. */
  renderManaged(cx, { t, note, kv, chip, short }) {
    const cur = this.current(), st = this.managedState(), plan = this.planRes;
    const tone = { ready: t.done, starting: t.working, stopping: t.working, unresponsive: t.working, failed: t.blocked, "port-conflict": t.blocked, unknown: t.working, orphan: t.working, external: t.accent }[st] ?? t.dim;
    const alive = cur?.alive === true;
    let box = v_flex().id("rn-managed").gap(6).p(8).rounded(6).border(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(13).text_color(t.foreground).child("Managed Metro"))
        .child(div().id("rn-managed-state").text_size(12).text_color(tone).child(MANAGED_TEXT[st] ?? st))
        .child(div().flex_1())
        // The actions, once: never repeated in the logs below (UX6).
        .when(!alive && !this.acting && plan?.ok === true, (el) => el.child(chip("rn-start", `▶ Start Metro on :${this.port}`, (cx) => this.task(cx, (acx) => this.start(acx)))))
        .when(alive && cur.kind === "running" && cur.phase !== "stopping" && !this.acting && !this.confirm, (el) => el.child(this.stopChip("rn-stop", "■ Stop Metro", t, (cx) => { this.confirm = { sid: cur.sid, orphan: false }; cx.notify?.(); })))
        .when(alive && cur.kind === "orphan" && !this.acting && !this.confirm, (el) => el.child(this.stopChip("rn-stop-orphan", "■ Stop orphaned Metro", t, (cx) => { this.confirm = { sid: cur.sid, orphan: true }; cx.notify?.(); })))
        .when(Boolean(this.acting), (el) => el.child(note(this.acting === "starting" ? "starting…" : "stopping…"))));
    // Confirmation (UX5): what Stop does, before it does it.
    if (this.confirm && cur?.sid === this.confirm.sid) {
      box = box.child(v_flex().id("rn-confirm").gap(6).p(8).rounded(6).border(1).border_color(t.blocked)
        .child(div().text_size(12).text_color(t.foreground).child(`Stop Metro on ${cur.host ?? "localhost"}:${cur.port}?`))
        .child(note("Apps connected to it lose their development server: Fast Refresh and reloads stop until Metro runs again. Its logs are kept."))
        .child(h_flex().gap(8)
          .child(this.stopChip("rn-stop-confirm", this.confirm.orphan ? "■ Stop orphaned Metro" : "■ Stop Metro", t, (cx) => { const orphan = this.confirm?.orphan === true; this.task(cx, (acx) => this.stop(acx, cur, orphan)); }))
          .child(chip("rn-stop-cancel", "Cancel", (cx) => { this.confirm = null; cx.notify?.(); }))));
    }
    if (cur && (alive || cur.phase === "failed" || cur.phase === "stopped")) {
      box = box.child(kv("Server", `${cur.host ?? "?"}:${cur.port}${cur.metroPids?.length ? ` · pid ${cur.metroPids[0]}` : ""}`))
        .child(kv("Ownership", cur.kind === "running" || cur.kind === "orphan" ? `Herdr (session ${cur.sid}, launchd job dev.herdr.metro.${cur.sid})` : cur.alive === null ? "cannot be verified here" : `Herdr (session ${cur.sid}, ended)`))
        .child(kv("Strategy", cur.strategy ?? "—"));
      if (cur.reason && !alive) box = box.child(note(`${cur.phase === "failed" ? "Failed" : "Ended"}: ${cur.reason}`, cur.phase === "failed" ? t.blocked : t.dim));
      if (cur.exposure) box = box.child(note(`Listened on ${cur.exposure.join(", ")}: not loopback, so it was stopped (D-RN10)`, t.blocked));
      if (cur.forced) box = box.child(note("Its last stop was forced (the process did not end in time)", t.working));
    }
    if (this.result && !this.result.ok) box = box.child(note(`${REASON_TEXT[this.result.reason] ?? "Not done"}${this.result.detail ? ` ${typeof this.result.detail === "string" ? this.result.detail : ""}` : ""}`, t.blocked));
    if (!alive && plan) {
      if (plan.ok) box = box.child(note(`Start runs: ${String(plan.plan?.command ?? "").split(`${this.home}/`).join("~/")}`)).child(note(`with ${(plan.plan?.env ?? []).join(" ") || "no extra variables"} · in ${short(plan.plan?.cwd)} · ${plan.plan?.host}:${plan.plan?.port} only (loopback)`)).child(note((plan.plan?.checks ?? []).join("; ")));
      else box = box.child(note(`${REASON_TEXT[plan.reason] ?? `Not available: ${plan.reason}`}${typeof plan.detail === "string" ? ` ${plan.detail}` : ""}`, plan.reason === "external-compatible" ? t.dim : t.working));
      // Another port: offered, never switched to without a click.
      if (plan.suggestions?.length) box = box.child(h_flex().gap(6).items_center().child(note("Free ports:")).children(plan.suggestions.map((n) => chip(`rn-port-${n}`, `Use port ${n}`, (cx) => { this.port = n; this.result = null; this.task(cx, (acx) => this.refresh(acx)); }))));
      if (this.port !== 8081 && plan.ok) box = box.child(note(`Port ${this.port} is not the default: an app must be built or opened for this port (iOS: the port is in the build; Android: adb reverse tcp:${this.port}).`, t.working));
    }
    // Logs: a toggle and the lines, no actions repeated.
    if (cur) {
      const es = this.tail?.sid === cur.sid ? this.tail.entries ?? [] : [];
      box = box.child(h_flex().gap(8).items_center()
        .child(chip("rn-logs", `${this.logsOpen ? "▾" : "▸"} Server logs (${cur.seq ?? es.length})`, (cx) => { this.logsOpen = !this.logsOpen; cx.notify?.(); }, this.logsOpen))
        .child(note(`${short(this.base)}/${cur.sid}/metro.log`)));
      if (this.logsOpen) {
        box = box.child(note("Metro's own output. Expo also shows the app's console.log here; React Native CLI apps show JavaScript logs in React Native DevTools, not here."))
          .child(v_flex().id("rn-log-lines").gap(1).p(6).rounded(4).bg(t.surface)
            .children(es.slice(-200).map((e) => div().text_size(11).text_color(e.stream === "stderr" ? t.blocked : e.stream === "herdr" ? t.accent : t.foreground).child(`${e.stream === "herdr" ? "herdr " : e.stream === "stderr" ? "stderr " : ""}${e.text}`))));
      } else if (cur.phase === "failed") {
        const errs = es.filter((e) => e.stream === "stderr").slice(-5);
        if (errs.length) box = box.child(v_flex().id("rn-failure").gap(1).children(errs.map((e) => note(e.text, t.blocked))));
      }
    }
    return box;
  }

  stopChip(id, label, t, on) {
    return div().id(id).px(8).py(1).rounded(6).border(1).text_size(11).border_color(t.blocked).bg(t.surface).text_color(t.blocked)
      .cursor_pointer().hover((x) => x.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation?.(); on(cx); }).child(label);
  }
}
