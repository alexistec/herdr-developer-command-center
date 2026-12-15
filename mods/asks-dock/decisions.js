// herdr-local: decision log that replaces Agent Ask's upstream log (disabled with "log": "").
// Pure helpers (line building, redaction) plus one writer that takes `exec` as an argument.
//
// content "metadata" (default): time, outcome, kind, agent, repo folder name, option number or
//   "free text", and a short ask hash. No question and no answer text.
// content "redacted": the same plus question (≤160) and answer (≤120) after redaction.
// Redaction is a safety net, not a guarantee: prefer "metadata".

const PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|pk|rk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/gi,
  /\b[A-Fa-f0-9]{32,}\b/g, /\b[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9])/g,
];
const KEYED = /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|bearer|contraseña|clave)\b(\s*[:=]\s*|\s+)("[^"]*"|'[^']*'|\S+)/gi;

export function redact(text) {
  let s = String(text ?? "");
  s = s.replace(KEYED, (_m, k, sep) => `${k}${sep}[redacted]`);
  for (const re of PATTERNS) s = s.replace(re, "[redacted]");
  return s;
}

const one = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const slug = (s) => String(s ?? "").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "space";

export function shortHash(s) {
  let h = 2166136261;
  for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

export function decisionLine(ask, cfg, at) {
  const d = new Date(at), p2 = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const repo = slug(String(ask.cwd ?? "").split("/").pop());
  const choice = ask.chosen?.text != null ? "free text" : ask.chosen?.n != null ? `option #${ask.chosen.n}` : "—";
  const parts = [stamp, ask.note ? `delivered (${one(ask.note)})` : "delivered", ask.kind, `agent=${cut(one(ask.agent), 40)}`, `repo=${repo}`, choice, `ask=${shortHash(ask.id)}`];
  if (cfg?.content === "redacted") {
    parts.push(`q="${cut(one(redact(ask.question)), 160)}"`, `a="${cut(one(redact(ask.answer)), 120)}"`);
  }
  return `- ${parts.join(" · ")}`;
}

export function logPath(ask, cfg, home) {
  const dir = String(cfg?.dir ?? "~/.config/herdr-app/decisions").replace(/^~(?=\/)/, home ?? "~");
  if (!dir.startsWith("/")) return null; // only absolute folders: never inside an agent's repo
  return `${dir}/${slug(ask.space_name)}.md`;
}

// Appends with umask 077 (folder 700, file 600). `exec` is Herdr's.
export async function writeDecision(exec, ask, cfg, at) {
  if (!cfg || cfg.enabled === false) return false;
  const home = (await exec("sh", ["-c", 'printf %s "$HOME"'])).stdout;
  const path = logPath(ask, cfg, home);
  if (!path) return false;
  const line = decisionLine(ask, cfg, at);
  const r = await exec("sh", ["-c", 'umask 077; mkdir -p "$(dirname "$2")" && printf "%s\\n" "$1" >> "$2"', "asks-decisions", line, path]);
  return r.code === 0;
}
