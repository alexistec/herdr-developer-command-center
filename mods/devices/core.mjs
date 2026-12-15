// Devices: what both the mod (QuickJS) and the backend (Node) need, with no side effects.

/** `adb devices -l` -> [{serial, state, model, product, device, transport, usb, emulator}]. */
export function parseDevices(text) {
  const out = [];
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("List of devices") || line.startsWith("*")) continue;
    const m = /^(\S+)\s+(device|offline|unauthorized|no permissions|recovery|sideload|bootloader|authorizing|connecting|host)\b(.*)$/.exec(line.trim());
    if (!m) continue;
    const info = {};
    for (const [, k, v] of m[3].matchAll(/(\w+):(\S+)/g)) info[k] = v;
    out.push({
      serial: m[1], state: m[2], model: (info.model ?? "").replace(/_/g, " ") || null, product: info.product ?? null,
      device: info.device ?? null, transport: info.transport_id ?? null, usb: "usb" in info,
      emulator: m[1].startsWith("emulator-"),
    });
  }
  return out;
}

/** A serial adb would accept, and that can't be read as an option or a shell word. */
export const SERIAL = (s) => typeof s === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(s) && !s.startsWith("-");

// The choices offered: the short side of the picture, and how many pictures a second the phone makes.
export const SHORTS = [480, 720];
export const RATES = [10, 15, 30];
export function settingsFrom(text) {
  let o = null;
  try { o = JSON.parse(text ?? "null"); } catch { o = null; }
  return { short: SHORTS.includes(o?.short) ? o.short : 720, fps: RATES.includes(o?.fps) ? o.fps : 15 };
}

/** Why a listed device can't be mirrored, or null. */
export function unusable(d) {
  if (!d) return "Choose a device";
  if (d.state === "unauthorized") return "Allow USB debugging on the phone (a prompt is on its screen)";
  if (d.state === "offline") return "The device is offline: unplug it and plug it in again";
  if (d.state !== "device") return `The device is ${d.state}`;
  return null;
}

// A session id: scrcpy reads it as a Java int, so 31 bits, written as 8 hex digits.
export const SID = (s) => typeof s === "string" && /^[0-7][0-9a-f]{7}$/.test(s);
export const newSid = (random = Math.random) => Math.floor(random() * 0x80000000).toString(16).padStart(8, "0");

// A session's states, as the helper writes them.
export const FINAL = new Set(["stopped", "disconnected", "error"]);

// One session per device, whichever panel: <frames>/.run/locks/<serialKey(serial)>/owner.json names
// the helper that has it. The serial in hex: a serial may contain "." or ":".
export const serialKey = (s) => [...String(s)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
export const lockDir = (frames, serial) => `${frames}/.run/locks/${serialKey(serial)}`;
