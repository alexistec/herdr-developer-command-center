// iOS Run Manager (M5.4): the panel's iOS section. State and rendering for one view (main.js), with the
// lessons of M5.3.3: every click's work runs in cx.spawn (an AsyncContext, valid across awaits), the busy
// state is cleared in finally, failures are shown, polling is bounded, and everything shown comes from the
// supervisor's files, so two panels agree. Every action is a person's click; the preparation steps and Stop
// App are confirmed first. The panel never boots a simulator (Devices does, when a person asks) and never
// starts Metro for the app (the managed Metro above must already be ready).
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

export const IOS_IDLE_MS = 15000;   // without a running operation, the simulators are listed at most this often
const OP_TEXT = { prebuild: "Prebuild", pods: "Install Pods", build: "Build" };
const PHASE_TEXT = { running: "running", cancelling: "cancelling", succeeded: "succeeded", failed: "failed", cancelled: "cancelled", lost: "ended unexpectedly", starting: "starting" };
const FIND_POD = 'p=$(command -v pod) || p=-; echo "$p"';
const IOS_REASON = {
  "panel-error": "The panel could not complete this action:", "supervisor-unavailable": "The iOS supervisor did not answer:", busy: "Not started:", simulator: "Not started:",
  "native-exists": "Not started:", "not-booted": "Not done:", "metro-not-ready": "Not opened:", "not-built": "Not installed:", "not-installed": "Not opened:",
};

export function iosInit(v) {
  v.ios = null; v.iosAt = 0; v.iosFor = null; v.udid = null; v.iosActing = null; v.iosConfirm = null; v.iosResult = null;
  v.iosLogsOpen = false; v.iosTail = null; v.pod = undefined; v.iosOpened = null; v.iosBase = `${v.base}/ios`;
}

/** CocoaPods: the PATH's, else the login shell's (a fixed command); a path ending in /pod, or null. */
export async function findPod(v, exec) {
  if (v.pod !== undefined) return v.pod;
  const ok = (p) => (typeof p === "string" && /^\/[^\0\n]+\/pod$/.test(p) ? p : null);
  let p = ok((await exec("/bin/sh", ["-c", FIND_POD], { timeout: 5000 }).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").pop());
  if (!p) {
    const shell = (await exec("/bin/sh", ["-c", 'printf %s "${SHELL:-/bin/zsh}"']).catch(() => ({ stdout: "" }))).stdout || "/bin/zsh";
    if (/^\/(bin|usr\/bin|usr\/local\/bin|opt\/homebrew\/bin)\/(zsh|bash|sh|fish)$/.test(shell)) p = ok((await exec(shell, ["-lic", FIND_POD], { timeout: 15000 }).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").pop());
  }
  v.pod = p;
  return p;
}

const running = (v) => (v.ios?.ops ?? []).find((o) => o.alive === true || o.phase === "running" || o.phase === "cancelling") ?? null;

/** The iOS status, bounded: every cycle while an operation runs or after an action, else every IOS_IDLE_MS. */
export async function iosCycle(v, p, { exec, readTextFile }, force = false) {
  if (!p) { v.ios = null; return; }
  if (v.iosFor !== p.dir) { v.ios = null; v.iosFor = p.dir; v.udid = null; v.iosConfirm = null; v.iosResult = null; v.iosTail = null; v.iosOpened = null; force = true; }
  if (!force && !running(v) && Date.now() - v.iosAt < IOS_IDLE_MS) return;
  const pod = await findPod(v, exec);
  const r = await v.sup(["--status", "--base", v.iosBase, "--project", p.dir, ...(v.udid ? ["--udid", v.udid] : []), ...(pod ? ["--pod", pod] : [])], 30000, "ios-supervisor.mjs");
  if (v.closed) return;
  v.ios = r ?? { ok: false, reason: "supervisor-unavailable", detail: "no answer" };
  v.iosAt = Date.now();
  const op = v.ios.ops?.[0];
  if (op) { try { v.iosTail = JSON.parse(await readTextFile(`${v.iosBase}/${op.sid}/tail.json`)); } catch { v.iosTail = null; } } else v.iosTail = null;
}

/** One iOS action with an AsyncContext: the busy state is cleared whatever happens; the result is shown. */
export async function iosAct(v, cx, what, steps) {
  if (v.iosActing || v.closed) return;
  v.iosActing = what; v.iosResult = null; v.iosConfirm = null;
  try {
    cx.notify?.();
    for (const [args, timeout] of steps) {
      const r = await v.sup(args, timeout, "ios-supervisor.mjs");
      v.iosResult = r ? { ...r, what } : { ok: false, what, reason: "supervisor-unavailable", detail: "no answer from the iOS supervisor" };
      if (!v.iosResult.ok) break;
    }
  } catch (e) {
    v.iosResult = { ok: false, what, reason: "panel-error", detail: `${what} was not sent (${String(e?.message ?? e).slice(0, 160)}). Press ⟳ Refresh and try again.` };
  } finally {
    v.iosActing = null;
  }
  if (v.iosResult?.ok && what === "Install and Run") v.iosOpened = { at: Date.now(), udid: v.udid, pid: v.iosResult.pid };
  v.iosAt = 0;
  await v.refresh(cx);
}

const opSid = () => Array.from({ length: 8 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
export function startOp(v, cx, op) {
  const p = v.ctx?.project;
  if (!p) return;
  const args = ["--start", "--op", op, "--base", v.iosBase, "--project", p.dir, "--sid", opSid(), ...(op === "build" ? ["--udid", v.udid] : []), ...(v.pod ? ["--pod", v.pod] : [])];
  return v.task(cx, (acx) => iosAct(v, acx, OP_TEXT[op], [[args, 30000]]));
}

/** Show screen: Devices beside this panel (a plain one: no follow mode, no shared context), or the one this tab has. */
export function showScreen(v, { focused, panes, run }) {
  const f = focused();
  const all = panes() ?? [];
  const dev = all.find((p) => p.mod === "devices" && p.tab === f?.tab);
  if (dev) return run("pane.focus", { pane: dev.pane });
  const mine = all.filter((p) => p.mod === "react-native" && p.tab === f?.tab);
  const me = mine.find((p) => p.pane === f?.pane) ?? (mine.length === 1 ? mine[0] : null);
  if (me) run("pane.split", { direction: "right", pane: me.pane, mod: "devices", props: {} });
}

/** The section. h: render helpers of main.js; api: herdr functions for Show screen. */
export function renderIos(v, cx, { t, note, kv, chip, short, stopChip }, api) {
  const s = v.ios;
  let box = v_flex().id("rn-ios").gap(6).p(8).rounded(6).border(1).border_color(t.border);
  const op = running(v), last = s?.ops?.[0] ?? null;
  const head = h_flex().gap(8).items_center()
    .child(div().text_size(13).text_color(t.foreground).child("iOS app (simulator)"))
    .child(div().id("rn-ios-state").text_size(12).text_color(op ? t.working : s?.app?.pid ? t.done : t.dim)
      .child(op ? `${OP_TEXT[op.op]} ${PHASE_TEXT[op.phase] ?? op.phase}…` : s?.app?.pid ? `Running (pid ${s.app.pid})` : s?.native ? `Native: ${s.native.state}` : ""))
    .child(div().flex_1())
    .child(chip("rn-ios-screen", "Show screen", () => showScreen(v, api)))
    .when(Boolean(v.iosActing), (el) => el.child(note(`${v.iosActing}…`)));
  box = box.child(head);
  if (!s) return box.child(note("Looking…"));
  if (!s.ok) return box.child(note(`${IOS_REASON[s.reason] ?? "Not available:"} ${s.reason}${s.detail ? ` ${s.detail}` : ""}`, t.blocked));

  // Simulators: an explicit choice, by UDID (two can share a name). A protected one cannot be chosen.
  box = box.child(note(s.simError ? `Simulators: ${s.simError}` : "Choose the simulator (Herdr never chooses one by its name):", s.simError ? t.blocked : t.dim));
  for (const m of s.simulators ?? []) {
    const sel = v.udid === m.udid;
    const label = `${sel ? "● " : "○ "}${m.name} · ${m.runtime} · ${m.state}`;
    box = box.child(h_flex().id(`rn-sim-${m.udid}`).gap(8).items_center()
      .child(m.protected ? div().id(`rn-sim-pick-${m.udid}`).px(8).py(1).text_size(11).text_color(t.dim).child(label)
        : chip(`rn-sim-pick-${m.udid}`, label, (cx) => { v.udid = m.udid; v.iosConfirm = null; v.iosResult = null; v.iosAt = 0; v.task(cx, (acx) => v.refresh(acx)); }, sel))
      .child(note(m.protected ? m.why : m.udid, m.protected ? t.working : t.dim)));
  }
  const sim = (s.simulators ?? []).find((m) => m.udid === v.udid) ?? null;
  if (v.udid && !sim) box = box.child(note("The chosen simulator is no longer listed: choose again", t.working));
  if (sim && sim.state !== "Booted") box = box.child(note(`${sim.name} is ${sim.state}: boot it in Devices (Show screen). This panel never boots simulators.`, t.working));

  // Native preparation.
  const nat = s.native;
  box = box.child(kv("Native iOS", `${nat.state}${nat.why ? ` · ${nat.why}` : ""}`, nat.state === "ready" ? t.done : nat.state === "unsupported" ? t.blocked : t.working));
  if (nat.workspace) box = box.child(kv("Workspace", `${short(nat.workspace)} · scheme ${nat.scheme ?? "—"} · Debug`));
  if (nat.bundleId) box = box.child(kv("Bundle id", `${nat.bundleId}${nat.devScheme ? ` · dev client ${nat.devScheme}://` : ""}`));

  // The current Metro (managed, above): Install and Run connects the app to it; Herdr never starts another.
  const cur = v.current?.(), metroReady = cur?.alive === true && cur.kind === "running" && cur.phase === "ready";
  box = box.child(kv("Metro", metroReady ? `managed session ${cur.sid} ready on ${cur.host ?? "localhost"}:${cur.port} · the app is pointed at http://[::1]:${cur.port}${s.o1 ? "" : " (unverified)"}` : "no managed Metro ready: start it above first (Install and Run never starts one)", metroReady ? t.done : t.working));

  // Actions: each once, enabled only when it may run.
  const idle = !v.iosActing && !op && !v.iosConfirm;
  const built = s.built && sim && s.built.bundleId === nat.bundleId;
  const acts = h_flex().gap(6).items_center().flex_wrap()
    .when(idle && s.plans.prebuild?.op === "prebuild", (el) => el.child(chip("rn-ios-prebuild", "Prebuild…", (cx) => { v.iosConfirm = { op: "prebuild" }; cx.notify?.(); })))
    .when(idle && s.plans.pods?.op === "pods", (el) => el.child(chip("rn-ios-pods", "Install Pods…", (cx) => { v.iosConfirm = { op: "pods" }; cx.notify?.(); })))
    .when(idle && s.plans.build?.op === "build" && Boolean(sim) && !sim.protected, (el) => el.child(chip("rn-ios-build", "Build…", (cx) => { v.iosConfirm = { op: "build", udid: v.udid }; cx.notify?.(); })))
    .when(Boolean(op) && op.phase === "running" && !v.iosActing, (el) => el.child(stopChip("rn-ios-cancel", `Cancel ${OP_TEXT[op.op]}`, t, (cx) => v.task(cx, (acx) => iosAct(v, acx, "Cancel", [[["--cancel", "--base", v.iosBase, "--sid", op.sid], 20000]])))))
    .when(idle && Boolean(built) && sim?.state === "Booted" && metroReady, (el) => el.child(chip("rn-ios-run", "▶ Install and Run", (cx) => v.task(cx, (acx) => iosAct(v, acx, "Install and Run", [
      [["--install", "--base", v.iosBase, "--project", v.ctx.project.dir, "--udid", v.udid], 200000],
      [["--open", "--base", v.iosBase, "--project", v.ctx.project.dir, "--udid", v.udid, "--port", String(cur.port)], 90000]])))))
    .when(idle && Boolean(s.app?.pid), (el) => el.child(stopChip("rn-ios-stop", "■ Stop App…", t, (cx) => { v.iosConfirm = { op: "stop-app", udid: v.udid }; cx.notify?.(); })));
  box = box.child(acts);
  if (s.plans.prebuild && !s.plans.prebuild.op && nat.state === "absent") box = box.child(note(`Prebuild not available: ${s.plans.prebuild.reason}${s.plans.prebuild.detail ? ` (${s.plans.prebuild.detail})` : ""}`, t.working));
  if (s.plans.pods && !s.plans.pods.op && s.plans.pods.reason === "pod-not-found") box = box.child(note("CocoaPods (pod) was not found: Herdr installs nothing globally", t.blocked));
  if (s.built && sim && !s.app?.installed) box = box.child(note(`Built for ${sim.name} (${new Date(s.built.at).toLocaleTimeString()}, operation ${s.built.sid}): not installed yet`));
  if (built && sim?.state === "Booted" && !metroReady) box = box.child(note("Install and Run waits for the managed Metro to be ready", t.working));

  // Confirmation: exactly what will run, before it runs.
  const c = v.iosConfirm;
  if (c) {
    const plan = c.op === "stop-app" ? null : s.plans[c.op];
    let cf = v_flex().id("rn-ios-confirm").gap(4).p(8).rounded(6).border(1).border_color(t.blocked);
    if (c.op === "stop-app") {
      cf = cf.child(div().text_size(12).text_color(t.foreground).child(`Stop ${nat.bundleId} on ${sim?.name ?? c.udid}?`))
        .child(note("simctl terminate: only the app. Metro, the simulator and its screen in Devices keep running."));
    } else if (plan?.op) {
      cf = cf.child(div().text_size(12).text_color(t.foreground).child(`${OP_TEXT[c.op]}: this runs`))
        .child(note(plan.command, t.foreground)).child(note(`in ${short(plan.cwd)}${plan.env?.length ? ` · with ${plan.env.join(" ")}` : ""}`))
        .child(note(c.op === "prebuild" ? "Creates ios/ from Expo's local template (no download, no dependency installation, never --clean). Files created or changed are listed afterwards."
          : c.op === "pods" ? `Runs the Podfile (Ruby, which runs node) and downloads pods from the network: ${plan.network.join("; ")}. Writes ios/Pods, ios/Podfile.lock and the workspace; caches in ~/Library/Caches/CocoaPods.`
          : `Runs the project's build scripts (Xcode script phases of CocoaPods, Expo and React Native) for ${sim?.name ?? ""} ${c.udid}. Debug, unsigned, simulator only.`, t.working));
    } else cf = cf.child(note("This step is no longer available.", t.working));
    cf = cf.child(h_flex().gap(8)
      .when(c.op === "stop-app" || Boolean(plan?.op), (el) => el.child(c.op === "stop-app"
        ? stopChip("rn-ios-confirm-go", "■ Stop App", t, (cx) => v.task(cx, (acx) => iosAct(v, acx, "Stop App", [[["--stop-app", "--base", v.iosBase, "--project", v.ctx.project.dir, "--udid", c.udid], 30000]])))
        : chip("rn-ios-confirm-go", `Run ${OP_TEXT[c.op]}`, (cx) => startOp(v, cx, c.op))))
      .child(chip("rn-ios-confirm-cancel", "Cancel", (cx) => { v.iosConfirm = null; cx.notify?.(); })));
    box = box.child(cf);
  }
  if (v.iosResult && !v.iosResult.ok) box = box.child(note(`${v.iosResult.what}: ${IOS_REASON[v.iosResult.reason] ?? "Not done:"} ${typeof v.iosResult.detail === "string" ? v.iosResult.detail : v.iosResult.reason}`, t.blocked));
  if (v.iosResult?.ok && v.iosResult.what === "Install and Run") box = box.child(note(`Opened on ${sim?.name ?? "the simulator"} (pid ${v.iosResult.pid}), pointed at Metro ${v.iosResult.metro}`, t.done));

  // The app now, and Metro's view of it.
  if (s.app) box = box.child(kv("App", s.app.pid ? `running · pid ${s.app.pid}` : s.app.installed ? "installed · not running" : "not installed", s.app.pid ? t.done : t.dim));
  if (metroReady && v.tail?.sid === cur.sid) {
    const b = [...(v.tail.entries ?? [])].reverse().find((e) => /\biOS\b.*\bBundl/i.test(e.text));
    if (b) box = box.child(kv("Last iOS bundle", `${new Date(b.t).toLocaleTimeString()} · ${b.text.slice(0, 120)}${v.iosOpened && b.t < v.iosOpened.at ? " (before the last Install and Run)" : ""}`, v.iosOpened && b.t >= v.iosOpened.at ? t.done : t.dim));
    else if (v.iosOpened) box = box.child(kv("Last iOS bundle", "none yet since the app was opened", t.working));
  }

  // The latest operation: current or historical, said which; its result, files, first errors and logs.
  if (last) {
    const when = last.endedAt ? `ended ${new Date(last.endedAt).toLocaleTimeString()}` : `started ${new Date(last.startedAt).toLocaleTimeString()}`;
    const tone = { succeeded: t.done, failed: t.blocked, lost: t.blocked, cancelled: t.dim }[last.phase] ?? t.working;
    box = box.child(kv(op ? "Operation" : "Last operation", `${OP_TEXT[last.op]} · ${PHASE_TEXT[last.phase] ?? last.phase} · ${when} · ${last.sid}`, tone));
    if (last.step && op) box = box.child(note(last.step));
    if (last.reason && !op) box = box.child(note(last.reason, tone));
    if (last.files && !op) box = box.child(note(`Files: ${last.files.created.count} created, ${last.files.modified.count} modified, ${last.files.deleted.count} deleted · package.json ${last.files.packageJson} · app.json ${last.files.appJson}`, [last.files.packageJson, last.files.appJson, last.files.packageLock].includes("CHANGED") ? t.working : t.dim));
    if (last.phase === "failed" && last.diag?.length) box = box.child(v_flex().id("rn-ios-diag").gap(1).children(last.diag.slice(0, 8).map((d) => note(d, t.blocked))));
    const es = v.iosTail?.sid === last.sid ? v.iosTail.entries ?? [] : [];
    box = box.child(h_flex().gap(8).items_center()
      .child(chip("rn-ios-logs", `${v.iosLogsOpen ? "▾" : "▸"} ${OP_TEXT[last.op]} logs (${last.seq ?? es.length})`, (cx) => { v.iosLogsOpen = !v.iosLogsOpen; cx.notify?.(); }, v.iosLogsOpen))
      .child(note(`${short(v.iosBase)}/${last.sid}/op.log`)));
    if (v.iosLogsOpen) box = box.child(v_flex().id("rn-ios-log-lines").gap(1).p(6).rounded(4).bg(t.surface)
      .children(es.slice(-200).map((e) => div().text_size(11).text_color(e.stream === "stderr" ? t.blocked : e.stream === "herdr" ? t.accent : t.foreground).child(`${e.stream === "herdr" ? "herdr " : ""}${e.text}`))));
    if (last.files?.created.count && v.iosLogsOpen) box = box.child(note(`Created: ${last.files.created.list.slice(0, 30).join(", ")}${last.files.created.count > 30 ? " …" : ""}`));
    if (last.files?.modified.count && v.iosLogsOpen) box = box.child(note(`Modified: ${last.files.modified.list.join(", ")}`, t.working));
  }
  return box;
}
