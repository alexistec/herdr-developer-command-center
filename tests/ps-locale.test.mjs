// v0.1.1: process start times are read from `ps -o lstart`, whose date format follows the locale.
// A day-first locale ("Wed 16 Dec 20:24:42 2026") made the React Native managers and Metro Observer
// unable to recognise their own processes. Every `ps … lstart` call now runs with LC_ALL=C in its
// own environment, and nothing else changes. These tests force such locales themselves, whatever
// the environment the suite runs in.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { parseTable } from "../mods/react-native/metro-jobs.mjs";
import { parsePs } from "../mods/react-native/observer.mjs";

const HERE = new URL(".", import.meta.url).pathname;
const installed = new Set(spawnSync("locale", ["-a"], { encoding: "utf8" }).stdout.split("\n"));
/** An environment with only LANG choosing the locale (no LC_ALL or LC_TIME from the runner). */
const localeEnv = (lang) => { const e = { ...process.env, LANG: lang }; delete e.LC_ALL; delete e.LC_TIME; return e; };
const DAY_FIRST = ["en_NZ.UTF-8", "es_AR.UTF-8"];
const ALL = [...DAY_FIRST, "en_US.UTF-8", "C"];

/** Runs `code` (an ES module body) in a child node under `env`; its last stdout line is JSON. */
const child = (code, env) => new Promise((res, rej) => execFile(process.execPath, ["--input-type=module", "-e", code], { env, cwd: HERE, encoding: "utf8", timeout: 20000 }, (err, so, se) => {
  if (err) return rej(new Error(`${err.message}\n${se}`));
  try { res(JSON.parse(String(so).trim().split("\n").pop())); } catch (e) { rej(new Error(`no JSON: ${so}\n${se}`)); }
}));

for (const lang of DAY_FIRST) {
  test(`ps locale: the original problem exists under ${lang} (day-first lstart; the parsers read no rows from it)`, { skip: !installed.has(lang) && `${lang} is not installed` }, () => {
    const raw = spawnSync("/bin/ps", ["-o", "pid=,ppid=,pgid=,lstart=,command=", "-p", String(process.pid)], { env: localeEnv(lang), encoding: "utf8" }).stdout;
    // en_NZ: "Wed 16 Dec 20:24:42 2026"; es_AR: "mié. 16 dic. 20:24:42 2026". Not the C locale's "Wed Dec 16 …".
    assert.ok(raw.trim(), "ps answered");
    assert.doesNotMatch(raw, /\b[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}\b/, `not the C format: ${raw.slice(0, 80)}`);
    assert.deepEqual(parseTable(raw), [], "unreadable without the C locale: the bug this fixes");
    const rawObs = spawnSync("/bin/ps", ["-o", "pid=,ppid=,lstart=,comm=", "-p", String(process.pid)], { env: localeEnv(lang), encoding: "utf8" }).stdout;
    assert.equal(parsePs(rawObs).size, 0);
  });
}

for (const lang of ALL) {
  test(`ps locale: under ${lang}, the process table and the Observer's ps see this process with its start time; the locale stays the user's`, { skip: lang !== "C" && !installed.has(lang) && `${lang} is not installed` }, async () => {
    const r = await child(`
      import { execFile } from "node:child_process";
      import { processTable, psEnv } from "../mods/react-native/metro-jobs.mjs";
      import { herdrSys, parsePs } from "../mods/react-native/observer.mjs";
      const before = { LANG: process.env.LANG ?? null, LC_ALL: process.env.LC_ALL ?? null, LC_TIME: process.env.LC_TIME ?? null };
      const exec = (cmd, args, o) => new Promise((res) => execFile(cmd, args, { timeout: o?.timeout ?? 3000 }, (e, stdout, stderr) => res({ code: e ? 1 : 0, stdout, stderr })));
      const row = (processTable() ?? []).find((x) => x.pid === process.pid) ?? null;
      const obs = parsePs(await herdrSys({ exec, readTextFile: async () => null, home: process.env.HOME }).ps([process.pid])).get(process.pid) ?? null;
      const after = { LANG: process.env.LANG ?? null, LC_ALL: process.env.LC_ALL ?? null, LC_TIME: process.env.LC_TIME ?? null };
      console.log(JSON.stringify({ row, obs, before, after, env: psEnv().LC_ALL }));
    `, localeEnv(lang));
    assert.ok(r.row, "processTable() finds this process"); assert.match(r.row.start, /^\w{3} \w{3} \d+ [\d:]+ \d{4}$/);
    assert.ok(r.obs, "the Observer's ps finds this process"); assert.equal(r.obs.start, r.row.start, "both read the same start time");
    assert.deepEqual(r.after, r.before, "LANG, LC_ALL and LC_TIME of the process are unchanged");
    assert.equal(r.before.LC_ALL, null); assert.equal(r.before.LANG, lang);
    assert.equal(r.env, "C", "only the ps call's environment gets LC_ALL=C");
  });
}

test("ps locale: the start time is the same whatever the user's locale (identity checks compare like with like)", { skip: !installed.has("en_NZ.UTF-8") && "en_NZ.UTF-8 is not installed" }, async () => {
  const code = `import { processTable } from "../mods/react-native/metro-jobs.mjs"; console.log(JSON.stringify((processTable() ?? []).find((x) => x.pid === process.ppid)?.start ?? null));`;
  const [a, b] = await Promise.all([child(code, localeEnv("en_NZ.UTF-8")), child(code, localeEnv("C"))]);
  assert.ok(a); assert.equal(a, b, "this test process's start, read under two locales");
});
