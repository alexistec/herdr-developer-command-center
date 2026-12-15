#!/usr/bin/env node
// A stand-in for adb, for the Devices tests: no phone, no adb server. State in $FAKE_ADB_DIR:
//   devices.json   {serial: "device" | "offline" | "unauthorized"}
//   calls.jsonl    every command line it was given
//   server-<sid>   the "scrcpy server" on the phone: written when started, removed when killed
//   drop-<sid>     the test asks the stream to end now (cable pulled)
//   control-<sid>  the server was started with control=true
//   ctrl-<sid>.bin every byte received on its control socket (like scrcpy's: the second connection;
//                  closing it ends the server)
// `forward localfilesystem:<path> localabstract:scrcpy_<sid>` starts a Unix socket server (a
// detached process) that, like adb, accepts at once and drops the connection while the phone's
// server isn't up, then streams scrcpy 3.3.4's video protocol from $FAKE_STREAM (packets.json).
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

const dir = process.env.FAKE_ADB_DIR;
const args = process.argv.slice(2);
const devices = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, "devices.json"), "utf8")); } catch { return {}; } };
const fail = (msg, code = 1) => { process.stderr.write(msg + "\n"); process.exit(code); };

if (args[0] === "--serve") serve(args[1], args[2], args[3]);
else {
  fs.appendFileSync(path.join(dir, "calls.jsonl"), JSON.stringify(args) + "\n");
  main();
}

function main() {
  if (args[0] === "devices") {
    const list = Object.entries(devices()).map(([s, st]) => `${s}\t${st}${st === "device" ? ` usb:1-1 product:fake model:Fake_Phone_${s.slice(-2)} device:fake transport_id:1` : ""}`);
    process.stdout.write(`List of devices attached\n${list.join("\n")}\n\n`);
    return;
  }
  if (args[0] !== "-s") fail("fake adb: every command must name a device (-s)", 2);
  const serial = args[1], rest = args.slice(2), state = devices()[serial];
  if (rest[0] === "get-state") {
    if (state === "device") return void process.stdout.write("device\n");
    fail(`adb: device '${serial}' not found`);
  }
  if (state !== "device") fail(`adb: device '${serial}' not found`);
  if (rest[0] === "push") return void process.stdout.write(`${rest[1]}: 1 file pushed\n`);
  if (rest[0] === "forward" && rest[1] === "--remove") {
    const p = rest[2].replace(/^localfilesystem:/, "");
    const pidFile = path.join(dir, `fwd-${Buffer.from(p).toString("hex").slice(-40)}`);
    try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGTERM"); } catch {}
    try { fs.unlinkSync(pidFile); } catch {}
    return;
  }
  if (rest[0] === "forward") {
    const p = rest[1].replace(/^localfilesystem:/, ""), sid = rest[2].replace(/^localabstract:scrcpy_/, "");
    const child = spawn(process.execPath, [process.argv[1], "--serve", p, sid, serial], { detached: true, stdio: "ignore", env: process.env });
    child.unref();
    fs.writeFileSync(path.join(dir, `fwd-${Buffer.from(p).toString("hex").slice(-40)}`), String(child.pid));
    const t = Date.now();
    while (!fs.existsSync(p) && Date.now() - t < 3000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    return;
  }
  if (rest[0] === "shell") {
    const line = rest.slice(1).join(" ");
    if (line === "wm size") return void process.stdout.write("Physical size: 1080x2340\n");
    if (line.startsWith("dumpsys power")) return void process.stdout.write("  mWakefulness=Awake\n");
    const pk = /^pkill -f 'herdr-devices-\[(\w)\](\w{7})\\\.jar'$/.exec(line);
    if (pk) {
      const sid = pk[1] + pk[2], f = path.join(dir, `server-${sid}`);
      try { process.kill(Number(fs.readFileSync(f, "utf8")), "SIGTERM"); } catch {}
      try { fs.unlinkSync(f); } catch {}
      return;
    }
    if (/^rm -f \/data\/local\/tmp\/herdr-devices-\w{8}\.jar$/.test(line)) return;
    if (line.includes("app_process") && line.includes("com.genymobile.scrcpy.Server")) {
      const sid = /scid=(\w{8})/.exec(line)?.[1];
      fs.writeFileSync(path.join(dir, `server-${sid}`), String(process.pid));
      if (/(^| )control=true( |$)/.test(line)) fs.writeFileSync(path.join(dir, `control-${sid}`), "");
      // A phone that refuses injected input, as a Xiaomi does without "USB debugging (Security settings)".
      if (process.env.FAKE_INJECT_DENIED) setTimeout(() => process.stderr.write("[server] ERROR: Injecting input events requires the caller (or the source of the instrumentation, if any) to have the INJECT_EVENTS permission.\n"), 300);
      process.on("SIGTERM", () => { try { fs.unlinkSync(path.join(dir, `server-${sid}`)); } catch {} process.exit(0); });
      if (process.env.FAKE_SERVER_EXIT) { process.stderr.write("[server] ERROR: " + process.env.FAKE_SERVER_EXIT + "\n"); fs.unlinkSync(path.join(dir, `server-${sid}`)); process.exit(1); }
      setInterval(() => {
        if (!fs.existsSync(path.join(dir, `server-${sid}`))) process.exit(0);
        if (devices()[serial] !== "device") { try { fs.unlinkSync(path.join(dir, `server-${sid}`)); } catch {} process.exit(255); }
      }, 50);
      return;
    }
    fail(`fake adb: unexpected shell command: ${line}`, 3);
  }
  fail(`fake adb: unexpected command: ${rest.join(" ")}`, 3);
}

function serve(sockPath, sid, serial) {
  const packets = JSON.parse(fs.readFileSync(process.env.FAKE_STREAM, "utf8"));
  const up = () => fs.existsSync(path.join(dir, `server-${sid}`));
  let accepted = 0;
  const server = net.createServer((c) => {
    c.on("error", () => {});
    if (!up()) { c.destroy(); return; }
    if (accepted++ === 1 && fs.existsSync(path.join(dir, `control-${sid}`))) {
      c.on("data", (d) => fs.appendFileSync(path.join(dir, `ctrl-${sid}.bin`), d));
      c.on("close", () => { try { process.kill(Number(fs.readFileSync(path.join(dir, `server-${sid}`), "utf8")), "SIGTERM"); } catch {} try { fs.unlinkSync(path.join(dir, `server-${sid}`)); } catch {} });
      return;
    }
    const name = Buffer.alloc(64); name.write("Fake Phone");
    const meta = Buffer.alloc(12); meta.writeUInt32BE(0x68323634, 0); meta.writeUInt32BE(packets.width, 4); meta.writeUInt32BE(packets.height, 8);
    c.write(Buffer.concat([Buffer.from([0]), name, meta]));
    let i = 0;
    const tick = setInterval(() => {
      if (!up() || fs.existsSync(path.join(dir, `drop-${sid}`))) { clearInterval(tick); c.destroy(); return; }
      const p = packets.list[i % packets.list.length]; i++;
      if (i > packets.list.length && !process.env.FAKE_LOOP) return; // then still (no new frames)
      const head = Buffer.alloc(12);
      const flags = (p.config ? 1n << 63n : 0n) | (p.key ? 1n << 62n : 0n) | BigInt(i * 50000);
      head.writeBigUInt64BE(p.config ? 1n << 63n : flags, 0);
      const data = Buffer.from(p.data, "base64");
      head.writeUInt32BE(data.length, 8);
      c.write(Buffer.concat([head, data]));
    }, Number(process.env.FAKE_FRAME_MS ?? 40));
    c.on("close", () => clearInterval(tick));
  });
  try { fs.unlinkSync(sockPath); } catch {}
  server.listen(sockPath);
  const bye = () => { try { server.close(); fs.unlinkSync(sockPath); } catch {} process.exit(0); };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
  // adb drops the forwards of a device that goes away.
  setInterval(() => { if (devices()[serial] !== "device") bye(); }, 50);
  setTimeout(bye, 120000);
}
