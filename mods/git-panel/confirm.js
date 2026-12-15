// Modified by the herdr-developer-command-center contributors from herdr-powertools 5c4ca4a (Apache-2.0); see docs/PROVENANCE.md.
// Asks before something is deleted or discarded. Opened as a dialog with props { confirm: { title, detail,
// button, request } }: Enter confirms (leaves `request` for the panel, see ops.js), Esc cancels.
// Drawn like Herdr's own confirm, which can only run an app command.

import { div, svg } from "gpui-kit";
import { Checkbox, v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, theme } from "herdr";
import * as ops from "./ops.js";

const button = (t, id, label, bg, fg, onClick, disabled = false) =>
  h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(id === "no" ? t.input : bg).bg(bg).text_color(fg)
    .when(disabled, (el) => el.opacity(0.5))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88))).on_click(onClick).child(label);

export default class Confirm {
  init(cx) {
    this.includeUntracked = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
    // Phase B (patch 0009): the gate's dialog (confirm-gate.js). A discard is confirmed by
    // typing its name; the answer is sent once.
    const c = props()?.confirm ?? {};
    this.sent = false;
    if (c.gate && c.typed) {
      this.text = "";
      this.input = InputState.new({ value: "", placeholder: c.typed });
      this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
      this.input.on("submit", () => this.yes());
      this.input.focus();
      cx.timer.after(400, () => this.input.focus());
    }
  }

  ready(c) { return !this.sent && (!c.typed || this.text === c.typed); }

  yes() {
    const p = props();
    const c = p.confirm;
    if (c.gate) {
      if (!this.ready(c)) return;
      this.sent = true;
      closeOverlay(p.overlay);
      ops.request({ op: c.op, root: c.root, on: c.on, nonce: c.nonce, ...(c.typed ? { typed: this.text } : {}),
        ...(c.untrackedOption ? { includeUntracked: this.includeUntracked } : {}) });
      return;
    }
    if (c.untrackedOnly && !this.includeUntracked) return;
    closeOverlay(p.overlay);
    ops.request(c.request.op === "discard-all" ? { ...c.request, includeUntracked: this.includeUntracked } : c.request);
  }

  render() {
    const t = theme();
    const p = props() ?? {}, c = p.confirm ?? {};
    if (c.gate) return this.gated(t, p, c);
    const discardAll = c.request?.op === "discard-all";
    const blocked = c.untrackedOnly && !this.includeUntracked;
    const button = (id, label, bg, fg, onClick, disabled = false) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(id === "no" ? t.input : bg).bg(bg).text_color(fg)
        .disabled(disabled).when(disabled, (el) => el.opacity(0.5))
        .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88))).on_click(onClick).child(label);
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        // Not the Enter that chose this in the menu, still held down.
        if (e.key === "enter") { if (!e.is_held) this.yes(); }
        else if (e.key === "escape") closeOverlay(p.overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().gap(8).child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(t.foreground).child(c.title ?? "Are you sure?")).child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().flex_1().min_h(0).text_color(t.muted).child(c.detail ?? ""))
      .when(discardAll, (el) => el.child(
        Checkbox.new("include-untracked").checked(this.includeUntracked).flex_none()
          .h(26).px(4).justify_center().rounded(5).text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_change((checked, cx) => { this.includeUntracked = checked; cx.notify(); })
          .child(h_flex().gap(8).items_center()
            .child(h_flex().size(16).flex_none().items_center().justify_center().rounded(4).border_1()
              .border_color(this.includeUntracked ? t.accent : t.input)
              .when(this.includeUntracked, (box) => box.bg(t.accent).text_color(t.accent_foreground)
                .child(svg("mods/workspace-chrome/check.svg").size(12))))
            .child("Also remove untracked files")),
      ))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .text_size(12)
          .child(button("no", "Cancel", t.raised, t.foreground, () => closeOverlay(p.overlay)))
          .child(button("yes", c.button ?? "Confirm", t.solid, t.solid_foreground, () => this.yes(), Boolean(blocked))),
      );
  }

  // Phase B: operation, repository, branch, what is affected, warnings; typed text for a discard.
  gated(t, p, c) {
    const files = c.files ?? [], shown = files.slice(0, 10);
    const danger = Boolean(c.typed);
    return v_flex().id("confirm").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") { if (!e.is_held && !c.typed) this.yes(); }
        else if (e.key === "escape") closeOverlay(p.overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full().min_h(0).p(18).gap(10).rounded(8).bg(t.popover).text_size(12.5)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(danger ? t.ansi1 : t.foreground).child(c.title ?? "Confirm"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Esc")))
      .child(v_flex().gap(2).children((c.rows ?? []).map(([k, v]) => h_flex().gap(8)
        .child(div().w(86).flex_none().text_color(t.dim).child(k))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(String(v))))))
      .when(Boolean(c.message), (el) => el.child(div().px(8).py(6).rounded(6).bg(t.raised).text_color(t.foreground).max_h(52).overflow_hidden().child(c.message)))
      .when(files.length > 0, (el) => el.child(v_flex().gap(1)
        .child(div().text_size(11).text_color(t.dim).child(`${c.filesLabel ?? "Files"} · ${files.length}`))
        .children(shown.map((f) => div().truncate().font_family("JetBrains Mono").text_size(11.5).text_color(t.muted).child(f)))
        .when(files.length > shown.length, (x) => x.child(div().text_size(11).text_color(t.dim).child(`and ${files.length - shown.length} more`)))))
      .children((c.warnings ?? []).map((w) => div().text_color(t.blocked).child(w)))
      .when(Boolean(c.untrackedOption), (el) => el.child(
        Checkbox.new("include-untracked").checked(this.includeUntracked).flex_none().h(26).px(4).rounded(5).text_color(t.foreground)
          .cursor_pointer().on_change((checked, cx) => { this.includeUntracked = checked; cx.notify(); })
          .child(h_flex().gap(8).items_center()
            .child(h_flex().size(16).flex_none().items_center().justify_center().rounded(4).border_1()
              .border_color(this.includeUntracked ? t.accent : t.input).when(this.includeUntracked, (box) => box.bg(t.accent)))
            .child("Also remove untracked files (kept in the same stash)"))))
      .when(Boolean(c.typed), (el) => el.child(v_flex().gap(5)
        .child(div().text_size(11.5).text_color(t.dim).child(`Type “${c.typed}” to confirm`))
        .child(Input.new(this.input).h(34).px(10).rounded(8).border_1().border_color(this.text === c.typed ? t.accent : t.input).bg(t.background).text_size(12.8).text_color(t.foreground))))
      .child(div().flex_1().min_h(0))
      .child(h_flex().justify_end().gap(8).text_size(12)
        .child(button(t, "no", "Cancel", t.raised, t.foreground, () => closeOverlay(p.overlay)))
        .child(button(t, "yes", c.button ?? "Confirm", danger ? t.ansi1 : t.solid, t.solid_foreground, () => this.yes(), !this.ready(c))));
  }
}
