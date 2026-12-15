// Devices mirroring backend: the parts with no side effects (Node). The scrcpy protocol is internal
// to scrcpy and changes between versions, so only the versions listed here are spoken; any other is
// refused before anything is pushed to the phone.

// scrcpy version -> the sha256 of the official scrcpy-server for it (the Homebrew one is the
// release asset, unchanged).
export const SUPPORTED = {
  "3.3.4": { serverSha256: "8588238c9a5a00aa542906b6ec7e6d5541d9ffb9b5d0f6e1bc0e365e2303079e" },
};
export { parseDevices, SERIAL } from "./core.mjs";
export const H264 = 0x68323634; // "h264"
const CONFIG = 1n << 63n, KEY = 1n << 62n;

/** "scrcpy 3.3.4 <https://…>" -> "3.3.4"; anything else -> null. */
export function parseScrcpyVersion(text) {
  const m = /^scrcpy (\d+\.\d+(?:\.\d+)?)\b/m.exec(String(text ?? ""));
  return m ? m[1] : null;
}

/** null when this version and this server file can be used, else why not. */
export function unsupported(version, serverSha256) {
  if (!version) return "scrcpy was not found, or its version could not be read";
  const known = SUPPORTED[version];
  if (!known) return `scrcpy ${version} is not supported (supported: ${Object.keys(SUPPORTED).join(", ")})`;
  if (serverSha256 !== known.serverSha256) return `scrcpy-server does not match the official ${version} release`;
  return null;
}

/** The longest side to ask for, so the shortest is `short` (rounded down to a multiple of 8). */
export function maxSizeFor(width, height, short) {
  if (!(width > 0 && height > 0 && short > 0)) return 0;
  const long = Math.max(width, height), small = Math.min(width, height);
  if (short >= small) return 0; // never upscale: native size
  return Math.floor((long * short) / small / 8) * 8;
}

/** `adb shell wm size` -> {width, height} (the override if there is one). */
export function parseWmSize(text) {
  const all = [...String(text ?? "").matchAll(/(Physical|Override) size: (\d+)x(\d+)/g)];
  const m = all.find((x) => x[1] === "Override") ?? all[0];
  return m ? { width: Number(m[2]), height: Number(m[3]) } : null;
}

/**
 * The server's own argv. View only (the default): no control socket at all, so nothing can be sent
 * to the phone. `control: true` only for a session the person started in Control mode: a control
 * socket, still no clipboard sync, no audio, the screen never turned on or kept awake.
 */
export function serverArgs({ version, jar, scid, maxSize, maxFps, bitRate, control = false }) {
  if (!SUPPORTED[version]) throw new Error(`unsupported scrcpy ${version}`);
  if (!/^\/data\/local\/tmp\/herdr-devices-[0-9a-f]{8}\.jar$/.test(jar)) throw new Error("bad server path");
  if (!/^[0-7][0-9a-f]{7}$/.test(scid)) throw new Error("bad session id (31 bits, 8 hex digits)");
  return [
    `CLASSPATH=${jar}`, "app_process", "/", "com.genymobile.scrcpy.Server", version,
    `scid=${scid}`, "log_level=info", "video=true", "audio=false", `control=${control === true}`, "tunnel_forward=true",
    "video_codec=h264", `max_size=${maxSize | 0}`, `max_fps=${maxFps | 0}`, `video_bit_rate=${bitRate | 0}`,
    "power_on=false", "stay_awake=false", "cleanup=true", "clipboard_autosync=false",
  ];
}

/**
 * The video socket of a forward tunnel: a dummy byte, the device name (64 bytes), the codec meta
 * (codec, width, height), then packets with a 12-byte header (pts and flags, size). `feed` returns
 * what is complete: {type: "meta", name, codec, width, height} once, then {type: "packet", config, key, pts, data}.
 */
export class StreamReader {
  constructor() { this.buf = Buffer.alloc(0); this.stage = "dummy"; }
  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out = [];
    for (;;) {
      if (this.stage === "dummy") {
        if (this.buf.length < 1) break;
        if (this.buf[0] !== 0) throw new Error("unexpected stream start");
        this.buf = this.buf.subarray(1); this.stage = "meta";
      } else if (this.stage === "meta") {
        if (this.buf.length < 64 + 12) break;
        const raw = this.buf.subarray(0, 64), end = raw.indexOf(0);
        const name = raw.subarray(0, end < 0 ? 64 : end).toString("utf8");
        const codec = this.buf.readUInt32BE(64), width = this.buf.readUInt32BE(68), height = this.buf.readUInt32BE(72);
        if (codec !== H264) throw new Error(`unexpected codec 0x${codec.toString(16)}`);
        out.push({ type: "meta", name, codec, width, height });
        this.buf = this.buf.subarray(76); this.stage = "packets";
      } else {
        if (this.buf.length < 12) break;
        const size = this.buf.readUInt32BE(8);
        if (size > 32 * 1024 * 1024) throw new Error("packet too large");
        if (this.buf.length < 12 + size) break;
        const flags = this.buf.readBigUInt64BE(0);
        out.push({ type: "packet", config: (flags & CONFIG) !== 0n, key: (flags & KEY) !== 0n,
          pts: Number(flags & ~(CONFIG | KEY)), data: Buffer.from(this.buf.subarray(12, 12 + size)) });
        this.buf = this.buf.subarray(12 + size);
      }
    }
    return out;
  }
}

/** Splits FFmpeg's image2pipe MJPEG output into whole JPEG files (SOI … EOI). */
export class JpegSplitter {
  constructor(limit = 16 * 1024 * 1024) { this.buf = Buffer.alloc(0); this.limit = limit; }
  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out = [];
    for (;;) {
      const start = this.buf.indexOf(Buffer.from([0xff, 0xd8]));
      if (start < 0) { this.buf = Buffer.alloc(0); break; }
      const end = this.buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
      if (end < 0) { this.buf = this.buf.subarray(start); if (this.buf.length > this.limit) throw new Error("frame too large"); break; }
      out.push(Buffer.from(this.buf.subarray(start, end + 2)));
      this.buf = this.buf.subarray(end + 2);
    }
    return out;
  }
}

/** A baseline/progressive JPEG's size from its SOF marker, or null. */
export function jpegSize(b) {
  if (!b || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}
