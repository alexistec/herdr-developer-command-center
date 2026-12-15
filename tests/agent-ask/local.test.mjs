// herdr-local tests: local classifier, decision log, scope, classifier gating and the panel's
// submission guards. Run with the upstream stubs:
//   node --import ./tests/agent-ask/register.mjs --test tests/agent-ask/local.test.mjs
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { localClassify } from "../../mods/asks-dock/local-classify.js";
import { redact, decisionLine, logPath } from "../../mods/asks-dock/decisions.js";
import { LocalEngine, spaceAllowed } from "../../mods/asks-dock/local-engine.js";
import { parseLastMessage, normalize } from "../../mods/asks-dock/upstream/parse.js";
import Asks from "../../mods/asks/main.js";
import { readState, update } from "../../mods/asks/upstream/state.js";

const FIX = new URL("./fixtures", import.meta.url).pathname;
const H = globalThis.__herdr;
const reset = () => Object.assign(H, { store: new Map(), terminals: [], agents: [], focused: null, notices: [],
  exec: async (...a) => { H.execCalls.push(a); return { code: 127, stdout: "", stderr: "not found" }; }, execCalls: [],
  hc: async () => ({ code: 0, stdout: "", stderr: "" }) });
let clock = 0; const realNow = Date.now;
beforeEach(() => { reset(); clock = 0; Date.now = () => realNow() + clock; });
const cx = { notify() {}, spawn: (fn) => (cx.last = fn(cx)), timer: { after: (ms, cb) => { clock += ms; queueMicrotask(cb); }, every() {} } };

// ---- local classifier ----
test("local: upstream fixtures through parseLastMessage", () => {
  for (const [name, want] of [["claude-question", true], ["codex-question", true]]) {
    const { message, hasQuestion } = parseLastMessage(fs.readFileSync(`${FIX}/${name}.txt`, "utf8"));
    assert.ok(hasQuestion, name);
    assert.equal(normalize(localClassify(message)).asks, want, name);
  }
  const none = parseLastMessage(fs.readFileSync(`${FIX}/codex-no-question.txt`, "utf8"));
  assert.ok(!none.hasQuestion || !localClassify(none.message).asks, "codex-no-question");
});
test("local: Spanish question with options and a recommendation", () => {
  const r = normalize(localClassify("Revisé el layout.\n\n¿Qué color prefieres para el botón?\n\n1. Rojo\n2. Verde (recomendado)\n3. Azul"));
  assert.equal(r.asks, true); assert.equal(r.question, "¿Qué color prefieres para el botón?");
  assert.deepEqual(r.options, ["Rojo", "Verde", "Azul"]); assert.equal(r.recommended, 1);
});
test("local: courtesy offers and statements are not questions", () => {
  assert.equal(localClassify("Done.\n\nLet me know if you want anything else?").asks, false);
  assert.equal(localClassify("Listo.\n\n¿Algo más?").asks, false);
  assert.equal(localClassify("All tests pass. I updated the README.").asks, false);
  assert.equal(localClassify("Is this right? I checked it.\n\nEverything is merged now.").asks, false);
});
test("local: Codex UI tips under the reply are ignored", () => {
  const r = localClassify("a or feat-b?</hc>\n\n\nShould I name the branch feat-a or feat-b?\n└ Tip: Use /vim to toggle Vim editing.");
  assert.equal(r.asks, true); assert.equal(r.question, "Should I name the branch feat-a or feat-b?");
});
test("local: several numbered questions become questions, not options", () => {
  const r = normalize(localClassify("Before I start:\n\n1. Which database?\n2. Which auth provider?\n3. Should I add tests?"));
  assert.equal(r.asks, true); assert.equal(r.options.length, 0); assert.equal(r.questions.length, 3);
});

// ---- decision log ----
const ask = { id: "t9:p:3", agent: "test-agent", cwd: "/private/tmp/x/sandbox", space_name: "asks sandbox", kind: "QUESTION",
  question: "Use key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA for deploy?", answer: "yes, password=hunter2 and ghp_abcdefghijklmnopqrstuvwxyz0123456789", chosen: { text: "x" } };
test("log: metadata mode carries no question or answer text", () => {
  const line = decisionLine(ask, { content: "metadata" }, 0);
  assert.ok(!/sk-ant|hunter2|ghp_|deploy|password/.test(line), line);
  assert.match(line, /delivered · QUESTION · agent=test-agent · repo=sandbox · free text · ask=[0-9a-f]{8}/);
});
test("log: redacted mode hides synthetic credentials", () => {
  const line = decisionLine(ask, { content: "redacted" }, 0);
  assert.ok(!/AAAAAAAAAAAAAAAA|hunter2|ghp_abc/.test(line), line);
  for (const s of ["AKIAABCDEFGHIJKLMNOP", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2lnbmF0dXJl", "https://bob:s3cr3t@example.com/x", "token: abc123def", "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----"])
    assert.ok(!redact(s).includes(s.includes("bob:") ? "s3cr3t" : s.slice(-8)), `${s} -> ${redact(s)}`);
});
test("log: only absolute folders; never inside a repo", () => {
  assert.equal(logPath(ask, { dir: "decisions" }, "/Users/u"), null);
  assert.equal(logPath(ask, { dir: "~/.config/herdr-app/decisions" }, "/Users/u"), "/Users/u/.config/herdr-app/decisions/asks-sandbox.md");
});

// ---- scope and classifier gating ----
test("scope: empty list inspects nothing; ids and names match", () => {
  assert.equal(spaceAllowed({ scope: { spaces: [] } }, "sp1", "sample-app"), false);
  assert.equal(spaceAllowed({}, "sp1", "x"), false);
  assert.equal(spaceAllowed({ scope: { spaces: ["sp1"] } }, "sp1", "x"), true);
  assert.equal(spaceAllowed({ scope: { spaces: ["asks-sandbox"] } }, "sp2", "asks-sandbox"), true);
});
test("engine: a blocked agent outside the scope makes no card and is never read", () => {
  const e = new LocalEngine(); e.config = { classify: "local", scope: { spaces: ["sandbox-id"] }, trailing_questions: true };
  H.agents = [{ address: "t1", space: "denied-id", space_name: "sample-app" }];
  H.terminals = [{ address: "t1", state: "live", status: { app: "claude-code", state: "blocked", kind: "question", msg: "answer: Pick? (A · B)" }, turn: 1, labels: { "herdr.space": "denied-id" } }];
  let reads = 0; H.hc = async () => { reads++; return { code: 0, stdout: "{}", stderr: "" }; };
  e.tick(cx);
  assert.equal(readState().asks.length, 0); assert.equal(reads, 0);
  H.agents[0].space = "sandbox-id"; e.tick(cx);
  assert.equal(readState().asks.length, 1, "in scope: the card appears");
});
test("engine: no model unless external is explicitly enabled", async () => {
  const e = new LocalEngine();
  for (const config of [{ classify: "local" }, { classify: "off" }, { classify: "external", external: { enabled: false } }, { classify: "auto" }, null]) {
    e.config = config; await e.classify("x?", {}, "dialog"); await e.classify("Pick one?", {}, "message");
  }
  assert.equal(H.execCalls.length, 0, "no exec at all");
  e.config = { classify: "external", external: { enabled: true, backend: "claude" } };
  await e.classify("Pick one?", {}, "message");
  assert.ok(H.execCalls.length > 0, "external path reaches the upstream classifier");
});

// ---- panel guards ----
function agentOn(addr = "t1", { turn = 4, state = "blocked", msg = "approve Write: /tmp/x/n.txt" } = {}) {
  const a = { turn, state, msg, calls: [] };
  H.terminals = [{ address: addr, state: "live", status: { app: "claude-code", state, msg }, turn, labels: {} }];
  const sync = () => Object.assign(H.terminals[0], { turn: a.turn, status: { app: "claude-code", state: a.state, msg: a.msg } });
  H.hc = async (args) => {
    a.calls.push(args.join(" ")); const [cmd] = args;
    if (cmd === "get") return { code: 0, stdout: JSON.stringify({ state: "live", status: { app: "claude-code", state: a.state, msg: a.msg }, turn: a.turn }), stderr: "" };
    if (cmd === "read") { a.onRead?.(); sync(); return { code: 0, stdout: JSON.stringify({ text: "Do you want to create n.txt?\n❯ 1. Yes\n  2. No" }), stderr: "" }; }
    if (cmd === "keys") { a.state = "working"; sync(); return { code: 0, stdout: "", stderr: "" }; }
    if (cmd === "send") { a.state = "working"; sync(); return { code: 0, stdout: JSON.stringify({ started: true }), stderr: "" }; }
    return { code: 1, stdout: "", stderr: "?" };
  };
  return a;
}
const panel = () => Object.assign(Object.create(Asks.prototype), { config: { log: "" }, input: { set_value() {}, focus() {} }, other: null, otherText: "", drafts: {}, boxes: {} });
const dialogCard = (turn = 4) => { const c = { id: `t1:${turn}:h`, address: "t1", turn, state: "pending", kind: "APPROVAL", question: "Create n.txt?", options: [{ n: 1, label: "Yes" }, { n: 2, label: "No" }], msg: "approve Write: /tmp/x/n.txt", agent: "a", space_name: "S", cwd: "/tmp/x" }; update((s) => { s.asks = [c]; }); return c; };
const st = (id) => readState().asks.find((x) => x.id === id);

test("guard: a double click sends once", async () => {
  const a = agentOn(); const c = dialogCard(); const p = panel();
  p.answer(c, c.options[0], cx); const first = cx.last;
  p.answer(c, c.options[0], cx); await first;
  assert.equal(a.calls.filter((x) => x.startsWith("keys")).length, 1);
  assert.equal(st(c.id).state, "delivered");
});
test("preflight: the turn moves before the key press: nothing typed, card stale", async () => {
  const a = agentOn(); const c = dialogCard(); const p = panel();
  a.onRead = () => { a.turn = 5; a.onRead = null; };
  p.answer(c, c.options[0], cx); await cx.last;
  assert.equal(a.calls.filter((x) => x.startsWith("keys")).length, 0);
  assert.equal(st(c.id).state, "stale"); assert.match(st(c.id).note, /^Not sent: .*Nothing was typed/);
});
test("preflight: another dialog replaced the question: nothing typed", async () => {
  const a = agentOn(); const c = dialogCard(); const p = panel();
  a.onRead = () => { a.msg = "approve Bash: rm -rf build"; a.onRead = null; };
  p.answer(c, c.options[0], cx); await cx.last;
  assert.equal(a.calls.filter((x) => x.startsWith("keys")).length, 0);
  assert.equal(st(c.id).state, "stale");
});
test("asks.accept is disabled by patch 0003", () => {
  const src = fs.readFileSync(new URL("../../mods/asks/upstream/main.js", import.meta.url), "utf8");
  assert.match(src, /c === "accept" && this\.allowAccept === true/);
  assert.equal(Asks.prototype.allowAccept, undefined);
});

// ---- privacy: no question/answer text in shared.json once a card is over ----
import { scrubFinished, dropRevived } from "../../mods/asks-dock/privacy.js";
const full = (state, extra = {}) => ({ id: `t1:${state}`, address: "t1", state, kind: "DECISION", agent: "a", space_name: "S", cwd: "/x/sandbox",
  question: "Which architecture? secret-PROJECT-X", options: [{ n: 1, label: "MVC", detail: "d" }, { n: 2, label: "MVVM", detail: "d" }],
  questions: [{ text: "q?" }], msg: "answer: Which architecture? (MVC · MVVM)", context: "ctx", raw: "", ...extra });
test("privacy: finished cards keep only metadata", () => {
  const asks = [full("delivered", { answer: "MVVM", chosen: { n: 2, label: "MVVM" } }), full("stale"), full("dismissed"),
    full("delivered", { id: "t1:free", answer: "use sk-ant-xyz", chosen: { text: "use sk-ant-xyz" } })];
  const out = scrubFinished(asks);
  const txt = JSON.stringify(out);
  for (const s of ["architecture", "PROJECT-X", "MVC", "MVVM", "ctx", "sk-ant", "q?"]) assert.ok(!txt.includes(s), `${s} in ${txt}`);
  assert.equal(out[0].answer, "option #2"); assert.equal(out[3].answer, "free text"); assert.equal(out[1].answer, null);
  assert.ok(out.every((a) => a.scrubbed && a.kind === "DECISION" && a.agent === "a"));
  assert.equal(scrubFinished(out), null, "nothing left to change");
});
test("privacy: open and failed cards keep their text; delivered waits for its log line", () => {
  const asks = [full("pending"), full("sending"), full("failed", { answer: "MVVM", chosen: { n: 2 } }), full("delivered", { answer: "MVVM", chosen: { n: 2 } })];
  assert.equal(scrubFinished(asks, (a) => a.state !== "delivered"), null);
  const out = scrubFinished(asks);
  assert.equal(out[0].question, asks[0].question); assert.equal(out[2].answer, "MVVM"); assert.equal(out[3].question, "");
});
test("privacy: a scrubbed card brought back to pending is dropped, not shown empty", () => {
  const [s] = scrubFinished([full("stale")]);
  assert.deepEqual(dropRevived([{ ...s, state: "pending" }, full("pending")]).map((a) => a.state), ["pending"]);
  assert.equal(dropRevived([s]), null);
});
test("privacy: the dock logs a delivered card before it is scrubbed", async () => {
  const src = fs.readFileSync(new URL("../../mods/asks-dock/main.js", import.meta.url), "utf8");
  assert.match(src, /this\.logDelivered\(cx\); this\.scrub\(\);/);
  assert.match(src, /a\.state !== "delivered" \|\| a\.notice \|\| this\.logged\.has\(a\.id\)/);
  assert.match(src, /const copies = fresh\.map/);
});
