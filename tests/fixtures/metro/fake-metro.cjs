// A fake Metro for the M5.3 tests (copied over node_modules/expo/bin/cli or react-native/cli.js of a
// temporary project). It answers GET /status like Metro, with the project root header, and does what
// FAKE_METRO says (comma separated): slow:<ms>, fail, lan, hang, noheader, wrongroot, ignoreterm,
// dieafter:<ms>, spam:<n>, secret. It records its argv and selected environment in FAKE_METRO_DIR.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const modes = new Map(String(process.env.FAKE_METRO || "").split(",").filter(Boolean).map((m) => { const [k, v] = m.split(":"); return [k, v ?? true]; }));
const argv = process.argv.slice(2);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const port = Number(val("--port") || 8081);
// As the CLI entry point of Expo, it validates host options exactly like @expo/cli 55 (resolveHostType):
// at most one of them, and --offline forces "lan" (every interface).
const isExpo = __filename.includes("/expo/bin/cli");
if (isExpo) {
  const hostOpts = ["--offline", "--host", "--tunnel", "--lan", "--localhost"].filter((f) => argv.includes(f));
  if (hostOpts.length > 1) { console.error("CommandError: Specify at most one of: --offline, --host, --tunnel, --lan, --localhost"); process.exit(1); }
}
// Expo's watch mode (@expo/cli 55 isWatchEnabled): CI turns file watching off, with this exact message.
const ciOn = /^(1|true)$/i.test(process.env.CI ?? "");
const watch = isExpo ? !ciOn : true;
if (isExpo && ciOn) console.log("Metro is running in CI mode, reloads are disabled. Remove CI=true to enable watch mode.");
const host = modes.has("lan") || (isExpo && argv.includes("--offline")) ? "0.0.0.0" : argv.includes("--localhost") ? "localhost" : val("--host") || "::";
const root = fs.realpathSync(process.cwd());
if (process.env.FAKE_METRO_DIR) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => ["CI", "EXPO_NO_TELEMETRY", "EXPO_OFFLINE", "PATH", "HOME"].includes(k) || /TOKEN|SECRET/.test(k)));
  fs.writeFileSync(path.join(process.env.FAKE_METRO_DIR, `argv-${process.pid}.json`), JSON.stringify({ argv, env, cwd: root, script: __filename, watch, stdoutTTY: process.stdout.isTTY === true, stdinTTY: process.stdin.isTTY === true, stdinKind: (() => { try { const s = fs.fstatSync(0); return s.isFIFO() ? "pipe" : s.isSocket() ? "socket" : s.isCharacterDevice() ? "chardev" : s.isFile() ? "file" : "other"; } catch { return "closed"; } })(), hasCI: "CI" in process.env }));
}
if (modes.has("ignoreterm")) process.on("SIGTERM", () => console.log("ignoring SIGTERM"));
console.log(`Starting fake Metro in ${root}`);
if (modes.has("secret")) console.log("Connecting with token=abc123secret and https://user:pa55@example.com/x Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig");
if (modes.has("fail")) { console.error("error: Cannot find module 'metro-config' (simulated)"); process.exit(1); }
const n = Number(modes.get("spam") || 0);
for (let i = 1; i <= n; i++) console.log(`line ${i} ${"x".repeat(60)}`);
if (modes.has("secret")) console.error("retrying with password=hunter2pw at https://bob:s3cretpw@registry.local/ (after the burst)");
const server = http.createServer((req, res) => {
  if (modes.has("hang")) return; // never answers
  if (req.url !== "/status") { res.statusCode = 404; return res.end("not found"); }
  if (!modes.has("noheader")) res.setHeader("X-React-Native-Project-Root", encodeURI(modes.has("wrongroot") ? "/tmp/some-other-project" : root));
  res.end("packager-status:running");
});
setTimeout(() => {
  server.listen(port, host, () => {
    console.log(`Metro waiting on ${host}:${port}`);
    if (modes.has("dieafter")) setTimeout(() => { console.error("simulated crash"); process.exit(3); }, Number(modes.get("dieafter")));
  });
  server.on("error", (e) => { console.error(`listen failed: ${e.code}`); process.exit(2); });
}, Number(modes.get("slow") || 0));
setInterval(() => {}, 1 << 30);
