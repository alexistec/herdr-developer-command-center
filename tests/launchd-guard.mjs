// The tests' only way to boot out a real launchd job. A test file imports this before it creates
// any job: the labels of every job of the user's domain at that moment are remembered, a new
// session id is never one of them, and booting one of them out is refused. A job the user (or
// anything else) had registered before the tests started is never retired or stopped by them.
import { execFileSync, spawnSync } from "node:child_process";

const UID = process.getuid();

/** Every label in the user's launchd domain. Throws when launchd cannot be asked: no guessing. */
export function launchdLabels() {
  const out = execFileSync("launchctl", ["list"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 << 20 });
  return new Set(out.split("\n").slice(1).map((l) => l.split("\t")[2]).filter(Boolean));
}

export const PREEXISTING = launchdLabels();

const hex8 = () => Array.from({ length: 8 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

/** A session id whose label (labelOf) was not registered before the tests, nor is now. */
export function freshSid(labelOf) {
  for (;;) {
    const s = hex8(), l = labelOf(s);
    if (!PREEXISTING.has(l) && !launchdLabels().has(l)) return s;
  }
}

/** Boots out a job these tests created; refuses one that existed before they started. */
export function bootoutOwn(label, opts = {}) {
  if (PREEXISTING.has(label)) throw new Error(`refusing to boot out ${label}: it existed before the tests started`);
  return spawnSync("/bin/launchctl", ["bootout", `gui/${UID}/${label}`], opts);
}
