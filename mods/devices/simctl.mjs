// Devices — iOS simulators (M3.3): the pure part, shared by the mod (QuickJS) and the tests.
// Only Apple's public `xcrun simctl`: list, boot, bootstatus, shutdown, io screenshot. Simulators
// are never created, erased or deleted; nothing is installed.

export const UDID = (s) => typeof s === "string" && /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(s);

const json = (t) => { try { return JSON.parse(t); } catch { return null; } };

/** `simctl list -j runtimes` -> [{id, name, version, available}] (iOS first, then by version). */
export function parseRuntimes(text) {
  const o = json(text);
  if (!Array.isArray(o?.runtimes)) return null;
  return o.runtimes.filter((r) => typeof r?.identifier === "string").map((r) => ({
    id: r.identifier, name: String(r.name ?? r.identifier).slice(0, 60), version: String(r.version ?? ""),
    platform: String(r.platform ?? ""), available: r.isAvailable === true, why: r.isAvailable === true ? null : String(r.availabilityError ?? "unavailable").slice(0, 120),
  }));
}

/** `simctl list -j devices` -> [{udid, name, runtime, state, available, why}]. */
export function parseSimDevices(text) {
  const o = json(text);
  if (!o || typeof o.devices !== "object" || o.devices === null) return null;
  const out = [];
  for (const [runtime, list] of Object.entries(o.devices)) {
    if (!Array.isArray(list)) continue;
    for (const d of list) {
      if (!UDID(d?.udid)) continue;
      out.push({ udid: d.udid, name: String(d.name ?? d.udid).slice(0, 60), runtime, state: String(d.state ?? "Unknown"),
        available: d.isAvailable === true, why: d.isAvailable === true ? null : String(d.availabilityError ?? "unavailable").slice(0, 120) });
    }
  }
  return out;
}

/** A runtime id's readable name when the runtime list doesn't have it: "iOS 26.2". */
export function runtimeLabel(id, runtimes = []) {
  const r = runtimes.find((x) => x.id === id);
  if (r) return r.name;
  const m = /SimRuntime\.([A-Za-z]+)-(\d+)-(\d+)/.exec(id ?? "");
  return m ? `${m[1]} ${m[2]}.${m[3]}` : String(id ?? "?");
}

/**
 * One row per simulator. state: shutdown · booting · booted · shutting-down · unavailable.
 * origin "herdr" when this panel booted it, else "outside" (Xcode, flutter, a terminal): shutting
 * one of those down needs a confirmation. iPhones first, then iPads, others; booted ones first.
 */
export function simRows({ sims = [], runtimes = [], launched = {}, settling = {}, stopping = {} }) {
  const fam = (n) => (/^iPhone/.test(n) ? 0 : /^iPad/.test(n) ? 1 : 2);
  const rows = sims.map((s) => {
    let state = !s.available ? "unavailable"
      : s.state === "Booted" ? (settling[s.udid] ? "booting" : "booted")
      : s.state === "Booting" ? "booting"
      : s.state === "Shutting Down" ? "shutting-down"
      : s.state === "Shutdown" ? "shutdown" : s.state.toLowerCase();
    if (stopping[s.udid] && (state === "booted" || state === "booting")) state = "shutting-down";
    const origin = state === "shutdown" || state === "unavailable" ? null : launched[s.udid] ? "herdr" : "outside";
    const actions = state === "shutdown" ? ["boot"] : state === "booted" ? ["preview", "window", "shutdown"] : state === "booting" ? ["shutdown"] : [];
    return { kind: "ios", id: s.udid, udid: s.udid, name: s.name, detail: runtimeLabel(s.runtime, runtimes), runtime: s.runtime, state, origin, actions, why: s.why };
  });
  const on = (r) => (r.state === "booted" || r.state === "booting" ? 0 : 1);
  return rows.sort((a, b) => on(a) - on(b) || fam(a.name) - fam(b.name) || a.detail.localeCompare(b.detail) || a.name.localeCompare(b.name));
}
