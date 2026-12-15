// herdr-local: Agent Ask dock for developer-command-center.
// A tab-row button ("Asks" + pending count) that shows/hides the `asks-panel` layout node, and
// the always-on host of the Asks engine (a hidden panel never runs, so detection lives here).
// Native sheet-tabs / sheet-side are untouched. Panels are mutually exclusive with Skillshare's.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, theme, layout, spaces, focused, nextCommand, exec } from "herdr";
import { LocalEngine } from "./local-engine.js";
import { readState, loadConfig, update } from "./upstream/state.js";
import { scrubFinished } from "./privacy.js";
import { writeDecision } from "./decisions.js";

const PANEL = "asks-panel";
const OTHER = "skillshare-panel";
const MAX_LOGGED = 300;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) { const f = find(child, id); if (f) return f; }
  return null;
}
const shown = (id) => { const n = find(layout(), id); return Boolean(n && !n.hidden); };

export default class AsksDock extends View {
  init(_props, cx) {
    this.engine = new LocalEngine();
    this.logged = new Set(JSON.parse(localStorage.getItem("logged") ?? "[]"));
    this.primed = false;
    this.otherWasShown = shown(OTHER);
    const config = (cx) => cx.spawn(async (cx) => { this.engine.config = await loadConfig(); cx.notify(); });
    config(cx);
    cx.timer.every(30000, config);
    cx.timer.every(1000, (cx) => { this.engine.tick(cx); this.exclusive(); this.logDelivered(cx); this.scrub(); });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle") this.toggle();
        else if (c === "open") this.open();
        cx.notify();
      }
    });
  }

  open() { if (shown(OTHER)) run("layout.hide", { id: OTHER }); this.otherWasShown = false; run("layout.show", { id: PANEL }); }
  toggle() { if (shown(PANEL)) run("layout.hide", { id: PANEL }); else this.open(); }

  // Skillshare opened (by its own button) while Asks shows: Asks steps aside. Only on Skillshare's
  // hidden → shown transition, so a person can still decide to keep both open.
  exclusive() {
    const other = shown(OTHER);
    if (other && !this.otherWasShown && shown(PANEL)) run("layout.hide", { id: PANEL });
    this.otherWasShown = other;
  }

  // One line per delivered answer (decisions.js). Answers delivered before this copy started are
  // not logged again.
  logDelivered(cx) {
    const cfg = this.engine.config?.decision_log;
    const delivered = readState().asks.filter((a) => a.state === "delivered" && !a.notice);
    if (!this.primed) { for (const a of delivered) this.logged.add(a.id); this.primed = true; this.saveLogged(); return; }
    const fresh = delivered.filter((a) => !this.logged.has(a.id));
    if (!fresh.length) return;
    for (const a of fresh) this.logged.add(a.id);
    this.saveLogged();
    const copies = fresh.map((a) => JSON.parse(JSON.stringify(a))); // scrub() empties the shared card next
    cx.spawn(async () => { for (const a of copies) { try { await writeDecision(exec, a, cfg, a.answered_at ?? Date.now()); } catch {} } });
  }

  // Finished cards lose their text (privacy.js); a delivered one only after its log line is taken.
  scrub() {
    update((s) => { const out = scrubFinished(s.asks, (a) => a.state !== "delivered" || a.notice || this.logged.has(a.id)); if (out) s.asks = out; });
  }

  saveLogged() { localStorage.setItem("logged", JSON.stringify([...this.logged].slice(-MAX_LOGGED))); }

  render(cx) {
    const t = theme(), on = shown(PANEL);
    if (shown(OTHER) && !this.otherWasShown && on) cx.timer.after(0, () => this.exclusive());
    const space = spaces().find((s) => s.active);
    const pending = readState().asks.filter((a) => a.state === "pending" && !a.notice);
    const here = pending.filter((a) => a.space === (space?.id ?? focused()?.space)).length, elsewhere = pending.length - here;
    const badge = h_flex().gap(3).items_center()
      .when(here > 0, (el) => el.child(div().h(16).min_w(16).px(5).rounded(8).flex().items_center().justify_center().text_size(10.5).font_semibold().bg(t.blocked).text_color(t.background).child(String(here))))
      .when(elsewhere > 0, (el) => el.child(div().text_size(10.5).text_color(t.dim).child(here ? `+${elsewhere}` : `${elsewhere} elsewhere`)));
    return h_flex().size_full().pr(6).items_center().justify_end().bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().id("toggle-asks").h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .accessibility_label("Agent Ask").tooltip("Agent Ask: questions your agents are waiting on")
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => this.toggle())
        .child(svg("mods/asks-dock/asks.svg").size(14)).child("Asks")
        .when(pending.length > 0, (el) => el.child(badge)));
  }
}
