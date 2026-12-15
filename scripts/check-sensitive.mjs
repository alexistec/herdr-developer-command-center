#!/usr/bin/env node
// Scans the files that would be published for secrets and machine-specific data. Read-only.
//   node scripts/check-sensitive.mjs            every file in the repository (except .git and ignored local files)
//   node scripts/check-sensitive.mjs --staged   only the files staged in Git
// Personal terms (your name, company, project or host names) go in config/sensitive.local.txt, one
// regular expression per line (case-sensitive); that file is ignored by Git so the terms are never published.
// Reviewed synthetic test data is listed in config/sensitive-allow.json ({"file": ["pattern name"]}).
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, lstatSync, existsSync } from "node:fs";
import path from "node:path";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const IGNORED = new Set([".git", "node_modules", "hdcc.local.json", "sensitive.local.txt"]);
const PATTERNS = {
  "GitHub token": /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/,
  "Anthropic/OpenAI key": /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/,
  "AWS key": /\bAKIA[0-9A-Z]{16}\b/,
  "Slack token": /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  "private key": /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  "home path of a real user": /\/Users\/(?!example\b|me\b|you\b|t\b|u\b|x\b|a\b|b\b|someone\b|Shared\b)[A-Za-z][A-Za-z0-9._-]{2,}/,
  "e-mail address": /\b[A-Za-z0-9._%+-]+@(?!example\.(com|org|invalid)\b|registry\.local\b|[a-z]+\.invalid\b|users\.noreply\.github\.com\b|anthropic\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  "private network address": /\b(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  "device identifier (UDID)": /\b(?![0-9A-F]{8}-1111-4222-8333-)(?!([0-9A-F])\1{7}-)(?!00000000-)(?!11111111-2222-)[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\b/,
  "Android serial": /\b(?=[0-9A-Z]*[0-9])(?=[0-9A-Z]*[A-Z])[0-9A-Z]{12,16}(?=\s+(device|unauthorized|offline)\b)/,
  "runtime file": /\b(vm\.json|panel\.key|ctl\.sock)\b.*\{.*(token|uri)":\s*"ws?:/,
};
const BAD_NAMES = [/(^|\/)\.env(\.|$)/, /\.pem$/, /\.p12$/, /id_(rsa|ed25519)/, /\.sqlite$/, /\.log$/, /(^|\/)\.DS_Store$/, /\.tgz$/, /\.zip$/, /\.(png|jpe?g|gif|mov|mp4)$/];

const staged = process.argv.includes("--staged");
const files = staged
  ? execFileSync("git", ["-C", REPO, "diff", "--cached", "--name-only", "--diff-filter=ACMR"], { encoding: "utf8" }).split("\n").filter(Boolean)
  : (function walk(d) { return readdirSync(path.join(REPO, d)).filter((n) => !IGNORED.has(n)).flatMap((n) => { const r = path.join(d, n); return lstatSync(path.join(REPO, r)).isDirectory() ? walk(r) : [r]; }); })("");
const allow = JSON.parse(readFileSync(path.join(REPO, "config/sensitive-allow.json"), "utf8"));
const local = existsSync(path.join(REPO, "config/sensitive.local.txt"))
  ? readFileSync(path.join(REPO, "config/sensitive.local.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => new RegExp(l))
  : [];
const findings = [];
for (const f of files) {
  if (BAD_NAMES.some((r) => r.test(f))) findings.push(`${f}: file type that is never published`);
  const st = lstatSync(path.join(REPO, f));
  if (st.isSymbolicLink()) { findings.push(`${f}: symbolic link`); continue; }
  const buf = readFileSync(path.join(REPO, f));
  if (buf.includes(0)) { findings.push(`${f}: binary file`); continue; }
  const lines = buf.toString("utf8").split("\n");
  lines.forEach((line, i) => {
    for (const [name, re] of Object.entries(PATTERNS)) if (re.test(line) && !(allow[f] ?? []).includes(name)) findings.push(`${f}:${i + 1}: ${name}`);
    for (const re of local) if (re.test(line)) findings.push(`${f}:${i + 1}: personal term (sensitive.local.txt)`);
  });
}
console.log(`${files.length} files scanned, ${local.length} personal terms, ${findings.length} findings`);
for (const x of findings) console.log(`  ${x}`);
process.exit(findings.length ? 1 : 0);
