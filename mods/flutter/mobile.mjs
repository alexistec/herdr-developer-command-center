// Mobile Workspace (M4.4.3): the contract between the Flutter workspace (props {workspace: true})
// and Devices in follow mode (props {follow: true}). The same file is in mods/flutter and
// mods/devices (a mod cannot import from another one); a test checks that both copies are equal.
//
//   shared("mobile.context") = { [tab]: Context }   written only by the Flutter workspace of that tab
//   shared("mobile.request") = { [tab]: Request }   written by that workspace, consumed (its own entry
//                                                   removed) by the Devices panel of the same tab
//
// Context: {v: 1, space, pane, project, projectName, target, device: {id, name, platform, kind} | null,
//           session: sid | null, phase, at}
// Request: {v: 1, op: "show", id, space, pane, device: {id, platform}, session: sid, at}
//
// Both are maps by tab: one key per purpose, never one key per message (M4.4.0: a single key loses
// concurrent writes; setShared(k, null) never removes a key). Entries of tabs that no longer exist
// are pruned by whoever writes; an entry of a tab that still exists is only ever replaced by the
// workspace of that tab. Nothing here starts, stops or boots anything: plain data.

export const CONTEXT = "mobile.context", REQUEST = "mobile.request", V = 1;
export const REQUEST_MS = 60000;            // an older request is stale: dropped, never replayed
export const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/; // a UDID, an adb serial, emulator-5554
const SID = /^[0-9a-f]{8}$/, REQ_ID = /^[0-9a-f]{16}$/;

const isMap = (x) => x && typeof x === "object" && !Array.isArray(x);

/** This copy's tab, pane and space, from the first render (M4.4.0 V2). `partial`: the tab is known,
 *  the pane is not (several panes of this mod in the tab, none focused). */
export function identify({ focused, panes, spaces }, mod) {
  const f = focused();
  const mine = (panes() ?? []).filter((p) => p.mod === mod && p.tab === f?.tab);
  const pane = mine.find((p) => p.pane === f?.pane)?.pane ?? (mine.length === 1 ? mine[0].pane : null);
  const space = (spaces() ?? []).find((x) => (x.tabs ?? []).some((tb) => tb.id === f?.tab)) ?? null;
  return space && f?.tab
    ? { status: pane ? "ok" : "partial", tab: f.tab, pane, space: space.id }
    : { status: "unlinked", tab: null, pane: null, space: null, why: !f ? "nothing is focused" : "its space was not found" };
}

/** The tabs that exist now, or null when that cannot be told (then nothing is pruned). */
export function liveTabs(spaces) {
  const list = spaces() ?? [];
  if (!list.length) return null;
  return new Set(list.flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
}

/** A copy of the map without the entries of tabs that are gone (and old requests). */
export function prune(map, tabs, { maxAge = 0, now = Date.now() } = {}) {
  const out = {};
  for (const [tab, e] of Object.entries(isMap(map) ? map : {})) {
    if (!isMap(e)) continue;
    if (tabs && !tabs.has(tab)) continue;
    if (maxAge && !(now - Number(e.at) <= maxAge)) continue;
    out[tab] = e;
  }
  return out;
}

/** A device as both panels name it: the id Flutter and Devices use (UDID, adb serial), never a name. */
export function deviceOf(d) {
  if (!isMap(d) || typeof d.id !== "string" || !DEVICE_ID.test(d.id)) return null;
  const platform = d.platform === "ios" || d.platform === "android" ? d.platform : null;
  return { id: d.id, name: typeof d.name === "string" ? d.name.slice(0, 120) : d.id, platform, kind: typeof d.kind === "string" ? d.kind : null };
}

/** The context the Flutter workspace of `id.tab` published, checked against what is live now.
 *  status: ok · none (nothing published) · invalid · other-space · closed (its pane is gone). */
export function readContext(raw, id, panes) {
  const e = isMap(raw) ? raw[id.tab] : null;
  if (!e) return { status: "none", entry: null };
  if (!isMap(e) || e.v !== V || typeof e.pane !== "string") return { status: "invalid", entry: null };
  if (e.space !== id.space) return { status: "other-space", entry: null };
  const alive = (panes() ?? []).some((p) => p.pane === e.pane && p.mod === "flutter" && p.tab === id.tab);
  const entry = { ...e, device: e.device == null ? null : deviceOf(e.device), session: SID.test(e.session ?? "") ? e.session : null };
  if (e.device != null && !entry.device) return { status: "invalid", entry: null };
  return { status: alive ? "ok" : "closed", entry };
}

/** The request for `id.tab`, checked: what to do with it, and why. Never acted on twice (`handled`). */
export function readRequest(raw, id, ctx, { now = Date.now(), handled = null } = {}) {
  const r = isMap(raw) ? raw[id.tab] : null;
  if (!r) return { status: "none", req: null };
  if (!isMap(r) || r.v !== V || r.op !== "show" || !REQ_ID.test(r.id ?? "") || !SID.test(r.session ?? "") || !deviceOf(r.device)) return { status: "invalid", req: null };
  if (handled && handled === r.id) return { status: "handled", req: r };
  if (!(now - Number(r.at) <= REQUEST_MS) || Number(r.at) > now + 5000) return { status: "stale", req: r };
  if (r.space !== id.space) return { status: "mismatch", req: r, why: "another space" };
  if (ctx?.status !== "ok") return { status: "wait", req: r, why: "the workspace's context is not there yet" };
  const c = ctx.entry;
  if (c.pane !== r.pane) return { status: "mismatch", req: r, why: "another workspace" };
  if (c.device?.id !== r.device.id) return { status: "mismatch", req: r, why: "the workspace's device changed" };
  // The session the Run started is attached once flutterctl list sees it (a few seconds): wait for it.
  if (c.session !== r.session) return { status: "wait", req: r, why: "waiting for the new session" };
  return { status: "ok", req: r };
}

export const newRequestId = () => Array.from({ length: 16 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
