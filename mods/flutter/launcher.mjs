// Mobile Workspace launcher (M4.4.4): plain data rules, no Herdr calls. The palette's "Open Mobile
// Workspace" opens the Flutter mod as a dialog (mod.open); main.js runs these rules there.
//
//   shared("mobile.launch") = { [tab]: Launch }   the app chosen for a workspace tab, handed over by
//                                                 the launcher (or a restore) and consumed by the
//                                                 Flutter workspace of that tab
//   Launch: {v: 1, id, space, project, label, devices: boolean, origin: {space, tab, terminal, cwd}, at}
//
// A workspace is found by its space, its tab and its app's canonical folder (the context the
// workspace published, or a launch still being opened), never by the tab's name.
import { V } from "./mobile.mjs";

export const LAUNCH = "mobile.launch", LAUNCH_MS = 120000, NARROW = 720;
const ID = /^[0-9a-f]{16}$/;
const isMap = (x) => x && typeof x === "object" && !Array.isArray(x);

/** A launch for `tab`, checked (format, age); null when there is none or it is not usable. */
export function readLaunch(raw, tab, now = Date.now()) {
  const l = isMap(raw) ? raw[tab] : null;
  if (!isMap(l) || l.v !== V || !ID.test(l.id ?? "") || typeof l.project !== "string" || !l.project.startsWith("/")) return null;
  if (!(now - Number(l.at) <= LAUNCH_MS) || Number(l.at) > now + 5000) return null;
  return { ...l, devices: l.devices === true };
}

/** The workspaces of `project` in `space`, by what is live now:
 *  complete · no-devices (its Devices pane is gone) · no-flutter (only Devices left) · creating. */
export function findWorkspaces({ context, launch, spaces, panes, space, project, now = Date.now() }) {
  const sp = (spaces ?? []).find((s) => s.id === space);
  const out = [];
  for (const tb of sp?.tabs ?? []) {
    const c = isMap(context) ? context[tb.id] : null;
    const l = readLaunch(launch, tb.id, now);
    const owned = (isMap(c) && c.space === space && c.project === project) || (l && l.space === space && l.project === project);
    if (!owned) continue;
    const here = (panes ?? []).filter((p) => p.tab === tb.id);
    const flutter = here.filter((p) => p.mod === "flutter").map((p) => p.pane);
    const devices = here.filter((p) => p.mod === "devices").map((p) => p.pane);
    const terminals = here.filter((p) => p.terminal).length;
    if (!flutter.length && !devices.length) { if (l) out.push({ tab: tb.id, name: tb.name ?? null, status: "creating", flutter, devices, terminals }); continue; }
    const status = flutter.length && devices.length ? "complete" : flutter.length ? (l && !isMap(c) ? "creating" : "no-devices") : "no-flutter";
    out.push({ tab: tb.id, name: tb.name ?? null, status, flutter, devices, terminals });
  }
  return out;
}

/** "📱 <app>"; with the folder when another workspace already shows that app name for another app. */
export function tabName(project, label, context) {
  const name = String(label ?? project.split("/").pop()).slice(0, 48);
  const clash = Object.values(isMap(context) ? context : {}).some((c) => isMap(c) && c.projectName === name.split(" · ")[0] && c.project && c.project !== project);
  const tail = project.split("/").slice(-2).join("/");
  return `📱 ${clash && !name.includes(" · ") ? `${name} · ${tail}` : name}`;
}

/** Side by side, or one under the other when the tab is narrow (logical px: window px / zoom). */
export const splitDirection = (width, zoom = 1) => (Number(width) / (Number(zoom) || 1) < NARROW ? "down" : "right");

/** The tabs of `space` that appeared since `before` (a Set of tab ids). */
export const newTabs = (spaces, space, before) => ((spaces ?? []).find((s) => s.id === space)?.tabs ?? []).map((t) => t.id).filter((id) => !before.has(id));
